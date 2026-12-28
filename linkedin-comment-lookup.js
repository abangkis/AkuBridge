import { commentWindow } from "./linkedin-comment-window.js";

const targetPattern = /^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:(?:activity|ugcPost|share):\d{5,30}\/$/;
const actorPattern = /^https:\/\/www\.linkedin\.com\/in\/[a-zA-Z0-9_-]{1,200}$/;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const stop = (status, reason = status) => ({ status, reason });

async function bounded(operation, ms, fallback) {
  let timer;
  try {
    return await Promise.race([operation, new Promise(resolve => {
      timer = setTimeout(() => resolve(fallback), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export function createLinkedInCommentLookup(deps) {
  const { chrome, access, now = Date.now, delay = wait, budget = 8000 } = deps;
  const cache = new Map();
  let generation = 0;
  let active;
  chrome.permissions?.onRemoved?.addListener(() => { generation++; cache.clear(); });

  async function observe(action, host, key) {
    const { url, actorUrl } = action;
    const started = now(), owner = generation;
    const window = commentWindow(deps, url);
    let phase = "access", ended = false, opening;
    const stopped = () => ended || now() - started >= budget;
    const denied = () => stop("local", "access_denied");
    function interrupted() {
      if (stopped()) return stop("timeout");
      if (owner !== generation) return denied();
      if (window.reason) return stop("cancelled", window.reason);
    }
    async function checkOwner() {
      if (interrupted()) return interrupted();
      let state;
      try { state = await host.commentActive(); }
      catch { return stop("unavailable", "host_unreachable"); }
      if (state === "other_work") return stop("busy", state);
      if (["host_changed", "owner_changed", "reader_left"].includes(state)) return stop("cancelled", state);
      if (state !== "active") return stop("unavailable", "host_unreachable");
      return interrupted();
    }
    async function allowed() {
      return (await access()).some(s => s.source === "linkedin" &&
        s.ready && s.permissionGranted && s.scriptRegistered);
    }
    async function read() {
      if (!await allowed()) return denied();
      phase = "host";
      const blocked = await checkOwner();
      if (blocked) return blocked;
      for (const [id, entry] of cache) if (entry.until <= now()) cache.delete(id);
      if (cache.has(key)) {
        phase = "cache";
        return { ...cache.get(key).result, cached: true, reason: "cached" };
      }
      phase = "window";
      opening = window.open(stopped);
      await opening;
      while (!stopped()) {
        const cancel = await checkOwner();
        if (cancel) return cancel;
        phase = "navigation";
        const tab = await window.inspect();
        if (interrupted()) return interrupted();
        if (window.isChallenge(tab)) return stop("verification");
        if (window.ready(tab)) {
          phase = "document";
          const lease = await window.bind(tab);
          if (interrupted()) return interrupted();
          phase = "read";
          const result = await chrome.tabs.sendMessage(lease.tabId, {
            type: "AKU_BROWSER_LINKEDIN_COMMENT_LOOKUP", target: url, actorUrl,
          }, { documentId: lease.feedDocumentId }).catch(() => null);
          if (interrupted()) return interrupted();
          const changed = await checkOwner();
          if (changed) return changed;
          if (!await allowed()) return denied();
          await window.verify("after_capture");
          if (interrupted()) return interrupted();
          if (result?.status === "verification") return stop("verification");
          if (result?.status === "found" && result.postUrl === url && result.directContext?.length &&
              result.directContext.every(v => v.actorUrl === actorUrl && v.matchBasis === "actor_profile")) {
            return { status: "found", postUrl: url, directContext: result.directContext, reason: "matched" };
          }
          if (result?.status === "not_found" && now() - started >= 4500) return stop("not_found");
        }
        await delay(500);
      }
      return stop("timeout");
    }

    let outcome;
    try {
      outcome = await bounded(read(), budget, stop("timeout"));
    } catch {
      outcome = interrupted() || stop("unavailable", phase === "window" ? "window_unavailable" : "read_failed");
    }
    ended = true;
    // A late windows.create must still release its own tab. Leave headroom
    // for the split transport's 12 s response deadline if Chrome stalls.
    const cleanup = await bounded(Promise.resolve(opening).catch(() => {}).then(window.cleanup), 1500, "pending");
    if (outcome.status === "found") {
      if (owner !== generation) outcome = denied();
      else if (cleanup === "preserved" || cleanup === "gone") outcome = stop("cancelled", window.reason || "tab_closed");
    }
    const { reason, ...result } = outcome;
    if (reason === "matched" && cleanup === "closed") {
      if (cache.size >= 8) cache.delete(cache.keys().next().value);
      cache.set(key, { result, until: now() + 90000 });
    }
    return { ...result, diagnostics: { phase, reason, cleanup, elapsedMs: Math.min(60000, Math.max(0, now() - started)) } };
  }

  return function lookup(action, host) {
    if (action.source !== "linkedin" || !targetPattern.test(action.url) ||
        !actorPattern.test(action.actorUrl) || !host?.commentActive) return { status: "local" };
    const key = JSON.stringify([host.instanceEpoch, host.key, action.url, action.actorUrl]);
    if (active) return key === active.key && active.id === action.id ? active.promise : { status: "busy" };
    const promise = observe(action, host, key).finally(() => { active = null; });
    active = { key, promise, id: action.id };
    return promise;
  };
}
