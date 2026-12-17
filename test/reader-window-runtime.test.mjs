import test from "node:test";
import { createReaderReuseTrace } from "../diagnostics/reader-reuse.js";
import assert from "node:assert/strict";
import {
  READER_WINDOW_STORAGE_KEY,
  createReaderWindowRuntime,
} from "../reader-window-runtime.js";
for (const failure of ["switch", "rejection", "superseded"]) {
  test("pending broker handoff respects " + failure, async () => {
    const chrome = fakeChrome();
    const reader = createReaderWindowRuntime(chrome);
    const url = "https://x.com/aku/status/101";
    const post = await reader.open(url);
    const other = await reader.open("https://x.com/aku/status/102");
    let current = true;
    await assert.rejects(reader.open(url, { readerIntent: {
      url: "http://local/marker", prepare: async () => {}, current: () => current,
      foreground: async () => {
        if (failure === "switch") await chrome.tabs.update(other.tabId, { active: true });
        if (failure === "superseded") current = false;
        return { foreground: failure !== "rejection", selectionPending: true };
      },
      selected: async () => assert.fail("invalid selection"),
    } }), /changed|not confirmed/);
    assert.deepEqual(chrome.removedTabs, [other.tabId + 1]);
    assert.equal(chrome.updatedTabs.some(([id, c]) => id === post.tabId && c.active), false);
  });
}
test("native reader creates a dedicated window and reuses it for later posts", async () => {
  const chrome = fakeChrome();
  const runtime = createReaderWindowRuntime(chrome);

  const first = await runtime.open("https://x.com/aku/status/101", {
    excludedWindowIds: [1],
  });
  const second = await runtime.open("https://x.com/aku/status/102", {
    excludedWindowIds: [1],
  });

  assert.equal(first.readerMode, "window");
  assert.equal(second.readerMode, "tab");
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.windowId, 2);
  assert.equal(second.windowId, 2);
  assert.equal(chrome.createdWindows.length, 1);
  assert.deepEqual(chrome.createdTabs.at(-1), {
    windowId: 2,
    url: "https://x.com/aku/status/102",
    active: true,
  });
  assert.deepEqual(chrome.storageState[READER_WINDOW_STORAGE_KEY], { windowId: 2 });
});

test("native reader activates an existing exact post instead of duplicating it", async () => {
  const chrome = fakeChrome();
  const runtime = createReaderWindowRuntime(chrome);
  const first = await runtime.open("https://x.com/aku/status/101");
  const get = chrome.windows.get;
  let reads = 0;
  chrome.windows.get = (...args) => { reads++; return get(...args); };
  const second = await runtime.open("https://x.com/aku/status/101");
  assert.equal(reads, 1);

  assert.equal(second.readerMode, "reuse");
  assert.equal(second.tabId, first.tabId);
  assert.equal(chrome.createdTabs.length, 0);
  assert.deepEqual(chrome.updatedTabs.at(-1), [first.tabId, { active: true }]);
});

test("native reader discards a binding that collides with a managed capture window", async () => {
  const chrome = fakeChrome();
  chrome.storageState[READER_WINDOW_STORAGE_KEY] = { windowId: 1 };
  const opened = await createReaderWindowRuntime(chrome).open(
    "https://www.linkedin.com/feed/update/urn:li:activity:123",
    { excludedWindowIds: [1] },
  );

  assert.equal(opened.created, true);
  assert.equal(opened.windowId, 2);
  assert.deepEqual(chrome.removedStorageKeys, [READER_WINDOW_STORAGE_KEY]);
});

