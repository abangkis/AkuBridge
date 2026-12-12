import { sourceIds } from "./source-catalog.js";
import { captureSurfacePolicyIdentity } from "./capture-surface-policy.js";
import { focusPolicyEvidence, inspectCaptureSurface } from "./capture-surface-telemetry.js";

// Reporting has no resource authority. Read headers at request time so the
// current split-capture instance remains the request owner.
export function createCaptureSurfaceReporter({ bridgeHeaders, responseError, measureBridge = (_, call) => call(),
  report = () => {}, stillCurrent = async () => true,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  async function postCaptureSurfaceEvents(
    endpoint,
    token,
    sessionId,
    runId,
    fallbackSource,
    events,
  ) {
    if (
      typeof endpoint !== "string" ||
      typeof token !== "string" ||
      typeof sessionId !== "string" ||
      !sessionId ||
      !Array.isArray(events) ||
      events.length === 0
    ) return;
    const executingPolicy = await captureSurfacePolicyIdentity();
    const payload = events.flatMap((event) => {
      const source = sourceIds().includes(event?.source)
        ? event.source
        : sourceIds().includes(fallbackSource)
          ? fallbackSource
          : null;
      if (typeof event?.event !== "string") return [];
      return [{
        id: createCaptureSurfaceEventId(),
        sessionId,
        runId: typeof runId === "string" ? runId : "",
        source,
        event: event.event,
        outcome: String(event.outcome ?? event.detail?.outcome ?? "").slice(0, 120),
        detail: {
          ...(event.detail && typeof event.detail === "object" ? event.detail : {}),
          captureSurfacePolicy: executingPolicy,
        },
        occurredAt: typeof event.occurredAt === "string"
          ? event.occurredAt
          : new Date().toISOString(),
      }];
    });
    if (payload.length === 0) return;
    for (const row of payload) {
      try {
        if (row.outcome === "hidden_feed_window_moved") report("feed_recovery", "moved");
        if (row.outcome === "hidden_feed_window_declined") report("feed_recovery", row.detail.reason);
      } catch { /* Optional diagnostics never gate delivery. */ }
    }
    // Only replay a cleanup batch. Sidecar deduplicates each event by ID,
    // including a partially accepted batch whose response was lost.
    const cleanup = payload.some(row => row.event === "released" ||
      (row.event === "reconciled" && row.detail.cleanupScope === "browser_lease" &&
       row.detail.cleanup?.leaseId === sessionId));
    const body = JSON.stringify({ events: payload });
    const headers = bridgeHeaders(token);
    const send = (current, timeout) => measureBridge("surface_events", () =>
      fetch(`${endpoint}/api/bridge/capture-surfaces/events`, {
        method: "POST", signal: AbortSignal.timeout(timeout),
        headers: { ...current, "Content-Type": "application/json" }, body,
      }));
    const deadline = Date.now() + 5000;
    let response, failure;
    try {
      response = await send(headers, cleanup ? 3000 : 5000);
    } catch (error) {
      failure = error;
    }
    const transient = response
      ? [408, 500, 502, 503, 504].includes(response.status) && !response.headers?.get("Retry-After")
      : ["TimeoutError", "TypeError", "NetworkError"].includes(failure?.name);
    if (cleanup && transient) {
      report("receipt", "retry");
      await wait(250);
      let valid = false;
      try {
        valid = await stillCurrent(endpoint, token, sessionId);
      } catch {
        // Ownership cannot be verified. Preserve the original transport error.
      }
      const current = bridgeHeaders(token);
      const remaining = Math.min(1750, deadline - Date.now());
      if (!valid || current["X-Aku-Capture-Instance"] !== headers["X-Aku-Capture-Instance"]) {
        report("receipt", "owner_changed");
      } else if (remaining > 0) {
        try {
          response = await send(current, remaining);
          failure = null;
        } catch (error) {
          failure = error;
        }
        report("receipt", !failure && response?.ok ? "recovered" : "exhausted");
      } else {
        report("receipt", "exhausted");
      }
    } else if (cleanup) {
      report("receipt", response?.ok ? "recorded" : "failed");
    }
    if (failure) throw failure;
    if (!response.ok) throw new Error(await responseError(response, "Could not record capture-surface telemetry"));
  }

  function captureSurfaceEvent(event, source, detail = {}) {
    return {
      event,
      source: sourceIds().includes(source) ? source : null,
      outcome: String(detail.outcome ?? "").slice(0, 120),
      detail: { ...focusPolicyEvidence(), ...detail },
      occurredAt: new Date().toISOString(),
    };
  }

  function createCaptureSurfaceEventId() {
    if (typeof crypto?.randomUUID === "function") {
      return `capture_surface_${crypto.randomUUID()}`;
    }
    return `capture_surface_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
  }

  // Preparation can fail before the caller receives a prepared tab. Read the
  // live event array here, after any window move or focus check has appended
  // its evidence. The original error stays authoritative.
  async function recordPreparationFailure(chromeApi, tabId, source, error, events, trace) {
    const prior = Array.isArray(error?.captureSurfaceLifecycle) ? error.captureSurfaceLifecycle : [];
    const retained = [...new Set([...events, ...prior])];
    error.captureSurfaceLifecycle = retained;
    const { phase, recovery } = trace;
    report("preparation", phase);
    // A stalled browser must not hold the failure submission indefinitely.
    let timer;
    let surface;
    try {
      surface = await Promise.race([
        inspectCaptureSurface(chromeApi, tabId),
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ available: false, reason: "inspection_timeout" }), 250);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    retained.push(captureSurfaceEvent("reconciled", source, {
      outcome: "preparation_failed", phase, recovery, surface,
    }));
  }

  return { postCaptureSurfaceEvents, captureSurfaceEvent, recordPreparationFailure };
}
