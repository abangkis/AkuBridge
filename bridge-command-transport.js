// Bound both fetch and body decoding, including readers that ignore cancellation.
// Only race I/O here. Dispatch and capture must never run in a losing branch.
export async function withinSignal(signal, read) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([cancelled, read()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createBridgeCommandTransport({
  request = globalThis.fetch, bridgeHeaders, measureBridge, timeout = ms => AbortSignal.timeout(ms),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(),
}) {
  // Sidecar reserves a claim before sending its body. Never replay a lost
  // response. Require a queued job before another attempt at that same ID.
  const uncertain = new Set();

  async function exchange(url, headers, phase, bodyPhase, ms, body) {
    const signal = timeout(ms);
    const options = body === undefined ? { headers, cache: "no-store" } : {
      method: "POST", body, headers: { ...headers, "Content-Type": "application/json" },
    };
    const response = await measureBridge(phase, () => withinSignal(signal,
      () => request(url, { ...options, signal })));
    if (response.status === 204) return { response };
    const payload = await measureBridge(response.ok ? bodyPhase : "error_body",
      () => withinSignal(signal, () => response.json()));
    if (!response.ok) {
      const error = new Error(payload?.message || `Bridge ${phase} failed (${response.status}).`);
      error.responseStatus = response.status;
      throw error;
    }
    return { response, payload };
  }

  async function send({ endpoint, token, runId, recaptureId, commandId, owner, kind, body }) {
    const media = recaptureId !== undefined;
    const id = media ? recaptureId : runId;
    const key = (media ? "recapture:" : "run:") + id;
    const encoded = encodeURIComponent(id);
    const headers = bridgeHeaders(token);
    const sameHost = () => bridgeHeaders(token)["X-Aku-Capture-Instance"] === owner;
    if (!sameHost()) throw new Error("Capture owner changed before dispatch.");
    const phase = media ? (kind ? "media_result" : "media_claim") : (kind || "claim");
    const path = media ? "media-recaptures/" + encoded + "/" + (kind || "claim")
      : kind ? "commands/" + encodeURIComponent(commandId) + "/" + kind
      : "commands/next?runId=" + encoded;

    async function inspect() {
      if (!sameHost()) return null;
      const url = endpoint + "/api/" + (media ? "media-recaptures/" : "runs/") + encoded;
      const result = await exchange(url, headers, media ? "media_status" : "run",
        media ? "media_body" : "run_body", 5_000).catch(() => null);
      const job = media ? result?.payload?.recapture : result?.payload?.run;
      if (!sameHost() || job?.id !== id || (!media && job.captureCollector !== "bridge")) return null;
      const status = media ? job.status : job.bridgeCommandStatus;
      if (["queued", "completed", "failed", "cancelled"].includes(status)) uncertain.delete(key);
      return { job, status };
    }

    if (!kind && uncertain.has(key)) {
      const current = await inspect();
      if (!sameHost() || current?.status !== "queued") throw new Error("Sidecar did not confirm a queued capture.");
    }
    try {
      const claim = () => exchange(endpoint + "/api/bridge/" + path, headers, phase,
        media ? "media_body" : kind ? "run_body" : "claim_body", kind ? 20_000 : 10_000, body);
      let result = await claim();
      // A 204 can mean capture spacing. Retry only a confirmed unclaimed job
      // on the same host. Lost responses still use the uncertainty path below.
      if (media && !kind && result.response.status === 204) {
        const deadline = now() + 15_000;
        for (const delay of [1000, 2000, 3000, 3000, 3000]) {
          if (!sameHost() || now() + delay > deadline) break;
          await sleep(delay);
          if (!sameHost() || now() >= deadline) break;
          const current = await inspect();
          if (current?.status !== "queued" || !sameHost() || now() >= deadline) break;
          result = await claim();
          if (result.response.status !== 204) break;
        }
      }
      if (!sameHost()) throw new Error("Capture owner changed during dispatch.");
      if (!kind && result.response.status === 204) return result;
      const job = media ? result.payload?.recapture : kind ? result.payload?.run : result.payload?.command;
      if (!job?.id || (media || kind ? job.id : job.runId) !== id) {
        throw new Error("Sidecar response does not match the requested capture.");
      }
      uncertain.delete(key);
      return result;
    } catch (error) {
      uncertain.add(key);
      const current = await inspect();
      if (kind && current?.status === (kind === "observation" ? "completed" : "failed")) {
        return { payload: media ? { recapture: current.job } : { run: current.job } };
      }
      // Sidecar can persist an observation and then fail its next step.
      // Even HTTP 400 alone does not prove a failure POST is safe.
      if (kind === "observation" && error?.responseStatus === 400 && current?.status === "claimed") {
        error.allowFailureReport = true;
      }
      throw error;
    }
  }

  return { send };
}
