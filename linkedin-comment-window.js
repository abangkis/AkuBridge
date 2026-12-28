// A selected tab in a minimized window is normal. Only the exclusive window,
// original tab and pinned main document together authorize reading or removal.
const challenge = /^https:\/\/www\.linkedin\.com\/(?:checkpoint|login|authwall|uas|challenge)\b/;
const path = url => url.split(/[?#]/)[0].replace(/\/?$/, "/");

export function commentWindow({ chrome, managed, pinFeedDocument, assertTabLease }, target) {
  let surface, windowId, tabId, lease, lost, removed = false;
  const listeners = [];
  // Chrome can dispatch focus before windows.create resolves.
  const focused = new Set();
  const watch = (event, fn) => {
    if (!event) return;
    event.addListener(fn);
    listeners.push(() => event.removeListener(fn));
  };
  function lose(reason) { lost ||= reason; }
  function checkWindow(win) {
    if (win?.id !== windowId || win.type !== "normal" || win.focused !== false || focused.has(windowId)) {
      lose("window_focused");
    } else if (win.state !== "minimized") lose("window_restored");
  }
  function checkUrl(url) {
    if (url && !(url === "about:blank" && !lease) && !challenge.test(url) && path(url) !== target) {
      lose("navigation_changed");
    }
  }
  async function open(stopped) {
    watch(chrome.windows.onFocusChanged, id => {
      if (id === windowId) lose("window_focused");
      else if (windowId === undefined && id >= 0) focused.add(id);
    });
    watch(chrome.windows.onBoundsChanged, win => { if (win.id === windowId) checkWindow(win); });
    watch(chrome.tabs.onDetached, id => { if (id === tabId) lose("tab_moved"); });
    watch(chrome.tabs.onReplaced, (_, id) => { if (id === tabId) lose("tab_changed"); });
    watch(chrome.tabs.onRemoved, id => { if (id === tabId) removed = true; });
    watch(chrome.tabs.onCreated, tab => {
      if (tab.windowId === windowId && tab.id !== tabId) lose("tab_changed");
    });
    watch(chrome.tabs.onUpdated, (id, change) => {
      if (id !== tabId) return;
      if (change.pinned || change.groupId >= 0) lose("tab_changed");
      if (lease && change.status === "loading") lose("document_changed");
      checkUrl(change.url);
    });
    surface = await managed.openObservation(target, stopped);
    const win = surface?.window;
    windowId = win?.id;
    tabId = win?.tabs?.[0]?.id;
    if (!Number.isInteger(windowId) || windowId < 0 || !Number.isInteger(tabId) || tabId < 0 ||
        win.tabs.length !== 1 || win.tabs[0].windowId !== windowId) {
      lose("tab_changed");
      return;
    }
    checkWindow(win);
    checkUrl(win.tabs[0].url);
    checkUrl(win.tabs[0].pendingUrl);
  }

  async function inspect() {
    if (lost || removed) return null;
    const win = await chrome.windows.get(windowId, { populate: true });
    checkWindow(win);
    const tab = win.tabs?.[0];
    if (win.tabs?.length !== 1 || tab?.id !== tabId || tab.windowId !== windowId ||
        tab.pinned || tab.groupId >= 0 || tab.discarded) lose("tab_changed");
    // Chrome omits URLs after leaving permitted origins. Never infer
    // ownership from missing metadata, even before the first document pin.
    if (!tab?.url && !tab?.pendingUrl) lose("navigation_changed");
    checkUrl(tab?.url);
    checkUrl(tab?.pendingUrl);
    if (lease && (tab?.pendingUrl || tab?.url !== lease.boundUrl)) lose("document_changed");
    return lost || removed ? null : tab;
  }
  async function verify(stage) {
    if (!lease) return inspect();
    if (!await inspect()) return null;
    try {
      await assertTabLease(lease, stage);
    } catch {
      lose("document_changed");
    }
    return inspect();
  }
  async function bind(tab) {
    if (!lease) {
      try {
        lease = await pinFeedDocument(tab, "linkedin", true);
        if (!lease?.feedDocumentId || lease.tabId !== tabId || lease.windowId !== windowId ||
            lease.boundUrl !== tab.url) lose("document_changed");
      } catch { lose("document_changed"); }
    }
    return await verify("before_capture") ? lease : null;
  }
  async function cleanup() {
    try {
      if (!surface) return "none";
      const tab = await verify("after_capture");
      if (removed) return "gone";
      if (!tab || lost || (!tab.pendingUrl && (!tab.url || tab.url === "about:blank"))) return "preserved";
      await chrome.tabs.remove(tabId);
      return "closed";
    } catch {
      return removed ? "gone" : lost ? "preserved" : "failed";
    } finally {
      surface?.release();
      for (const off of listeners) off();
    }
  }
  return {
    open, inspect, bind, verify, cleanup,
    get reason() { return removed ? "tab_closed" : lost; },
    isChallenge: tab => challenge.test(tab.url) || challenge.test(tab.pendingUrl),
    ready: tab => tab.status === "complete" && !tab.pendingUrl && !!tab.url && path(tab.url) === target,
  };
}
