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
  const windowId = window?.id ?? null;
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
    if (active?.id !== post.id || !matchesPost(active)) {
      throw new Error("Native reader tab changed during focus handoff.");
    }
  };
  let foregroundResult;
  const requestForeground = async () => {
    reuseTrace?.mark("foreground_request_started");
    foregroundResult = await options.readerIntent.foreground(readerMode);
    reuseTrace?.mark("foreground_request_returned");
  };
  const prepareExistingReader = async (post) => {
    const marker = await chromeApi.tabs.create({ windowId, url: options.readerIntent.url, active: true });
    reuseTrace?.mark("marker_created");
    try {
      await options.readerIntent.prepare();
      if (!post) return null;
      // Keep the marker active until the Windows broker confirms foreground.
      // Revalidate both tabs after each handoff before changing the selection.
      const check = async () => {
        const current = await chromeApi.windows.get(windowId, { populate: true });
        const target = current.tabs?.find(t => t.id === post.id);
        const active = current.tabs?.find(t => t.active);
        if (options.readerIntent.current?.() === false || active?.id !== marker.id ||
            (active.pendingUrl || active.url) !== options.readerIntent.url || !matchesPost(target)) {
          throw new Error("Native reader tab changed during preparation.");
        }
        return target;
      };
      await check();
      await focusReader();
      await check();
      await requestForeground();
      if (foregroundResult?.foreground !== true) {
        throw new Error("Native reader foreground was not confirmed.");
      }
      return await selectPost(await check());
    } finally {
      if (Number.isInteger(marker?.id)) {
        reuseTrace?.mark("marker_remove_started");
        await chromeApi.tabs.remove(marker.id);
        reuseTrace?.mark("marker_removed");
      }
    }
  };
  if (windowId !== null) {
    tab = (window.tabs ?? []).find((candidate) => candidate.url === normalizedUrl) ?? null;
    readerMode = tab ? "reuse" : "tab";
    if (tab) reuseTrace?.bind(chromeApi, windowId, tab.id);
    if (options.readerIntent) tab = await prepareExistingReader(tab);
    if (!tab) {
      tab = await observeTab("create_post_tab", () => chromeApi.tabs.create({
        windowId,
        url: normalizedUrl,
        active: true,
      }));
      await focusReader();
    } else if (options.readerIntent) {
      await verifyActivePost(tab);
      if (foregroundResult.selectionPending) {
        foregroundResult = await options.readerIntent.selected();
        if (!foregroundResult?.foreground || !foregroundResult.observeReuse) {
          throw new Error("Native reader selection was not acknowledged.");
        }
      }
    } else {
      tab = await selectPost(tab);
      await focusReader();
    }
  } else {
    window = await chromeApi.windows.create({
      // A cold window starts on the marker itself. Creating a remote post
      // first and immediately adding another active tab can race Chromium's
      // initial tab selection/title initialization and can hide the marker.
      url: options.readerIntent ? options.readerIntent.url : normalizedUrl,
      focused: !options.readerIntent,
      type: "normal",
      width: 960,
      height: 900,
    });
    tab = window.tabs?.[0] ?? null;
    created = true;
    if (!Number.isInteger(window?.id) || !Number.isInteger(tab?.id)) {
      throw new Error("Chrome did not return a complete native-reader window binding.");
    }
    await chromeApi.storage.local.set({
      [READER_WINDOW_STORAGE_KEY]: { windowId: window.id },
    });
    if (options.readerIntent) {
      await options.readerIntent.prepare();
      // Reuse the bound marker tab: never close the only tab in a new window.
      tab = await observeTab("navigate_marker_tab", () => chromeApi.tabs.update(tab.id, { url: normalizedUrl, active: true }));
      await chromeApi.windows.update(window.id, { state: "normal" });
      await chromeApi.windows.update(window.id, { focused: true });
    }
  }
  if (options.readerIntent && readerMode !== "reuse") await requestForeground();
  return {
    windowId: window?.id ?? windowId,
    tabId: tab?.id ?? null,
    url: tab?.url ?? normalizedUrl,
    created,
    readerMode,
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
