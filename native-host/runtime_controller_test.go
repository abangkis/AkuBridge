package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStatusReportsCompatibleRunningRuntime(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	prober := &sequenceProber{results: []probeStep{{result: readyProbe()}}}
	launcher := &recordingLauncher{}
	controller := testController(root, prober, launcher)

	outcome := controller.Status(context.Background(), validRequest("status").Extension)

	if outcome.Status != "ready" || outcome.Runtime == nil || outcome.Runtime.ProcessState != "ready" {
		t.Fatalf("unexpected status outcome: %#v", outcome)
	}
	if launcher.calls != 0 {
		t.Fatal("status launched a process")
	}
}

func TestRuntimeOperationsExplainNewerDataWithoutLaunching(t *testing.T) {
	operations := map[string]func(RuntimeController, ExtensionIdentity) Outcome{
		"status": func(controller RuntimeController, identity ExtensionIdentity) Outcome {
			return controller.Status(context.Background(), identity)
		},
		"ensure": func(controller RuntimeController, identity ExtensionIdentity) Outcome {
			return controller.Ensure(context.Background(), identity)
		},
		"reconcile": func(controller RuntimeController, identity ExtensionIdentity) Outcome {
			return controller.Reconcile(context.Background(), identity)
		},
	}
	for name, operation := range operations {
		t.Run(name, func(t *testing.T) {
			root := writeActiveRuntime(t, activeFixture())
			launcher := &recordingLauncher{}
			prober := &sequenceProber{}
			controller := testController(root, prober, launcher)
			if err := os.MkdirAll(controller.DataRoot, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(controller.DataRoot, runtimeDataVersionMarker), []byte("0.8.0\n"), 0o600); err != nil {
				t.Fatal(err)
			}

			outcome := operation(controller, validRequest(name).Extension)

			if outcome.Status != "error" || outcome.Error == nil ||
				outcome.Error.Code != "data_version_incompatible" || outcome.Error.Remediation != "reset_data" {
				t.Fatalf("unexpected data-version outcome: %#v", outcome)
			}
			if launcher.calls != 0 || prober.calls != 0 {
				t.Fatal("newer data reached the runtime process or loopback endpoint")
			}
		})
	}
}

