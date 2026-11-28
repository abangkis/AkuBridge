package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestHostPreservesRequestCorrelationAndStructuredDiagnostics(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	var diagnostics bytes.Buffer
	writer := NewDiagnosticWriter(&diagnostics)
	writer.now = func() time.Time {
		return time.Date(2026, 7, 28, 10, 0, 0, 0, time.UTC)
	}
	host := Host{
		Controller: testController(
			root,
			&sequenceProber{results: []probeStep{{result: readyProbe()}}},
			&recordingLauncher{},
		),
		Diagnostic: writer,
	}
	request := validRequest("status")

	response := host.Handle(context.Background(), request)

	if response.RequestID != request.RequestID || response.Action != request.Action || response.Status != "ready" {
		t.Fatalf("request correlation failed: %#v", response)
	}
	var entry map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(diagnostics.Bytes()), &entry); err != nil {
		t.Fatalf("stderr diagnostic is not JSON: %v", err)
	}
	if entry["event"] != "request_completed" || entry["status"] != "ready" || entry["operation"] != "native_host" || entry["action"] != "status" || entry["time"] != "2026-07-28T10:00:00Z" {
		t.Fatalf("unexpected diagnostic: %#v", entry)
	}
}

type unavailableSink struct{}

func (unavailableSink) Write([]byte) (int, error) { return 0, errors.New("sink unavailable") }

func TestHostDiagnosticFailurePreservesProtocolAndRedactsPrivateInputs(t *testing.T) {
	var stderr bytes.Buffer
	request := validRequest("check_codex")
	request.RequestID = "private-request-id-1234"
	failure := protocolError("private-code", "private text", true, "retry")
	host := Host{Diagnostic: NewDiagnosticWriter(&stderr), CodexChecker: fixedCodexChecker{err: failure}}
	response := host.Handle(context.Background(), request)
	if response.RequestID != request.RequestID || response.Error != failure {
		t.Fatal("response lost its request or failure")
	}
	var row hostDiagnostic
	if err := json.Unmarshal(stderr.Bytes(), &row); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(stderr.String(), "private") || row.Code != "unknown" || row.ElapsedMS == nil || *row.ElapsedMS < 0 {
		t.Fatal("invalid diagnostic", stderr.String())
	}
	request.Action = "private-action"
	stderr.Reset()
	response = host.Handle(context.Background(), request)
	if response.Error == nil || response.Error.Code != "invalid_request" || strings.Contains(stderr.String(), "private") {
		t.Fatal("rejection contract changed")
	}
	host.Diagnostic = NewDiagnosticWriter(unavailableSink{})
	if got := host.Handle(context.Background(), request); got.RequestID != request.RequestID || got.Error.Code != response.Error.Code {
		t.Fatal("stderr failure changed response")
	}
}

func TestHostRoutesV2ReconcileWithoutRunningUpdater(t *testing.T) {
	root := writeActiveRuntime(t, activeFixture())
	updater := &recordingRuntimeUpdater{}
	controller := testController(root, &sequenceProber{results: []probeStep{{result: readyProbe()}}}, &recordingLauncher{})
	controller.Updater = updater
	request := validV2Request("reconcile_runtime")

	response := (Host{Controller: controller}).Handle(context.Background(), request)

	if response.Status != "ready" || response.Action != "reconcile_runtime" || updater.updateCalls != 0 {
		t.Fatalf("reconcile response=%+v updateCalls=%d", response, updater.updateCalls)
	}
}

func TestHostRejectsUnknownActionWithoutRuntimeAuthority(t *testing.T) {
	prober := &sequenceProber{}
	launcher := &recordingLauncher{}
	host := Host{Controller: testController(t.TempDir(), prober, launcher)}
	request := validRequest("status")
	request.Action = "execute_shell"

	response := host.Handle(context.Background(), request)

	if response.Status != "error" || response.Error == nil || response.Error.Code != "invalid_request" {
		t.Fatalf("unknown action response is not typed: %#v", response)
	}
	if response.Action != "status" {
		t.Fatalf("invalid action leaked into schema response: %s", response.Action)
	}
	if prober.calls != 0 || launcher.calls != 0 {
		t.Fatal("unknown action reached runtime authority")
	}
}

func TestStageSevenShutdownRequiresExplicitIdleHandoff(t *testing.T) {
	prober := &sequenceProber{}
	launcher := &recordingLauncher{}
	controller := testController(writeActiveRuntime(t, activeFixture()), prober, launcher)
	control := &fakeRuntimeUpdateControl{ready: true}
	controller.UpdateControl = control
	host := Host{Controller: controller}

	response := host.Handle(context.Background(), validRequest("shutdown_if_idle"))

	if response.Status != "ready" || response.Error != nil || response.Runtime.ProcessState != "stopped" {
		t.Fatalf("shutdown boundary is unclear: %#v", response)
	}
	if control.shutdownCalls != 1 || prober.calls != 0 || launcher.calls != 0 {
		t.Fatal("shutdown escaped the idle handoff boundary")
	}
}

func TestHostChecksCodexWithoutStartingAnotherRuntime(t *testing.T) {
	prober := &sequenceProber{}
	launcher := &recordingLauncher{}
	host := Host{
		Controller:   testController(t.TempDir(), prober, launcher),
		CodexChecker: fixedCodexChecker{state: CodexState{Status: "available"}},
	}

	response := host.Handle(context.Background(), validRequest("check_codex"))

	if response.Status != "ready" || response.Codex == nil || response.Codex.Status != "available" {
		t.Fatalf("Codex result is not typed: %#v", response)
	}
	if response.Runtime != nil || prober.calls != 0 || launcher.calls != 0 {
		t.Fatal("Codex check reached the runtime process lifecycle")
	}
}

type fixedCodexChecker struct {
	state CodexState
	err   *ErrorState
}

func (checker fixedCodexChecker) Check(context.Context) (CodexState, *ErrorState) {
	return checker.state, checker.err
}
