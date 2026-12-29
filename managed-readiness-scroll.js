import "./bounded-capture-policy.js";
import "./diagnostics/state-core.js";
import "./diagnostics/recorder.js";

// Only bounded geometry and known dispositions may cross into persisted coverage.
function revealDetails(result) {
  if (result?.ok !== true) return {};
  const details = {};
  if (["guard_failed", "deadline", "state_changed", "invalid_viewport", "detached",
    "hidden", "outside_path", "too_far", "requested"].includes(result.reason)) {
    details.reason = result.reason;
  }
  for (const key of ["targetTopPx", "viewportHeightPx", "distancePx", "leadInPx"]) {
    if (Number.isInteger(result[key]) && result[key] >= 0 && result[key] <= 65535) details[key] = result[key];
  }
  return details;
}

// One budget per command, shared across tab retries and hydration probes.
export function createReadinessScroll(payload, policy) {
  if (policy?.revealCandidate !== true || payload.mode !== "catch_up" || payload.targetUrl ||
      payload.foregroundAuthorized || !payload.captureLeaseId || (payload.acquisitionRound ?? 1) !== 1) return null;
  const bounded = globalThis.AkuBoundedCapturePolicy;
  const plan = bounded.normalizeCapturePlan(payload);
  if (plan.scrolls < 1) return null;
  let attempted = false, evidence = null;
  function record(outcome, reserved, sample, result) {
    evidence = { outcome, reserved };
    try {
      const recorder = globalThis.AkuDiagnosticRecorder.create("readiness_scroll");
      recorder.advance("reveal_candidate");
      recorder.disposition(outcome);
      const { location, disposition } = recorder.snapshot();
      evidence = { ...location, ...revealDetails(result), outcome: disposition, reserved,
        candidatesBefore: sample.selectorCandidateCount, rejectedBefore: sample.visibleStructuralCandidateCount };
    } catch { /* Measurement cannot restore spent budget or admit a card. */ }
  }
  return {
    preserveLeadIn: payload.source === "x" && payload.adapterGrant?.version === 2 &&
      payload.adapterGrant.source === "x" && payload.adapterDelivery?.seq === 1 &&
      plan.scrolls > 1 && plan.scrollFraction === 0.5,
    get evidence() { return evidence; },
    async attempt(sample, elapsed, deadline, reveal) {
      if (attempted || elapsed < 1500 || deadline - Date.now() < 500 ||
          !bounded.canRevealCandidate(sample)) return;
      attempted = true;
      let sent = false;
      try {
        const result = await reveal(payload.captureLeaseId, () => { sent = true; });
        if (!sent) record("not_authorized", false, sample);
        else if (result?.ok === true && result.moved === false) record("no_target", false, sample, result);
        else record(result?.ok === true && result.moved === true ? "requested" : "unconfirmed", true, sample, result);
      } catch {
        // A lost reply may follow a real scroll. Never issue it twice.
        record(sent ? "unconfirmed" : "not_authorized", sent, sample);
      }
    },
  };
}