func TestStatusAcceptsDataFromTheActiveOrOlderRuntime(t *testing.T) {
	for _, dataVersion := range []string{"0.7.4", "0.7.3"} {
		root := writeActiveRuntime(t, activeFixture())
		controller := testController(root, &sequenceProber{results: []probeStep{{result: readyProbe()}}}, &recordingLauncher{})
		if err := os.MkdirAll(controller.DataRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(controller.DataRoot, runtimeDataVersionMarker), []byte(dataVersion+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if outcome := controller.Status(context.Background(), validRequest("status").Extension); outcome.Status != "ready" {
			t.Fatalf("data version %s was rejected: %#v", dataVersion, outcome)
		}
	}
}

func TestStatusKeepsOlderContractCompatibleRuntimeUsableAndOffersUpdate(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	controller := testController(root, &sequenceProber{results: []probeStep{{result: readyProbe()}}}, &recordingLauncher{})
	identity := validRequest("status").Extension
	identity.ProductVersion = "0.7.9"
	identity.RuntimeRevision = "source-adapters-v91"

	outcome := controller.Status(context.Background(), identity)

	if outcome.Status != "ready" || outcome.Runtime == nil || outcome.Runtime.ProcessState != "ready" {
		t.Fatalf("older compatible runtime was not kept usable: %#v", outcome)
	}
	if outcome.Update.CurrentVersion == nil || *outcome.Update.CurrentVersion != "0.7.4" ||
		outcome.Update.TargetVersion == nil || *outcome.Update.TargetVersion != "0.7.9" {
		t.Fatalf("runtime update transition is missing: %#v", outcome.Update)
	}
}

func TestStatusDoesNotDowngradeNewerRuntimeWithSameContract(t *testing.T) {
	active := activeFixture()
	active.Version = "0.7.9"
	active.RuntimeRevision = "source-adapters-v91"
	root := writeActiveRuntime(t, active)
	probe := readyProbe()
	probe.Health.Version = active.Version
	controller := testController(root, &sequenceProber{results: []probeStep{{result: probe}}}, &recordingLauncher{})

	outcome := controller.Status(context.Background(), validRequest("status").Extension)

	if outcome.Status != "ready" || outcome.Update.TargetVersion != nil {
		t.Fatalf("newer contract-compatible runtime was treated as a downgrade target: %#v", outcome)
	}
}

func TestStoppedOlderRuntimeReportsExplicitUpdateTarget(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	controller := testController(root, &sequenceProber{results: []probeStep{{result: ProbeResult{Reachable: false}}}}, &recordingLauncher{})
	identity := validRequest("status").Extension
	identity.ProductVersion = "0.7.9"
	identity.RuntimeRevision = "source-adapters-v91"

	outcome := controller.Status(context.Background(), identity)

	if outcome.Status != "incompatible" || outcome.Update.TargetVersion == nil ||
		*outcome.Update.TargetVersion != "0.7.9" {
		t.Fatalf("stopped outdated runtime did not expose its update target: %#v", outcome)
	}
}

func TestEnsureStartsFixedInstalledSidecarAndWaitsForHealth(t *testing.T) {
	active := activeFixture()
	root := writeActiveRuntime(t, active)
	prober := &sequenceProber{results: []probeStep{
		{result: ProbeResult{Reachable: false}},
		{result: ProbeResult{Reachable: false}},
		{result: readyProbe()},
	}}
	launcher := &recordingLauncher{}
	controller := testController(root, prober, launcher)

	outcome := controller.Ensure(context.Background(), validRequest("ensure_runtime").Extension)

	if outcome.Status != "ready" {
		t.Fatalf("runtime did not become ready: %#v", outcome)
	}
	if launcher.calls != 1 {
		t.Fatalf("expected one launch, got %d", launcher.calls)
	}
	expectedDirectory := filepath.Join(root, "versions", active.Version)
	if launcher.executable != filepath.Join(expectedDirectory, "AkuSidecar.exe") {
		t.Fatalf("unexpected executable path: %s", launcher.executable)
	}
	if launcher.workingDirectory != expectedDirectory {
		t.Fatalf("unexpected working directory: %s", launcher.workingDirectory)
	}
	if launcher.config != filepath.Join(expectedDirectory, "config", "sidecar.json") {
		t.Fatalf("unexpected config path: %s", launcher.config)
	}
	if launcher.database != filepath.Join(controller.DataRoot, "aku-browser.db") {
		t.Fatalf("unexpected database path: %s", launcher.database)
	}
}

func TestReconcileStartsInstalledSidecarWithoutUpdateDiscovery(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	prober := &sequenceProber{results: []probeStep{
		{result: ProbeResult{Reachable: false}},
		{result: readyProbe()},
	}}
	launcher := &recordingLauncher{}
	updater := &recordingRuntimeUpdater{attempt: RuntimeUpdateAttempt{
		Active: activeFixture(), Phase: "checking", Code: "update_check_failed",
	}}
	controller := testController(root, prober, launcher)
	controller.Updater = updater

	outcome := controller.Reconcile(context.Background(), validV2Request("reconcile_runtime").Extension)

	if outcome.Status != "ready" || launcher.calls != 1 || updater.updateCalls != 0 {
		t.Fatalf("reconcile outcome=%+v launches=%d updateCalls=%d", outcome, launcher.calls, updater.updateCalls)
	}
}

func TestEnsureStartsStoppedRuntimeWhenUpdateFeedIsOffline(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	prober := &sequenceProber{results: []probeStep{
		{result: ProbeResult{Reachable: false}},
		{result: readyProbe()},
	}}
	launcher := &recordingLauncher{}
	updater := &recordingRuntimeUpdater{attempt: RuntimeUpdateAttempt{
		Active: activeFixture(), Phase: "checking", TargetVersion: "0.8.1",
		Code: "update_check_failed", Message: "feed unavailable", Retryable: true, Remediation: "retry",
	}}
	controller := testController(root, prober, launcher)
	controller.Updater = updater

	outcome := controller.Ensure(context.Background(), validV2Request("ensure_runtime").Extension)

	if outcome.Status != "ready" || launcher.calls != 1 || outcome.Error == nil ||
		outcome.Error.Code != "update_check_failed" || outcome.Runtime.ProcessState != "ready" {
		t.Fatalf("offline ensure outcome=%+v launches=%d", outcome, launcher.calls)
	}
}

func TestEnsureRejectsIncompatibleTupleWithoutLaunching(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	prober := &sequenceProber{}
	launcher := &recordingLauncher{}
	controller := testController(root, prober, launcher)
	identity := validRequest("ensure_runtime").Extension
	identity.RuntimeRevision = "untrusted-revision"

	outcome := controller.Ensure(context.Background(), identity)

	if outcome.Status != "incompatible" || outcome.Error == nil || outcome.Error.Code != "runtime_incompatible" {
		t.Fatalf("unexpected incompatible outcome: %#v", outcome)
	}
	if launcher.calls != 0 || prober.calls != 0 {
		t.Fatal("incompatible tuple reached the runtime or process launcher")
	}
}

func TestShutdownUsesInstalledRuntimeOwnershipAcrossReleaseVersions(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	controller := testController(root, &sequenceProber{}, &recordingLauncher{})
	control := &fakeRuntimeUpdateControl{ready: true}
	controller.UpdateControl = control
	identity := validRequest("shutdown_if_idle").Extension
	identity.ProductVersion = "0.7.9"
	identity.RuntimeRevision = "source-adapters-v91"

	outcome := controller.ShutdownIfIdle(context.Background(), identity)

	if outcome.Status != "ready" || outcome.Runtime == nil || outcome.Runtime.ProcessState != "stopped" {
		t.Fatalf("version-tolerant shutdown failed: %#v", outcome)
	}
	if control.shutdownCalls != 1 {
		t.Fatalf("installed runtime ownership did not authorize shutdown: %d", control.shutdownCalls)
	}
}

func TestEnsureDelegatesExactIncompatibleTupleToSignedUpdater(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	updated := ActiveRuntime{
		SchemaVersion: 1, Channel: "stable", Version: "0.7.9",
		RuntimeRevision: "source-adapters-v91", BridgeContractVersion: bridgeContract,
		RollbackVersion: stringPointer("0.7.4"),
	}
	updater := &recordingRuntimeUpdater{
		onUpdate: func() { writeJSONFile(t, filepath.Join(root, "current.json"), updated) },
		attempt:  RuntimeUpdateAttempt{Active: updated, Phase: "idle"},
	}
	prober := &sequenceProber{results: []probeStep{{result: ProbeResult{
		Reachable: true,
		Health: Health{
			Status: "ok", Version: "0.7.9", Runtime: "go",
			BridgeContractVersion: bridgeContract, InstanceEpoch: "updated-runtime",
		},
	}}}}
	controller := testController(root, prober, &recordingLauncher{})
	controller.Updater = updater
	identity := validRequest("ensure_runtime").Extension
	identity.ProductVersion = "0.7.9"
	identity.RuntimeRevision = "source-adapters-v91"

	outcome := controller.Ensure(context.Background(), identity)

	if outcome.Status != "ready" || outcome.Runtime.Version != "0.7.9" || updater.updateCalls != 1 {
		t.Fatalf("updated outcome=%+v calls=%d", outcome, updater.updateCalls)
	}
}

func TestEnsureKeepsCompatibleRuntimeReadyAndReportsRetryableUpdateCheck(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	updater := &recordingRuntimeUpdater{attempt: RuntimeUpdateAttempt{
		Active: activeFixture(), Phase: "checking", TargetVersion: "0.8.1",
		Code: "update_check_failed", Message: "feed unavailable", Retryable: true, Remediation: "retry",
	}}
	prober := &sequenceProber{results: []probeStep{{result: ProbeResult{
		Reachable: true,
		Health: Health{
			Status: "ok", Version: "0.7.4", Runtime: "go",
			BridgeContractVersion: bridgeContract, InstanceEpoch: "current-runtime",
		},
	}}}}
	controller := testController(root, prober, &recordingLauncher{})
	controller.Updater = updater
	identity := validV2Request("ensure_runtime").Extension

	outcome := controller.Ensure(context.Background(), identity)

	if outcome.Status != "ready" || outcome.Runtime == nil || outcome.Runtime.Version != "0.7.4" {
		t.Fatalf("compatible runtime was not preserved: %+v", outcome)
	}
	if outcome.Error == nil || outcome.Error.Code != "update_check_failed" || !outcome.Error.Retryable {
		t.Fatalf("retryable update failure was not surfaced: %+v", outcome.Error)
	}
	if outcome.Update.Phase != "checking" || outcome.Update.TargetVersion == nil || *outcome.Update.TargetVersion != "0.8.1" {
		t.Fatalf("update state=%+v", outcome.Update)
	}
}

func TestEnsureRejectsOccupiedIncompatibleEndpointWithoutLaunching(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	prober := &sequenceProber{results: []probeStep{{
		result: ProbeResult{
			Reachable: true,
			Health: Health{
				Status:                "ok",
				Version:               "9.9.9",
				Runtime:               "go",
				BridgeContractVersion: bridgeContract,
				InstanceEpoch:         "foreign:0001",
			},
		},
	}}}
	launcher := &recordingLauncher{}
	outcome := testController(root, prober, launcher).
		Ensure(context.Background(), validRequest("ensure_runtime").Extension)

	if outcome.Status != "incompatible" {
		t.Fatalf("occupied endpoint was not rejected: %#v", outcome)
	}
	if launcher.calls != 0 {
		t.Fatal("host launched beside an incompatible loopback process")
	}
}

func TestEnsureRecoversAfterCrashedRuntimeStartFailure(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	failedLauncher := &recordingLauncher{err: os.ErrPermission}
	failed := testController(
		root,
		&sequenceProber{results: []probeStep{{result: ProbeResult{Reachable: false}}}},
		failedLauncher,
	).Ensure(context.Background(), validRequest("ensure_runtime").Extension)
	if failed.Status != "error" || failed.Error == nil ||
		failed.Error.Code != "runtime_start_failed" || !failed.Error.Retryable {
		t.Fatalf("crashed runtime failure was not recoverable and typed: %#v", failed)
	}

	recoveredLauncher := &recordingLauncher{}
	recovered := testController(
		root,
		&sequenceProber{results: []probeStep{
			{result: ProbeResult{Reachable: false}},
			{result: readyProbe()},
		}},
		recoveredLauncher,
	).Ensure(context.Background(), validRequest("ensure_runtime").Extension)
	if recovered.Status != "ready" || recoveredLauncher.calls != 1 {
		t.Fatalf("runtime did not recover on the next lifecycle event: %#v", recovered)
	}
}

func TestFailedCandidateDirectoryCannotReplaceKnownGoodActiveRuntime(t *testing.T) {
	active := activeFixture()
	root := writeActiveRuntime(t, active)
	candidatePath := filepath.Join(root, "versions", "0.7.9", "AkuSidecar.exe")
	if err := os.MkdirAll(filepath.Dir(candidatePath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(candidatePath, []byte("failed-candidate"), 0o600); err != nil {
		t.Fatal(err)
	}
	launcher := &recordingLauncher{}
	outcome := testController(
		root,
		&sequenceProber{results: []probeStep{
			{result: ProbeResult{Reachable: false}},
			{result: readyProbe()},
		}},
		launcher,
	).Ensure(context.Background(), validRequest("ensure_runtime").Extension)

	if outcome.Status != "ready" {
		t.Fatalf("known-good runtime was not recovered: %#v", outcome)
	}
	expected := filepath.Join(root, "versions", active.Version, "AkuSidecar.exe")
	if launcher.executable != expected {
		t.Fatalf("unactivated candidate gained process authority: %s", launcher.executable)
	}
}

func TestRuntimeMetadataRejectsUnknownExecutableAuthority(t *testing.T) {
	root := t.TempDir()
	value := map[string]any{
		"schemaVersion":         1,
		"channel":               "stable",
		"version":               "0.7.4",
		"runtimeRevision":       "source-adapters-v84",
		"bridgeContractVersion": bridgeContract,
		"rollbackVersion":       nil,
		"executablePath":        `C:\untrusted\payload.exe`,
	}
	writeJSONFile(t, filepath.Join(root, "current.json"), value)
	controller := testController(root, &sequenceProber{}, &recordingLauncher{})

	outcome := controller.Ensure(context.Background(), validRequest("ensure_runtime").Extension)

	if outcome.Status != "error" || outcome.Error == nil || outcome.Error.Remediation != "reinstall_runtime" {
		t.Fatalf("unknown metadata authority was not rejected: %#v", outcome)
	}
}

func TestRuntimeControlTokenCreationConvergesAcrossConcurrentHosts(t *testing.T) {
	root := t.TempDir()
	controller := RuntimeController{RuntimeRoot: root}
	results := make(chan string, 2)
	errorsChannel := make(chan error, 2)
	for index := 0; index < 2; index++ {
		go func() {
			token, err := controller.runtimeControlToken()
			results <- token
			errorsChannel <- err
		}()
	}
	first, second := <-results, <-results
	for index := 0; index < 2; index++ {
		if err := <-errorsChannel; err != nil {
			t.Fatal(err)
		}
	}
	if len(first) != 64 || first != second {
		t.Fatalf("runtime control tokens did not converge: %q %q", first, second)
	}
}

func TestEnsureRollsBackAnUnconfirmedRuntimeAfterHealthFailure(t *testing.T) {
	active := activeFixture()
	active.Version = "0.7.9"
	active.RuntimeRevision = "source-adapters-v91"
	active.RollbackVersion = stringPointer("0.7.4")
	root := writeActiveRuntime(t, active)
	updater := &recordingRuntimeUpdater{pending: true}
	controller := testController(root, &sequenceProber{results: []probeStep{{
		result: ProbeResult{Reachable: true, Health: Health{
			Status: "ok", Version: "9.9.9", Runtime: "go",
			BridgeContractVersion: bridgeContract, InstanceEpoch: "wrong-candidate",
		}},
	}}}, &recordingLauncher{})
	controller.Updater = updater
	identity := validRequest("ensure_runtime").Extension
	identity.ProductVersion = "0.7.9"
	identity.RuntimeRevision = "source-adapters-v91"

	outcome := controller.Ensure(context.Background(), identity)

	if outcome.Error == nil || outcome.Error.Code != "candidate_health_failed" ||
		outcome.Update.Phase != "rolling_back" || updater.rollbackCalls != 1 {
		t.Fatalf("rollback outcome=%+v calls=%d", outcome, updater.rollbackCalls)
	}
}

func activeFixture() ActiveRuntime {
	return ActiveRuntime{
		SchemaVersion:         1,
		Channel:               "stable",
		Version:               "0.7.4",
		RuntimeRevision:       "source-adapters-v84",
		BridgeContractVersion: bridgeContract,
		RollbackVersion:       stringPointer("0.7.3"),
	}
}

func readyProbe() ProbeResult {
	return ProbeResult{
		Reachable: true,
		Health: Health{
			Status:                "ok",
			Version:               "0.7.4",
			Runtime:               "go",
			BridgeContractVersion: bridgeContract,
			InstanceEpoch:         "runtime:0001",
		},
	}
}

type probeStep struct {
	result ProbeResult
	err    error
}

type sequenceProber struct {
	results []probeStep
	calls   int
}

func (prober *sequenceProber) Probe(context.Context) (ProbeResult, error) {
	index := prober.calls
	prober.calls++
	if index >= len(prober.results) {
		return ProbeResult{Reachable: false}, nil
	}
	return prober.results[index].result, prober.results[index].err
}

type recordingLauncher struct {
	calls               int
	executable          string
	workingDirectory    string
	config              string
	database            string
	runtimeControlToken string
	err                 error
}

type recordingRuntimeUpdater struct {
	onUpdate      func()
	attempt       RuntimeUpdateAttempt
	updateCalls   int
	pending       bool
	confirmCalls  int
	rollbackCalls int
}

func (updater *recordingRuntimeUpdater) Update(context.Context, ActiveRuntime, ExtensionIdentity) RuntimeUpdateAttempt {
	updater.updateCalls++
	if updater.onUpdate != nil {
		updater.onUpdate()
	}
	return updater.attempt
}
func (updater *recordingRuntimeUpdater) Prepared(_ context.Context, active ActiveRuntime, _ ExtensionIdentity) RuntimeUpdateAttempt {
	return RuntimeUpdateAttempt{Active: active, Phase: "idle", TargetVersion: active.Version}
}
func (updater *recordingRuntimeUpdater) ActivationPending(ActiveRuntime) bool {
	return updater.pending
}
func (updater *recordingRuntimeUpdater) ConfirmActivation(ActiveRuntime) error {
	updater.confirmCalls++
	return nil
}
func (updater *recordingRuntimeUpdater) RollbackPending(context.Context, ActiveRuntime) error {
	updater.rollbackCalls++
	return nil
}

func (launcher *recordingLauncher) Start(executable, workingDirectory, config, database, runtimeControlToken string) error {
	launcher.calls++
	launcher.executable = executable
	launcher.workingDirectory = workingDirectory
	launcher.config = config
	launcher.database = database
	launcher.runtimeControlToken = runtimeControlToken
	return launcher.err
}

func testController(root string, prober HealthProber, launcher ProcessLauncher) RuntimeController {
	return RuntimeController{
		RuntimeRoot:  root,
		DataRoot:     filepath.Join(testsDataRoot(root), "data"),
		Prober:       prober,
		Launcher:     launcher,
		StartupWait:  time.Second,
		PollInterval: time.Millisecond,
		Sleep: func(context.Context, time.Duration) error {
			return nil
		},
	}
}

func testsDataRoot(root string) string {
	return filepath.Join(root, "local-app-data", "AkuBrowser")
}

func writeActiveRuntime(t *testing.T, active ActiveRuntime) string {
	t.Helper()
	root := t.TempDir()
	writeJSONFile(t, filepath.Join(root, "current.json"), active)
	return root
}

func writeJSONFile(t *testing.T, path string, value any) {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}
