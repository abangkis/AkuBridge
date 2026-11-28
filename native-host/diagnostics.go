package main

import (
	"encoding/json"
	"io"
	"sync"
	"time"

	d "github.com/abangkis/ai4u-diagnostics-go/pkg/diagnostics"
)

// DiagnosticWriter owns stderr JSON. Only protocol frames go through writeResponse.
type DiagnosticWriter struct {
	mu      sync.Mutex
	encoder *json.Encoder
	now     func() time.Time
}

type hostDiagnostic struct {
	Time      string      `json:"time"`
	Level     string      `json:"level"`
	Operation d.Operation `json:"operation"`
	Event     d.Phase     `json:"event"`
	Action    string      `json:"action,omitempty"`
	Status    string      `json:"status,omitempty"`
	Code      string      `json:"code,omitempty"`
	ElapsedMS *int64      `json:"elapsed_ms,omitempty"`
}

func NewDiagnosticWriter(w io.Writer) *DiagnosticWriter {
	return &DiagnosticWriter{encoder: json.NewEncoder(w), now: time.Now}
}

func (w *DiagnosticWriter) log(level string, event d.Phase) {
	w.write(hostDiagnostic{Level: level, Event: event})
}

func (w *DiagnosticWriter) request(level string, event d.Phase, action, status string, failure *ErrorState, started time.Time) {
	if w == nil {
		return
	}
	row := hostDiagnostic{Level: level, Event: event}
	if isKnownAction(action) {
		row.Action = action
	}
	switch status {
	case "ready", "updating", "restart_required", "busy", "incompatible", "error":
		row.Status = status
	}
	if failure != nil {
		row.Code = diagnosticErrorCode(failure.Code)
	}
	elapsed := d.Milliseconds(d.Observed[time.Duration]{Known: true, Value: time.Since(started)}, d.DurationPolicy{})
	row.ElapsedMS = &elapsed.Value
	w.write(row)
}

// Status and error details can originate in persisted update state. Only
// protocol codes enter stderr. Messages and extension-supplied IDs stay out.
func diagnosticErrorCode(code string) string {
	switch code {
	case "invalid_request", "unauthorized_extension", "protocol_incompatible", "runtime_incompatible", "host_upgrade_required",
		"runtime_busy", "runtime_start_failed", "data_version_incompatible", "update_check_failed", "download_failed",
		"signature_invalid", "checksum_invalid", "candidate_health_failed", "rollback_failed", "internal_error", "codex_not_found", "codex_check_failed":
		return code
	default:
		return "unknown"
	}
}

func (w *DiagnosticWriter) write(row hostDiagnostic) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	row.Operation = "native_host"
	row.Time = w.now().UTC().Format(time.RFC3339Nano)
	_ = w.encoder.Encode(row)
}