test("reuse waits for Windows foreground with the marker active and releases after cleanup", async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  const url = "https://www.linkedin.com/feed/update/urn:li:activity:123/";
  const post = await reader.open(url);
  const listeners = new Set();
  chrome.tabs.onActivated = {
    addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
  };
  await chrome.windows.update(post.windowId, { focused: false });
  const remove = chrome.tabs.remove;
  chrome.tabs.remove = async id => {
    const before = await chrome.windows.get(post.windowId);
    assert.equal(before.tabs.find(t => t.id === id).active, false);
    assert.equal(before.tabs.find(t => t.id === post.tabId).active, true);
    await remove(id);
  };
  const update = chrome.tabs.update;
  chrome.tabs.update = async (id, changes) => {
    const before = await chrome.windows.get(post.windowId);
    assert.equal(before.focused, true);
    assert.equal(before.tabs.find(t => t.active).url, "http://local/marker");
    assert.equal(id, post.tabId);
    assert.deepEqual(changes, { active: true });
    const selected = await update(id, changes);
    for (const fn of listeners) {
      fn({ windowId: post.windowId + 1, tabId: id });
      fn({ windowId: post.windowId, tabId: id });
    }
    return selected;
  };
  const updateWindow = chrome.windows.update;
  chrome.windows.update = async (id, changes) => {
    const current = await chrome.windows.get(id);
    assert.equal(current.tabs.find(t => t.active).url, "http://local/marker");
    return updateWindow(id, changes);
  };
  const reuseTrace = createReaderReuseTrace();
  const result = await reader.open(url, { readerIntent: {
    url: "http://local/marker", prepare: async () => {}, reuseTrace,
    foreground: async () => {
      assert.equal((await chrome.windows.get(post.windowId)).tabs.find(t => t.active).url, "http://local/marker");
      return { foreground: true, selectionPending: true };
    },
    selected: async () => {
      assert.equal((await chrome.windows.get(post.windowId)).tabs.length, 1);
      return { foreground: true, observeReuse: true };
    },
  } });
  const { startedAtMs, samples } = reuseTrace.finish();
  assert.equal(result.tabId, post.tabId);
  assert.equal(listeners.size, 0);
  assert.ok(Number.isSafeInteger(startedAtMs));
  assert.deepEqual(samples.map(s => s.phase), [
    "marker_create_started", "marker_created", "window_normal_returned", "window_focus_returned",
    "foreground_request_started", "foreground_request_returned",
    "post_select_started", "post_activated_event", "post_select_returned",
    "marker_remove_started", "marker_removed",
  ]);
  assert.ok(samples.every((s, i) => s.offsetMs >= (samples[i - 1]?.offsetMs ?? 0)));
});

for (const phase of ["cleanup", "focus"]) {
  test(`reuse stops if the selected post changes during ${phase}`, async () => {
    const chrome = fakeChrome();
    const reader = createReaderWindowRuntime(chrome);
    const url = "https://x.com/aku/status/101";
    const post = await reader.open(url);
    const other = await reader.open("https://x.com/aku/status/102");
    chrome.updatedWindows.length = 0;
    const remove = chrome.tabs.remove;
    const update = chrome.windows.update;
    chrome.tabs.remove = async id => {
      await remove(id);
      if (phase === "cleanup") await chrome.tabs.update(other.tabId, { active: true });
    };
    chrome.windows.update = async (id, changes) => {
      const result = await update(id, changes);
      if (phase === "focus" && changes.focused) {
        await chrome.tabs.update(post.tabId, { pendingUrl: "https://x.com/home" });
      }
      return result;
    };
    await assert.rejects(reader.open(url, { readerIntent: {
      url: "http://local/marker", prepare: async () => {},
      foreground: async () => {
        assert.equal(phase, "cleanup");
        return { foreground: true, selectionPending: true };
      },
      selected: async () => assert.fail("stale selection acknowledged"),
    } }), /changed/);
    assert.deepEqual(chrome.removedTabs, [other.tabId + 1]);
    assert.equal(chrome.updatedWindows.length, 2);
  });
}

