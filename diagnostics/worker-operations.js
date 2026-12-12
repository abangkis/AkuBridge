import "./state-core.js";
import "./recorder.js";

const levels = Object.freeze({
  resume_self_reload: "error",
  startup_dispatch_poll: "warn",
  restore_dispatch: "error",
  remove_obsolete_schedule: "warn",
  resume_install_recovery: "warn",
  expire_install_recovery: "warn",
  alarm_dispatch_poll: "warn",
  host_dispatch_poll: "warn",
  heartbeat_retry: "warn",
  heartbeat_exhausted: "warn",
  recover_installed_tab: "warn",
  reconcile_install_permissions: "warn",
  resume_startup_recovery: "warn",
  reconcile_startup_permissions: "warn",
  pump_after_dispatch: "warn",
  recover_updated_tab: "warn",
  reconcile_changed_permissions: "warn",
  inject_tab_relay: "warn",
  background_command: "error",
});

const dispatchSteps = new Set(["heartbeat_refresh", "lease_reconciliation", "pending_command_poll"]);
const workerCodes = new Set([
  "background_dispatch_deferred", "heartbeat_timeout", "duplicate_command", "challenge_required",
  "wrong_page", "tab_stale", "tab_replaced", "cleanup_pending",
]);

let recorder;
export function reportWorkerIssue(phase, failure) {
  try {
    if (!Object.hasOwn(levels, phase)) return;
    recorder ??= globalThis.AkuDiagnosticRecorder.create("service_worker");
    recorder.advance(phase);
    const { location, sequence } = recorder.snapshot();
    const code = typeof failure === "string" ? failure : failure?.code;
    const reason = workerCodes.has(code) ? code : "unavailable";
    const level = levels[phase];
    const event = { ...location, sequence, level, reason };
    if (reason === "background_dispatch_deferred") {
      const step = failure?.details?.stage;
      if (dispatchSteps.has(step)) event.step = step;
    }
    console[level]("bridge_activity", event);
  } catch { /* Observations must not change worker control flow. */ }
}
