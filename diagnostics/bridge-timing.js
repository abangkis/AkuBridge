import "./state-core.js";
import "./recorder.js";

const KEY = "akuBridgeCommunicationV1";
const MAX_PENDING = 32, MAX_RECENT = 16;
const phases = new Set([
  "bootstrap", "bootstrap_body", "split_poll", "split_body", "split_result", "split_retire",
  "source_prepare", "reader_request", "heartbeat", "heartbeat_body", "session", "session_body",
  "pending", "pending_body", "claim", "claim_body", "observation", "failure", "surface_events",
  "run", "run_body",
  "media_claim", "media_result", "media_status", "media_body", "error_body", "reload_accept",
]);
const outcomes = new Set(["pending", "response", "read", "timeout", "aborted", "error"]);
const count = n => Number.isSafeInteger(n) && n >= 0;

// Re-project stored data at the reporting boundary. Never retain request
// arguments, response bodies, exception messages or host identity in events.
function project(row) {
  if (!phases.has(row?.phase) || !outcomes.has(row.outcome) ||
      !count(row.startedAt) || !count(row.sequence)) return [];
  const { phase, sequence, startedAt, outcome } = row;
  const event = { phase, sequence, startedAt, outcome };
  if (outcome !== "pending" && count(row.elapsed_ms)) event.elapsed_ms = row.elapsed_ms;
  if (outcome === "response" && Number.isInteger(row.status) && row.status >= 100 && row.status <= 599) {
    event.status = row.status;
  }
  if ((phase === "split_poll" || phase === "pending") && count(row.gap_ms)) event.gap_ms = row.gap_ms;
  return [event];
}

export function createBridgeTiming({ storage, owner = () => null, now = () => performance.now(),
  wall = Date.now, emit = event => console.info("bridge_activity", event) } = {}) {
  const recorder = globalThis.AkuDiagnosticRecorder.create("bridge_communication");
  const pending = new Set(), recent = [];
  const pollEnds = new Map();
  let prior, writing = false, dirty = false;
  const ready = (async () => {
    try { prior = (await storage?.get(KEY))?.[KEY]; } catch { /* Optional evidence. */ }
  })();

  // Coalesce bursts behind a single writer. No timer, retry loop or storage
  // promise participates in the request, its timeout or admission decisions.
  async function checkpoint() {
    if (!storage) return;
    dirty = true;
    if (writing) return;
    writing = true;
    try {
      await ready;
      while (dirty) {
        dirty = false;
        const key = owner();
        if (!key) continue; // Do not replace the last host's evidence during bootstrap.
        const rows = [...pending, ...recent.slice().reverse()].filter(row => row.owner === key).flatMap(project);
        await storage.set({ [KEY]: { owner: key, rows } });
      }
    } catch { /* The next observation can try again. */ }
    finally { writing = false; }
  }

  function measure(phase, operation) {
    if (!phases.has(phase) || pending.size >= MAX_PENDING) return operation();
    let start, row;
    try {
      start = now();
      recorder.advance(phase);
      row = { phase, sequence: recorder.snapshot().sequence, startedAt: wall(), outcome: "pending", owner: owner() };
      const lastPollEnd = pollEnds.get(phase);
      if (lastPollEnd && lastPollEnd.owner === row.owner) {
        row.gap_ms = Math.round(start - lastPollEnd.at);
      }
      pending.add(row);
      void checkpoint();
    } catch { return operation(); }
    function finish(outcome, value) {
      pending.delete(row);
      try {
        const end = now();
        if (phase === "split_poll" || phase === "pending") pollEnds.set(phase, { at: end, owner: row.owner });
        row.outcome = outcome;
        if (outcome === "response") row.status = value?.status;
        const duration = Math.round(end - start);
        if (count(duration)) row.elapsed_ms = duration;
        recent.push(row);
        if (recent.length > MAX_RECENT) recent.shift();
        void checkpoint();
        emit({ operation: "bridge_communication", ...project(row)[0] });
      } catch { /* Preserve the transport result even if reporting fails. */ }
    }
    function failed(error) {
      let outcome = "error";
      try {
        if (error?.name === "TimeoutError") outcome = "timeout";
        if (error?.name === "AbortError") outcome = "aborted";
      } catch { /* Untrusted rejection. */ }
      finish(outcome);
    }
    try {
      const result = operation();
      Promise.resolve(result).then(value => finish(phase.endsWith("_body") ? "read" : "response", value), failed);
      return result;
    } catch (error) { failed(error); throw error; }
  }

  function previous() {
    try {
      if (prior?.owner && prior.owner === owner() && Array.isArray(prior.rows)) {
        return prior.rows.slice(0, MAX_PENDING + MAX_RECENT).flatMap(project);
      }
    } catch { /* No verified worker history. */ }
    return [];
  }
  return { measure, previous };
}