function fakeChrome() {
  const storageState = {};
  const windows = new Map([[1, { id: 1, type: "normal", focused: true, tabs: [] }]]);
  const tabs = new Map();
  let nextWindowId = 2;
  let nextTabId = 20;
  const chrome = {
    storageState,
    removedStorageKeys: [],
    createdWindows: [],
    createdTabs: [],
    updatedTabs: [],
    updatedWindows: [],
    removedTabs: [],
    storage: {
      local: {
        async get(key) {
          return { [key]: storageState[key] };
        },
        async set(value) {
          Object.assign(storageState, value);
        },
        async remove(key) {
          chrome.removedStorageKeys.push(key);
          delete storageState[key];
        },
      },
    },
    windows: {
      async get(id) {
        const window = windows.get(id);
        if (!window) throw new Error("window not found");
        return { ...window, tabs: window.tabs.map((tab) => ({ ...tab })) };
      },
      async create(options) {
        chrome.createdWindows.push(options);
        const id = nextWindowId++;
        const tab = { id: nextTabId++, windowId: id, url: options.url, active: true };
        const window = { id, type: options.type, focused: options.focused, tabs: [tab] };
        windows.set(id, window);
        tabs.set(tab.id, tab);
        return { ...window, tabs: [{ ...tab }] };
      },
      async update(id, changes) {
        chrome.updatedWindows.push([id, changes]);
        const window = windows.get(id);
        if (!window) throw new Error("window not found");
        Object.assign(window, changes);
        return { ...window };
      },
    },
    tabs: {
      async remove(id) {
        chrome.removedTabs.push(id);
        const tab = tabs.get(id);
        if (tab) windows.get(tab.windowId).tabs = windows.get(tab.windowId).tabs.filter((t) => t.id !== id);
        tabs.delete(id);
      },
      async create(options) {
        chrome.createdTabs.push(options);
        if (options.active) for (const tab of windows.get(options.windowId).tabs) tab.active = false;
        const tab = { id: nextTabId++, ...options };
        tabs.set(tab.id, tab);
        windows.get(options.windowId).tabs.push(tab);
        return { ...tab };
      },
      async update(id, changes) {
        chrome.updatedTabs.push([id, changes]);
        const tab = tabs.get(id);
        if (!tab) throw new Error("tab not found");
        if (changes.active) for (const other of windows.get(tab.windowId).tabs) other.active = false;
        Object.assign(tab, changes);
        return { ...tab };
      },
    },
  };
  return chrome;
}

for (const change of ["navigated", "pending", "moved", "switched"]) {
  test(`reuse aborts if the target or marker changed during preparation: ${change}`, async () => {
    const chrome = fakeChrome();
    const reader = createReaderWindowRuntime(chrome);
    const url = "https://x.com/aku/status/101";
    const first = await reader.open(url);
    const other = await reader.open("https://x.com/aku/status/102");
    const intent = {
      url: "http://local/marker",
      async prepare() {
        if (change === "switched") await chrome.tabs.update(other.tabId, { active: true });
        else await chrome.tabs.update(first.tabId, {
          navigated: { url: "https://x.com/home" },
          pending: { pendingUrl: "https://x.com/home" },
          moved: { windowId: 1 },
        }[change]);
      },
      foreground: async () => assert.fail("stale target reached the broker"),
    };
    await assert.rejects(reader.open(url, { readerIntent: intent }), /changed/);
    assert.deepEqual(chrome.removedTabs, [other.tabId + 1]);
    assert.equal(chrome.updatedTabs.some(([id, c]) => id === first.tabId && c.active), false);
  });
}

test("failed explicit selection removes only its marker and the next click can reuse the post", async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  const url = "https://x.com/aku/status/101";
  const first = await reader.open(url);
  const update = chrome.tabs.update;
  let confirmed = 0;
  const readerIntent = { url: "http://local/marker", prepare: async () => {}, foreground: async () => ({ foreground: true, selectionPending: true }), selected: async () => { confirmed++; return { foreground: true, observeReuse: true }; } };
  chrome.tabs.update = async () => { throw new Error("selection rejected"); };
  await assert.rejects(reader.open(url, { readerIntent }), /selection rejected/);
  assert.equal(confirmed, 0);
  assert.deepEqual(chrome.removedTabs, [first.tabId + 1]);
  chrome.tabs.update = update;
  const second = await reader.open(url, { readerIntent });
  assert.equal(second.tabId, first.tabId);
  assert.equal(confirmed, 1);
  assert.equal((await chrome.windows.get(first.windowId)).tabs.length, 1);
});

test("a stale selection reply cannot complete the handoff or block a queued reopen", async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  const url = "https://x.com/aku/status/101";
  const first = await reader.open(url);
  const update = chrome.tabs.update;
  const calls = [];
  chrome.tabs.update = async (id, changes) => {
    const selected = await update(id, changes);
    chrome.tabs.update = update;
    return { ...selected, pendingUrl: "https://x.com/home" };
  };
  const open = name => reader.open(url, { readerIntent: {
    url: "http://local/marker/" + name,
    prepare: async () => { calls.push("prepare " + name); },
    foreground: async () => { calls.push("foreground " + name); return { foreground: true }; },
  } });
  const stale = open("first");
  const next = open("next");
  await assert.rejects(stale, /changed during selection/);
  assert.equal((await next).tabId, first.tabId);
  assert.deepEqual(calls, ["prepare first", "foreground first", "prepare next", "foreground next"]);
  assert.deepEqual(chrome.removedTabs, [first.tabId + 1, first.tabId + 2]);
});

