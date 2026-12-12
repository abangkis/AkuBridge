import "./bounded-capture-policy.js";
import "./diagnostics/state-core.js";
import "./diagnostics/recorder.js";

// One budget per command, shared across tab retries and hydration probes.
export function createReadinessScroll(payload, policy) {
  if (policy?.revealCandidate !== true || payload.mode !== "catch_up" || payload.targetUrl ||
      payload.foregroundAuthorized || !payload.captureLeaseId || (payload.acquisitionRound ?? 1) !== 1) return null;
  const bounded = globalThis.AkuBoundedCapturePolicy;
  if (bounded.normalizeCapturePlan(payload).scrolls < 1) return null;
  let attempted = false, evidence = null;
  function record(outcome, reserved, sample) {
    evidence = { outcome, reserved };
    try {
      const recorder = globalThis.AkuDiagnosticRecorder.create("readiness_scroll");
      recorder.advance("reveal_candidate");
      recorder.disposition(outcome);
      const { location, disposition } = recorder.snapshot();
      evidence = { ...location, outcome: disposition, reserved,
        candidatesBefore: sample.selectorCandidateCount, rejectedBefore: sample.visibleStructuralCandidateCount };
    } catch { /* Measurement cannot restore spent budget or admit a card. */ }
  }
  return {
    get evidence() { return evidence; },
    async attempt(sample, elapsed, deadline, reveal) {
      if (attempted || elapsed < 1500 || deadline - Date.now() < 500 ||
          !bounded.canRevealCandidate(sample)) return;
      attempted = true;
      let sent = false;
      try {
        const result = await reveal(payload.captureLeaseId, () => { sent = true; });
        if (!sent) record("not_authorized", false, sample);
        else if (result?.ok === true && result.moved === false) record("no_target", false, sample);
        else record(result?.ok === true && result.moved === true ? "requested" : "unconfirmed", true, sample);
      } catch {
        // A lost reply may follow a real scroll. Never issue it twice.
        record(sent ? "unconfirmed" : "not_authorized", sent, sample);
      }
    },
  };
}
