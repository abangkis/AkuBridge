export const READER_WINDOW_STORAGE_KEY = "akuBridgeReaderWindowV1";

export function createReaderWindowRuntime(chromeApi) {
  let operationTail = Promise.resolve();
  const serialize = (operation) => {
    const result = operationTail.then(operation, operation);
    operationTail = result.catch(() => undefined);
    return result;
  };
  return Object.freeze({
    currentWindowId: (...args) => serialize(async () => (await currentReaderWindow(chromeApi, ...args))?.id ?? null),
    open: (...args) => serialize(() => openReaderTab(chromeApi, ...args)),
  });
}

async function currentReaderWindow(chromeApi, options = {}) {
  const excludedWindowIds = new Set(
    Array.isArray(options.excludedWindowIds)
      ? options.excludedWindowIds.filter(Number.isInteger)
      : [],
  );
  const stored = await chromeApi.storage.local.get(READER_WINDOW_STORAGE_KEY);
  const windowId = Number.isInteger(stored?.[READER_WINDOW_STORAGE_KEY]?.windowId)
    ? stored[READER_WINDOW_STORAGE_KEY].windowId
    : null;
  if (windowId === null) return null;
  if (excludedWindowIds.has(windowId)) {
    await chromeApi.storage.local.remove(READER_WINDOW_STORAGE_KEY);
    return null;
  }
  try {
    const window = await chromeApi.windows.get(windowId, { populate: true });
    if (window?.type !== "normal") {
      await chromeApi.storage.local.remove(READER_WINDOW_STORAGE_KEY);
      return null;
    }
    return window;
  } catch {
    await chromeApi.storage.local.remove(READER_WINDOW_STORAGE_KEY);
    return null;
  }
}

