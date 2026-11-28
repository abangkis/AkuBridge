import "./state-core.js";
import "./recorder.js";

// One sequence per worker client, including overlapping CONNECT and poll events.
export function createSplitCaptureReporter(handlers, emit = event => console.info("capture_activity", event)) {
  const trace = globalThis.AkuDiagnosticRecorder.create("capture_worker");
  return function report({ phase, elapsedMs, status, kind, reason, polling, actionId, actionType }) {
    try {
      trace.advance(phase, { known: Number.isSafeInteger(elapsedMs) && elapsedMs >= 0, value: elapsedMs });
      const { location, sequence, elapsed } = trace.snapshot();
      const event = { ...location, sequence };
      if (elapsed.known) event.elapsed_ms = elapsed.value;
      if (Number.isInteger(status)) event.status = status;
      if (kind) event.kind = kind;
      if (reason) event.reason = reason;
      if (typeof polling === "boolean") event.polling = polling;
      if (typeof actionId === "string" && /^split_[0-9a-f]{32}$/.test(actionId)) event.actionId = actionId;
      if (typeof actionType === "string" && Object.hasOwn(handlers, actionType)) event.actionType = actionType;
      emit(event);
    } catch { /* Diagnostics cannot interrupt capture. */ }
  };
}
