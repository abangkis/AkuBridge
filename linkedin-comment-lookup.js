// A read-only observation owned by the split capture host. No feed leases,
// scrolling, expansion, persistent history of results or provider calls.
const targetPattern = /^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:(?:activity|ugcPost|share):\d{5,30}\/$/;
const actorPattern = /^https:\/\/www\.linkedin\.com\/in\/[a-zA-Z0-9_-]{1,200}$/;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createLinkedInCommentLookup({ chrome, access, now = Date.now, delay = wait, budget = 8000 }) {
  const cache = new Map();
  let generation = 0;
  let active;
  chrome.permissions?.onRemoved?.addListener(() => { generation++; cache.clear(); });

  async function observe(action, host, key) {
    const { url, actorUrl } = action;
    const started = now(), owner = generation;
    let tab, windowId, adopted = false, expired = false, timer;
    const onActive = info => { if (tab && info.tabId === tab.id) adopted = true; };
    const allowed = async () => {
      const sources = await access();
      return owner === generation && sources.some(s => s.source === "linkedin" &&
        s.ready && s.permissionGranted && s.scriptRegistered);
    };
    const live = async () => !expired && !adopted && await host.commentActive() &&
      !expired && !adopted && owner === generation;
    const cleanup = async () => {
      if (!tab || adopted) return;
      try {
        const current = await chrome.tabs.get(tab.id);
        if (!adopted && !current.active && current.windowId === windowId) {
          await chrome.tabs.remove(tab.id);
        }
      } catch { /* Already closed or no longer accessible. */ }
    };
    async function read() {
      if (!await allowed()) return { status: "local" };
      if (!await live()) return { status: "busy" };
      for (const [id, entry] of cache) if (entry.until <= now()) cache.delete(id);
      if (cache.has(key)) return { ...cache.get(key).result, cached: true };
      const anchor = await chrome.tabs.get(host.tabId);
      windowId = anchor.windowId;
      if (!Number.isInteger(windowId) || !await live()) return { status: "cancelled" };
      tab = await chrome.tabs.create({ windowId, url, active: false });
      if (expired) await cleanup();
      while (!expired && now() - started < budget) {
        if (!await live()) return { status: "cancelled" };
        const current = await chrome.tabs.get(tab.id);
        if (current.active || current.windowId !== windowId || adopted) return { status: "cancelled" };
        const path = (current.pendingUrl || current.url || "").split(/[?#]/)[0];
        if (/^https:\/\/www\.linkedin\.com\/(?:checkpoint|login|authwall|uas|challenge)\b/.test(path)) {
          return { status: "verification" };
        }
        if (current.status === "complete" && !current.pendingUrl) {
          if (path.replace(/\/?$/, "/") !== url) return { status: "unavailable" };
          const result = await chrome.tabs.sendMessage(tab.id, {
            type: "AKU_BROWSER_LINKEDIN_COMMENT_LOOKUP", target: url, actorUrl,
          }, { frameId: 0 }).catch(() => null);
          if (result?.status === "verification") return { status: "verification" };
          if (result?.status === "found" && result.postUrl === url && result.directContext?.length &&
              result.directContext.every(v => v.actorUrl === actorUrl && v.matchBasis === "actor_profile")) {
            if (!await allowed() || !await live()) return { status: "cancelled" };
            if (cache.size >= 8) cache.delete(cache.keys().next().value);
            cache.set(key, { result, until: now() + 90000 });
            return result;
          }
          if (result?.status === "not_found" && now() - started >= 4500) return { status: "not_found" };
        }
        await delay(500);
      }
      return { status: "timeout" };
    }
    chrome.tabs.onActivated?.addListener(onActive);
    try {
      return await Promise.race([read(), new Promise(resolve => {
        timer = setTimeout(() => resolve({ status: "timeout" }), budget);
      })]);
    } catch {
      return { status: "unavailable" };
    } finally {
      expired = true;
      clearTimeout(timer);
      await cleanup();
      chrome.tabs.onActivated?.removeListener(onActive);
    }
  }

  return function lookup(action, host) {
    if (action.source !== "linkedin" || !targetPattern.test(action.url) ||
        !actorPattern.test(action.actorUrl) || !host?.commentActive) return { status: "local" };
    const key = JSON.stringify([host.instanceEpoch, host.key, action.url, action.actorUrl]);
    if (active) return key === active.key ? active.promise : { status: "busy" };
    const promise = observe(action, host, key).finally(() => { active = null; });
    active = { key, promise };
    return promise;
  };
}