async function openReaderTab(chromeApi, url, options = {}) {
  const normalizedUrl = new URL(url).href;
  let window = await currentReaderWindow(chromeApi, options);
  let windowId = window?.id ?? null;
  let tab = null;
  let created = false;
  let readerMode = "window";
  const observeTab = options.readerIntent?.observeTab ?? ((_phase, operation) => operation());
  const reuseTrace = options.readerIntent?.reuseTrace;
  // Only the explicit split Open native post handler supplies this handshake.
  // Register its exact HWND before asking Chrome to foreground it, so native
  // background containment can never race that foreground request.
  const focusReader = async () => {
    if (options.readerIntent) {
      await chromeApi.windows.update(windowId, { state: "normal" });
      reuseTrace?.mark("window_normal_returned");
    }
    await chromeApi.windows.update(windowId, { focused: true });
    reuseTrace?.mark("window_focus_returned");
  };
  const matchesPost = candidate => candidate?.windowId === windowId && candidate.url === normalizedUrl &&
    (!candidate.pendingUrl || candidate.pendingUrl === normalizedUrl);
  const selectPost = async (target) => {
    reuseTrace?.mark("post_select_started");
    const selected = await observeTab("reuse_post_tab", () => chromeApi.tabs.update(target.id, { active: true }));
    reuseTrace?.mark("post_select_returned");
    if (options.readerIntent && (selected?.id !== target.id || !matchesPost(selected) || !selected.active)) {
      throw new Error("Native reader tab changed during selection.");
    }
    return selected;
  };
  const verifyActivePost = async (post) => {
    const current = await chromeApi.windows.get(windowId, { populate: true });
    const active = current.tabs?.find(t => t.active);
    if (options.readerIntent.current?.() === false || active?.id !== post.id ||
        (readerMode === "reuse" && !matchesPost(active))) {
      throw new Error("Native reader tab changed during focus handoff.");
    }
  };
  let foregroundResult;
  const requestForeground = async () => {
    reuseTrace?.mark("foreground_request_started");
    foregroundResult = await options.readerIntent.foreground(readerMode);
    reuseTrace?.mark("foreground_request_returned");
  };
  const openBoundPost = async (marker, post) => {
    let opened;
    try {
      await options.readerIntent.prepare();
      // Keep the marker active until the Windows broker confirms foreground.
      // Revalidate both tabs after each handoff before changing the selection.
      const check = async () => {
        const current = await chromeApi.windows.get(windowId, { populate: true });
        const target = post && current.tabs?.find(t => t.id === post.id);
        const active = current.tabs?.find(t => t.active);
        if (options.readerIntent.current?.() === false || active?.id !== marker.id ||
            (active.pendingUrl || active.url) !== options.readerIntent.url || (post && !matchesPost(target))) {
          throw new Error("Native reader tab changed during preparation.");
        }
        return target;
      };
      await check();
      await focusReader();
      await check();
      await requestForeground();
      // Direct reader callers may need to foreground the window manually.
      // They still need a real post tab when they switch to it.
      const manual = !post && foregroundResult?.manualRequired && foregroundResult.foreground === false;
      if (!manual && foregroundResult?.foreground !== true) {
        throw new Error("Native reader foreground was not confirmed.");
      }
      const target = await check();
      if (target) return await selectPost(target);
      // Never navigate the background marker to the remote URL. A fresh
      // foreground tab gets a real activation transition even on the first click.
      opened = await observeTab("create_post_tab", () => chromeApi.tabs.create({
        windowId, url: normalizedUrl, active: true,
      }));
      if (!Number.isInteger(opened?.id) || opened.windowId !== windowId || !opened.active) {
        throw new Error("Native post tab changed during creation.");
      }
      return opened;
    } finally {
      // Never close the only tab if preparation or navigation failed.
      const remaining = await chromeApi.windows.get(windowId, { populate: true }).catch(() => null);
      const ownedMarker = remaining?.tabs?.find(t => t.id === marker.id && t.windowId === windowId &&
        (t.pendingUrl || t.url) === options.readerIntent.url);
      if (ownedMarker && remaining.tabs.length > 1) {
        reuseTrace?.mark("marker_remove_started");
        await chromeApi.tabs.remove(marker.id);
        reuseTrace?.mark("marker_removed");
      }
    }
  };
  let marker;
  if (windowId === null) {
    window = await chromeApi.windows.create({
      url: options.readerIntent ? options.readerIntent.url : normalizedUrl,
      focused: !options.readerIntent, type: "normal", width: 960, height: 900,
    });
    tab = window?.tabs?.[0];
    created = true;
    windowId = window?.id;
    if (!Number.isInteger(windowId) || !Number.isInteger(tab?.id)) {
      throw new Error("Chrome did not return a complete native-reader window binding.");
    }
    await chromeApi.storage.local.set({ [READER_WINDOW_STORAGE_KEY]: { windowId } });
    if (options.readerIntent) marker = tab;
  } else {
    tab = window.tabs?.find(candidate => candidate.url === normalizedUrl) ?? null;
    readerMode = tab ? "reuse" : "tab";
    if (options.readerIntent) {
      if (tab) reuseTrace?.bind(chromeApi, windowId, tab.id);
      marker = await chromeApi.tabs.create({ windowId, url: options.readerIntent.url, active: true });
      reuseTrace?.mark("marker_created");
    } else {
      tab = tab ? await selectPost(tab) : await chromeApi.tabs.create({ windowId, url: normalizedUrl, active: true });
      await focusReader();
    }
  }
  if (options.readerIntent) {
    if (!Number.isInteger(marker?.id)) throw new Error("Native reader marker is unavailable.");
    tab = await openBoundPost(marker, readerMode === "reuse" ? tab : null);
    if (foregroundResult.foreground === true) await verifyActivePost(tab);
    if (foregroundResult.selectionPending) {
      foregroundResult = await options.readerIntent.selected();
      if (!foregroundResult?.foreground || !(readerMode === "reuse" ? foregroundResult.observeReuse : foregroundResult.observeFirst)) {
        throw new Error("Native reader selection was not acknowledged.");
      }
    }
  }
  return {
    windowId: window?.id ?? windowId,
    tabId: tab?.id ?? null,
    url: tab?.url ?? normalizedUrl,
    created,
    readerMode,
    ...(readerMode !== "reuse" && foregroundResult?.observeFirst === true ? { observeFirst: true } : {}),
    ...(readerMode === "reuse" && foregroundResult?.foreground === true && foregroundResult.observeReuse === true
      ? { observeReuse: true } : {}),
    ...(foregroundResult?.foreground === false && foregroundResult?.manualRequired === true
      ? {
          foreground: "manual_required",
          ...(typeof foregroundResult.message === "string" ? { message: foregroundResult.message.slice(0, 512) } : {}),
        }
      : {}),
  };
}
