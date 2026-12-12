package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
	"time"
)

// Simulate process ownership independently of the metadata on disk. No live
// Sidecar or user database is involved, even when a launch succeeds.
type handoffRuntime struct {
	running                              string
	starts                               []string
	stops                                int
	probeErr, startErr, stopErr, waitErr error
	afterStop                            func()
}

func (r *handoffRuntime) Readiness(context.Context) (bool, string, error) { return true, "", nil }
func (r *handoffRuntime) ShutdownIfIdle(context.Context, string) error {
	r.stops++
	if r.stopErr != nil {
		return r.stopErr
	}
	r.running = ""
	return nil
}
func (r *handoffRuntime) WaitStopped(context.Context) error {
	if r.waitErr != nil {
		return r.waitErr
	}
	if r.running != "" {
		return errors.New("still running")
	}
	if r.afterStop != nil {
		r.afterStop()
	}
	return nil
}
func (r *handoffRuntime) Start(_, dir, _, _, _ string) error {
	r.starts = append(r.starts, filepath.Base(dir))
	if r.running != "" {
		return errors.New("duplicate launch")
	}
	if r.startErr != nil {
		return r.startErr
	}
	r.running = filepath.Base(dir)
	return nil
}
func (r *handoffRuntime) Probe(context.Context) (ProbeResult, error) {
	return ProbeResult{Reachable: r.running != "", Health: Health{
		Status: "ok", Version: r.running, Runtime: "go", InstanceEpoch: "test-handoff",
		BridgeContractVersion: bridgeContract,
	}}, r.probeErr
}

func handoffFixture(t *testing.T) (runtimeUpdateFixture, *handoffRuntime) {
	t.Helper()
	f := newRuntimeUpdateFixture(t)
	r := &handoffRuntime{running: f.active.Version}
	f.updater.Control, f.updater.Launcher, f.updater.Health = r, r, r
	return f, r
}

func failSwap(t *testing.T, f runtimeUpdateFixture, step string, onFailure func()) RuntimeUpdateAttempt {
	t.Helper()
	injected := false
	fault := func() error {
		injected = true
		onFailure()
		return errors.New("injected swap failure")
	}
	files := activationFiles{
		move: func(from, to string) error {
			if step == "move" {
				return fault()
			}
			return os.Rename(from, to)
		},
		persist: func(path string, value ActiveRuntime) error {
			if filepath.Base(path) == step {
				return fault()
			}
			return persistActiveRuntime(path, value)
		},
	}
	attempt := f.updater.update(context.Background(), f.active, f.expected, files)
	if !injected {
		t.Fatalf("failure at %s not reached: %+v", step, attempt)
	}
	return attempt
}

func TestSwapFailureRestoresPreviousRuntime(t *testing.T) {
	for _, step := range []string{"move", "rollback.json", "current.json"} {
		t.Run(step, func(t *testing.T) {
			f, r := handoffFixture(t)
			previous := f.active
			previous.Version = "0.7.1"
			f.active.RollbackVersion = &previous.Version
			current := filepath.Join(f.root, "current.json")
			rollback := filepath.Join(f.root, "rollback.json")
			writeJSONFile(t, current, f.active)
			writeJSONFile(t, rollback, previous)
			if err := os.MkdirAll(f.updater.DataRoot, 0700); err != nil {
				t.Fatal(err)
			}
			db := filepath.Join(f.updater.DataRoot, "aku-browser.db")
			if err := os.WriteFile(db, []byte("fixture"), 0600); err != nil {
				t.Fatal(err)
			}
			attempt := failSwap(t, f, step, func() {
				if r.stops != 1 || r.running != "" {
					t.Fatal("fault did not follow shutdown")
				}
			})
			if r.running != f.active.Version || !reflect.DeepEqual(r.starts, []string{f.active.Version}) ||
				attempt.Code != "internal_error" || attempt.Phase != "rolling_back" || !attempt.Retryable {
				t.Errorf("runtime=%+v attempt=%+v", r, attempt)
			}
			for path, want := range map[string]ActiveRuntime{current: f.active, rollback: previous} {
				if got, err := loadActiveRuntimeFile(path); err != nil || !reflect.DeepEqual(got, want) {
					t.Errorf("%s = %+v (%v)", path, got, err)
				}
			}
			if b, err := os.ReadFile(db); err != nil || string(b) != "fixture" {
				t.Fatalf("database changed: %v", err)
			}
			// The interrupted candidate must not prevent a later normal update.
			retry := f.updater.Update(context.Background(), f.active, f.expected)
			if !retry.Succeeded() || !runtimeMetadataMatches(f.root, retry.Active) ||
				r.running != f.expected.ProductVersion || !reflect.DeepEqual(r.starts, []string{f.active.Version, f.expected.ProductVersion}) {
				t.Fatalf("retry=%+v runtime=%+v", retry, r)
			}
		})
	}
}

func TestSwapRecoveryPreservesChangedRollbackMetadata(t *testing.T) {
	f, r := handoffFixture(t)
	replacement := f.active
	replacement.Version = "0.7.2"
	path := filepath.Join(f.root, "rollback.json")
	attempt := failSwap(t, f, "current.json", func() { writeJSONFile(t, path, replacement) })
	if attempt.Code != "rollback_failed" || len(r.starts) != 0 || !metadataMatches(path, replacement) {
		t.Fatalf("attempt=%+v runtime=%+v", attempt, r)
	}
}

