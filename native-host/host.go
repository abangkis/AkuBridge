package main

import (
	"context"
	"time"
)

type Host struct {
	Controller   RuntimeController
	CodexChecker CodexChecker
	Diagnostic   *DiagnosticWriter
}

func (host Host) Handle(ctx context.Context, request Request) Response {
	started := time.Now()
	if validationError := validateRequest(request); validationError != nil {
		status := "error"
		if validationError.Code == "protocol_incompatible" {
			status = "incompatible"
		}
		host.Diagnostic.request("warn", "request_rejected", "", "", validationError, started)
		return errorResponse(request, status, nil, UpdateState{Phase: "idle"}, validationError)
	}

	if request.Action == "check_codex" {
		codex, state := CodexState{Status: "error"}, protocolError(
			"codex_check_failed",
			"Codex availability could not be checked.",
			true,
			"retry",
		)
		if host.CodexChecker != nil {
			codex, state = host.CodexChecker.Check(ctx)
		}
		status := "error"
		if state == nil {
			status = "ready"
		}
		host.Diagnostic.request("info", "request_completed", request.Action, status, state, started)
		return Response{
			SchemaVersion: responseProtocolVersion(request),
			Kind:          "response",
			RequestID:     request.RequestID,
			Action:        request.Action,
			Status:        status,
			Runtime:       nil,
			Update:        UpdateState{Phase: "idle"},
			Error:         state,
			Codex:         &codex,
		}
	}

	var outcome Outcome
	switch request.Action {
	case "status":
		outcome = host.Controller.Status(ctx, request.Extension)
	case "ensure_runtime":
		outcome = host.Controller.Ensure(ctx, request.Extension)
	case "reconcile_runtime":
		outcome = host.Controller.Reconcile(ctx, request.Extension)
	case "shutdown_if_idle":
		outcome = host.Controller.ShutdownIfIdle(ctx, request.Extension)
	}
	host.Diagnostic.request("info", "request_completed", request.Action, outcome.Status, outcome.Error, started)
	return Response{
		SchemaVersion: responseProtocolVersion(request),
		Kind:          "response",
		RequestID:     request.RequestID,
		Action:        request.Action,
		Status:        outcome.Status,
		Runtime:       outcome.Runtime,
		Update:        outcome.Update,
		Error:         outcome.Error,
	}
}