test("only an acknowledged foreground reuse enables read-only observation", async () => {
  const reader = createReaderWindowRuntime(fakeChrome());
  const url = "https://x.com/aku/status/101";
  const modes = [];
  const open = ack => reader.open(url, { readerIntent: {
    url: "http://local/marker", prepare: async () => {},
    foreground: async mode => { modes.push(mode); return ack; },
  } });
  const accepted = { foreground: true, observeReuse: true };
  assert.equal((await open(accepted)).observeReuse, undefined);
  assert.equal((await open({ foreground: true })).observeReuse, undefined);
  assert.equal((await open(accepted)).observeReuse, true);
  assert.deepEqual(modes, ["window", "reuse", "reuse"]);
});

test("split reused minimized reader restores normal before requesting focus", async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  const first = await reader.open("https://x.com/aku/status/101");
  await chrome.windows.update(first.windowId, { state: "minimized" });
  await reader.open("https://x.com/aku/status/101", { readerIntent: {
    url: "http://127.0.0.1:11122/split-reader-intent?id=split_one",
    prepare: async () => {}, foreground: async () => ({ foreground: true }),
  } });
  assert.deepEqual(chrome.updatedWindows.slice(-2), [[first.windowId, { state: "normal" }], [first.windowId, { focused: true }]]);
});

test("ordinary reader retains its existing focus-only behavior", async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  await reader.open("https://x.com/aku/status/101");
  await reader.open("https://x.com/aku/status/102");
  assert.deepEqual(chrome.updatedWindows, [[2, { focused: true }]]);
  assert.equal(chrome.removedTabs.length, 0);
});

for (const reuse of [false, true]) test(`split reader binds exact window before foreground, reuse=${reuse}`, async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  if (reuse) {
    const first = await reader.open("https://x.com/aku/status/101");
    await chrome.windows.update(first.windowId, { state: "minimized" });
  }
  const before = chrome.updatedWindows.length;
  const markerURL = "http://127.0.0.1:11122/split-reader-intent?id=split_one";
  let prepared = false;
  let foregrounded = false;
  const result = await reader.open("https://x.com/aku/status/102", { readerIntent: {
    url: markerURL,
    prepare: async () => {
      const window = await chrome.windows.get(2);
      assert.equal(window.tabs.at(-1).url, markerURL);
      if (!reuse) {
        assert.equal(window.tabs.length, 1);
        assert.equal(chrome.createdTabs.length, 0);
        assert.equal(chrome.updatedTabs.length, 0);
      }
      assert.equal(chrome.updatedWindows.length, before);
      prepared = true;
    },
    foreground: async () => {
      assert.equal(prepared, true);
      assert.equal(chrome.removedTabs.length, 0);
      const window = await chrome.windows.get(2);
      assert.equal(window.tabs.find(tab => tab.active).url, markerURL);
      assert.equal(window.tabs.some(tab => tab.url === "https://x.com/aku/status/102"), false);
      assert.deepEqual(chrome.updatedWindows.slice(-2), [[2, { state: "normal" }], [2, { focused: true }]]);
      foregrounded = true;
      return { foreground: true, selectionPending: true };
    },
    selected: async () => {
      assert.equal(foregrounded, true);
      assert.equal(chrome.removedTabs.length, 1);
      const current = await chrome.windows.get(2);
      assert.equal(current.tabs.find(t => t.active).url, "https://x.com/aku/status/102");
      assert.equal(current.tabs.some(t => t.url === markerURL), false);
      return { foreground: true, observeFirst: true };
    },
  } });
  assert.equal(foregrounded, true);
  assert.equal(result.observeFirst, true);
  assert.equal(result.windowId, 2);
  if (!reuse) assert.equal(chrome.createdWindows[0].focused, false);
});