func TestReconcileCannotLaunchDuringSwapRecovery(t *testing.T) {
	f, r := handoffFixture(t)
	controller := testController(f.root, r, r)
	controller.Updater = f.updater
	attempt := failSwap(t, f, "move", func() {
		outcome := controller.Reconcile(context.Background(), validV2Request("reconcile_runtime").Extension)
		if outcome.Status != "busy" || len(r.starts) != 0 {
			t.Fatalf("concurrent reconcile=%+v launches=%v", outcome, r.starts)
		}
	})
	if attempt.Code != "internal_error" || !reflect.DeepEqual(r.starts, []string{f.active.Version}) {
		t.Fatalf("attempt=%+v launches=%v", attempt, r.starts)
	}
}

func TestPendingRollbackRequiresVerifiedShutdown(t *testing.T) {
	for _, scenario := range []string{"shutdown rejected", "stop unverified", "endpoint replaced", "wrong owner", "unreachable", "healthy"} {
		t.Run(scenario, func(t *testing.T) {
			f, r := handoffFixture(t)
			failed := f.active
			failed.Version = f.expected.ProductVersion
			failed.RuntimeRevision = f.expected.RuntimeRevision
			failed.RollbackVersion = &f.active.Version
			writeJSONFile(t, filepath.Join(f.root, "current.json"), failed)
			writeJSONFile(t, filepath.Join(f.root, "rollback.json"), f.active)
			r.running = failed.Version
			switch scenario {
			case "shutdown rejected":
				r.stopErr = errors.New("busy")
			case "stop unverified":
				r.waitErr = errors.New("timed out")
			case "endpoint replaced":
				r.afterStop = func() { r.running = "9.9.9" }
			case "wrong owner":
				r.running = "9.9.9"
			case "unreachable":
				r.running = ""
			}
			err := f.updater.RollbackPending(context.Background(), failed)
			if scenario == "healthy" || scenario == "unreachable" {
				if err != nil || !runtimeMetadataMatches(f.root, f.active) || !reflect.DeepEqual(r.starts, []string{f.active.Version}) || r.running != f.active.Version {
					t.Fatalf("rollback=%v runtime=%+v", err, r)
				}
			} else if err == nil || len(r.starts) != 0 || !runtimeMetadataMatches(f.root, failed) || (scenario == "wrong owner" && r.stops != 0) {
				t.Fatalf("unsafe rollback=%v runtime=%+v", err, r)
			}
		})
	}
}

type failedHealthRequest struct{ err error }

func (f failedHealthRequest) RoundTrip(*http.Request) (*http.Response, error) { return nil, f.err }

func TestHealthProbeAllowsTimeForLocalTCPRefusal(t *testing.T) {
	// Exercise the OS-specific dial error and timeout without contacting Sidecar.
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	client := runtimeHealthClient()
	client.Transport = &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp4", address)
	}}
	defer client.CloseIdleConnections()
	got, err := (HTTPHealthProber{Client: client}).Probe(context.Background())
	if err != nil || got.Reachable {
		t.Fatalf("closed test listener: %+v %v", got, err)
	}
}

func TestHealthTimeoutIsNotProofOfShutdown(t *testing.T) {
	client := runtimeHealthClient()
	client.Transport = failedHealthRequest{context.DeadlineExceeded}
	prober := HTTPHealthProber{Client: client}
	control := HTTPRuntimeUpdateControl{Client: client}
	if _, err := prober.Probe(context.Background()); err == nil {
		t.Fatal("timeout treated as stopped")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := control.WaitStopped(ctx); err == nil {
		t.Fatal("unverified shutdown accepted")
	}
	client.Transport = failedHealthRequest{syscall.ECONNREFUSED}
	if got, err := prober.Probe(context.Background()); err != nil || got.Reachable {
		t.Fatalf("refused probe: %+v %v", got, err)
	}
	if err := control.WaitStopped(context.Background()); err != nil {
		t.Fatalf("refusal: %v", err)
	}
}

func TestSwapFailureDoesNotLaunchOverAnotherRuntime(t *testing.T) {
	for _, scenario := range []string{"already restored", "foreign", "unknown", "new metadata", "start failed", "initially stopped"} {
		t.Run(scenario, func(t *testing.T) {
			f, r := handoffFixture(t)
			if scenario == "initially stopped" {
				r.running = ""
			}
			wantCode, starts := "rollback_failed", 0
			attempt := failSwap(t, f, "current.json", func() {
				switch scenario {
				case "already restored":
					r.running = f.active.Version
					wantCode = "internal_error"
				case "foreign":
					r.running = "9.9.9"
				case "unknown":
					r.probeErr = errors.New("unverified")
				case "new metadata":
					other := f.active
					other.RuntimeRevision = "changed-revision"
					writeJSONFile(t, filepath.Join(f.root, "current.json"), other)
				case "start failed":
					r.startErr = errors.New("not started")
					starts = 1
				case "initially stopped":
					wantCode = "internal_error"
				}
			})
			if len(r.starts) != starts || attempt.Code != wantCode || (wantCode == "rollback_failed" && (attempt.Retryable || attempt.Remediation != "reinstall_runtime")) {
				t.Fatalf("runtime=%+v attempt=%+v", r, attempt)
			}
			if scenario != "new metadata" {
				if _, err := os.Stat(filepath.Join(f.root, "rollback.json")); !os.IsNotExist(err) {
					t.Errorf("orphan rollback metadata: %v", err)
				}
			}
		})
	}
}
