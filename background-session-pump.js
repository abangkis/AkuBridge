const timedStates = new Set(["capture_spacing", "temporary_backoff"]);
const dispatchStates = new Set([...timedStates, "already_claimed", "empty", "capture_active"]);

export function readDispatchDecision(response) {
  const state = response.headers?.get("X-Aku-Dispatch-State");
  if (!dispatchStates.has(state)) return { state: "unavailable" };
  if (!timedStates.has(state)) return { state };
  const raw = response.headers.get("X-Aku-Dispatch-Not-Before");
  // Sidecar rounds up to milliseconds and emits UTC RFC3339Nano.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(raw)) return { state };
  const notBefore = Date.parse(raw);
  if (!Number.isFinite(notBefore) || new Date(notBefore).toISOString().slice(0, 19) !== raw.slice(0, 19)) return { state };
  return { state, notBefore };
}

// Direct Timeline messages and the background pump share a hold. This is
// only a hint within one worker lifetime. Sidecar owns every actual claim.
export function createDispatchPacing() {
  const holds = new Map();
  return {
    current({ runId, endpoint, token, owner }, now) {
      for (const [key, hold] of holds) {
        if (hold.decision.notBefore <= now) holds.delete(key);
      }
      const hold = holds.get(runId);
      if (hold && hold.endpoint === endpoint && hold.token === token && hold.owner === owner) return hold.decision;
    },
    remember(scope, decision, now) {
      if (!(decision.notBefore > now)) return;
      if (holds.size >= 32) holds.delete(holds.keys().next().value);
      holds.set(scope.runId, { ...scope, decision });
    },
  };
}

export function createSingleFlightSessionPump(run) {
  if (typeof run !== "function") throw new TypeError("Session pump requires a runner.");

  let active = null;
  return (...args) => {
    if (active) return active;
    active = Promise.resolve()
      .then(() => run(...args))
      .finally(() => {
        active = null;
      });
    return active;
  };
}