test("failed reused reader binding cleans marker and never invokes foreground", async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  await reader.open("https://x.com/aku/status/101");
  let foregrounded = false;
  await assert.rejects(reader.open("https://x.com/aku/status/101", { readerIntent: {
    url: "http://127.0.0.1:11122/split-reader-intent?id=split_one",
    prepare: async () => { throw new Error("ownership rejected"); },
    foreground: async () => { foregrounded = true; },
  } }), /ownership rejected/);
  assert.equal(chrome.removedTabs.length, 1);
  assert.equal(chrome.updatedWindows.length, 0);
  assert.equal(foregrounded, false);
});

test("native foreground rejection is surfaced to the explicit caller", async () => {
  const chrome = fakeChrome();
  await assert.rejects(createReaderWindowRuntime(chrome).open("https://x.com/aku/status/101", { readerIntent: {
    url: "http://127.0.0.1:11122/split-reader-intent?id=split_one",
    prepare: async () => {},
    foreground: async () => { throw new Error("Windows rejected foreground"); },
  } }), /Windows rejected foreground/);
});

test("native reader carries only manual-required foreground feedback to its caller", async () => {
  const chrome = fakeChrome();
  const message = "Switch to the Native Reader window manually.";
  const result = await createReaderWindowRuntime(chrome).open("https://x.com/aku/status/101", { readerIntent: {
    url: "http://127.0.0.1:11122/split-reader-intent?id=split_manual",
    prepare: async () => {},
    foreground: async () => ({ foreground: false, manualRequired: true, message }),
  } });
  assert.equal(result.foreground, "manual_required");
  assert.equal(result.message, message);
  const reader = await chrome.windows.get(result.windowId, { populate: true });
  assert.deepEqual(reader.tabs.map(t => t.url), ["https://x.com/aku/status/101"]);

  const ordinary = await createReaderWindowRuntime(fakeChrome()).open("https://x.com/aku/status/101", { readerIntent: {
    url: "http://127.0.0.1:11122/split-reader-intent?id=split_normal",
    prepare: async () => {},
    foreground: async () => ({ foreground: true, message: "discard this" }),
  } });
  assert.equal(Object.hasOwn(ordinary, "foreground"), false);
  assert.equal(Object.hasOwn(ordinary, "message"), false);
});

test("cold reader binding failure never navigates or focuses an unbound window", async () => {
  const chrome = fakeChrome();
  let foregrounded = false;
  await assert.rejects(createReaderWindowRuntime(chrome).open("https://x.com/aku/status/101", { readerIntent: {
    url: "http://127.0.0.1:11122/split-reader-intent?id=split_one",
    prepare: async () => { throw new Error("marker not ready"); },
    foreground: async () => { foregrounded = true; },
  } }), /marker not ready/);
  assert.equal(chrome.createdWindows[0].focused, false);
  assert.equal(chrome.createdTabs.length, 0);
  assert.equal(chrome.updatedTabs.length, 0);
  assert.equal(chrome.updatedWindows.length, 0);
  assert.equal(foregrounded, false);
});

test("split reader observes only the post tab operation on each click", async () => {
  const reader = createReaderWindowRuntime(fakeChrome());
  const phases = [];
  const readerIntent = {
    url: "http://local/marker",
    prepare: async () => {},
    foreground: async () => ({ foreground: true }),
    observeTab: (phase, operation) => {
      phases.push(phase);
      return operation();
    },
  };
  for (const post of ["101", "102", "101"]) {
    await reader.open("https://x.com/aku/status/" + post, { readerIntent });
  }
  assert.deepEqual(phases, ["create_post_tab", "create_post_tab", "reuse_post_tab"]);
});

for (const mode of ["window", "tab"]) test("first " + mode + " never opens a post after the user switches tabs", async () => {
  const chrome = fakeChrome();
  const reader = createReaderWindowRuntime(chrome);
  if (mode === "tab") await reader.open("https://x.com/aku/status/10");
  const url = "https://x.com/aku/status/42";
  await assert.rejects(reader.open(url, { readerIntent: {
    url: "http://local/marker", prepare: async () => {},
    foreground: async () => {
      await chrome.tabs.create({ windowId: 2, url: "https://x.com/home", active: true });
      return { foreground: true, selectionPending: true };
    },
    selected: async () => assert.fail("unexpected selection"),
  } }), /changed/);
  const win = await chrome.windows.get(2);
  assert.equal(win.tabs.find(t => t.active).url, "https://x.com/home");
  assert.equal(win.tabs.some(t => t.url === url), false);
});
