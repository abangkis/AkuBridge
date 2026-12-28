import test from "node:test";
import assert from "node:assert/strict";
import { createLinkedInCommentLookup } from "../linkedin-comment-lookup.js";
import { createManagedCaptureWindowRuntime } from "../capture-window-runtime.js";
import { createTabLease, validateTabLease } from "../bridge-runtime-policy.js";

const url = "https://www.linkedin.com/feed/update/urn:li:activity:123456/";
const actorUrl = "https://www.linkedin.com/in/alice";
const action = { id: "one", url, actorUrl, source: "linkedin" };
function fixture(budget) {
  const listeners = new Set();
  function event() {
    const callbacks = new Set();
    return {
      addListener(fn) { callbacks.add(fn); listeners.add(fn); },
      removeListener(fn) { callbacks.delete(fn); listeners.delete(fn); },
      emit(...args) { for (const fn of callbacks) fn(...args); },
    };
  }
  const tab = { id: 2, windowId: 7, url, status: "complete", active: true };
  const win = { id: 7, type: "normal", state: "minimized", focused: false, tabs: [tab] };
  const f = { time: 0, visits: [], removed: [], messages: [], ready: true, state: "active",
    tab, win, listeners, documentId: "doc1",
    reply: { status: "found", postUrl: url, directContext: [{ actorUrl, matchBasis: "actor_profile" }] } };
  const chrome = f.chrome = {
    permissions: { onRemoved: { addListener(fn) { f.revoke = fn; } } },
    storage: { local: { get: async () => ({}) } },
    windows: {
      onFocusChanged: event(), onBoundsChanged: event(),
      async create(options) {
        f.visits.push(options);
        await f.creating?.();
        return win;
      },
      async get(id, options) {
        assert.equal(id, 7);
        assert.equal(options.populate, true);
        return win;
      },
    },
    tabs: {
      onActivated: event(), onDetached: event(), onReplaced: event(), onUpdated: event(),
      onCreated: event(), onRemoved: event(),
      async remove(id) {
        if (f.failCleanup) throw Error("sensitive details");
        f.removed.push(id);
        chrome.tabs.onRemoved.emit(id);
      },
      async sendMessage(id, msg, frame) {
        f.messages.push({ id, msg, frame, excluded: await f.managed.windowIds() });
        await f.reading?.();
        return f.reply;
      },
    },
  };
  f.host = { tabId: 1, key: "owner", commentActive: () => f.state };
  f.managed = createManagedCaptureWindowRuntime(chrome);
  f.lookup = createLinkedInCommentLookup({ chrome, managed: f.managed, budget,
    pinFeedDocument: async (tab, source, opened) => ({
      ...createTabLease(tab, source, opened, true), feedDocumentId: f.documentId,
    }),
    async assertTabLease(lease) {
      if (!validateTabLease(lease, tab, f.documentId).valid) throw Error("changed");
    },
    access: () => [{ source: "linkedin", ready: f.ready, permissionGranted: f.ready, scriptRegistered: true }],
    now: () => f.time, delay: async ms => { f.time += ms; f.tick?.(); },
  });
  return f;
}

test("selected background tab is not adoption, host is untouched, messages target the leased document", async () => {
  const f = fixture();
  f.reading = () => f.chrome.tabs.onActivated.emit({ tabId: 2, windowId: 7 });
  const a = f.lookup(action, f.host);
  assert.equal(f.lookup(action, f.host), a);
  assert.equal((await f.lookup({ ...action, id: "two" }, f.host)).status, "busy");
  const result = await a;
  assert.equal(result.status, "found");
  assert.deepEqual(result.diagnostics, { phase: "read", reason: "matched", elapsedMs: 0, cleanup: "closed" });
  assert.deepEqual(f.visits, [{ focused: false, type: "normal", state: "minimized", url }]);
  assert.deepEqual(f.messages, [{ id: 2, frame: { documentId: "doc1" }, excluded: [7],
    msg: { type: "AKU_BROWSER_LINKEDIN_COMMENT_LOOKUP", target: url, actorUrl } }]);
  assert.deepEqual(f.removed, [2]);
  assert.deepEqual(await f.managed.windowIds(), []);
  assert.equal(f.managed.isObservationWindow(7), false);
  assert.equal(f.listeners.size, 0);
  assert.equal((await f.lookup(action, f.host)).cached, true);
  f.ready = false;
  assert.equal((await f.lookup(action, f.host)).status, "local");
  f.revoke();
  f.ready = true;
  assert.equal((await f.lookup(action, f.host)).cached, undefined);
  f.time += 100000;
  await f.lookup(action, f.host);
  assert.equal(f.visits.length, 3);
});

test("no visits on untrusted input, denied permissions, lost host or competing work", async () => {
  const f = fixture();
  for (const override of [{ url: url + "?next=x" }, { source: "x" }, { actorUrl: "Alice" }]) {
    assert.equal((await f.lookup({ ...action, ...override }, f.host)).status, "local");
  }
  for (const state of ["other_work", "host_changed", "reader_left", "owner_changed", "host_unreachable"]) {
    f.state = state;
    assert.equal((await f.lookup(action, f.host)).diagnostics.reason, state);
  }
  f.ready = false;
  assert.equal((await f.lookup(action, f.host)).status, "local");
  assert.equal(f.visits.length, 0);
});

for (const [reason, change] of [
  ["early focus", f => { f.creating = () => f.chrome.windows.onFocusChanged.emit(7); }],
  ["window_focused", f => { f.reading = () => { f.chrome.windows.onFocusChanged.emit(7); f.chrome.windows.onFocusChanged.emit(4); }; }],
  ["window_restored", f => { f.win.state = "normal"; }],
  ["tab_moved", f => { f.reading = () => f.chrome.tabs.onDetached.emit(2); }],
  ["tab_changed", f => { f.win.tabs.push({ id: 3 }); }],
  ["navigation_changed", f => { f.tab.url = undefined; }],
  ["navigation_changed", f => { f.reading = () => { f.tab.pendingUrl = url.replace("123456", "234567"); }; }],
  ["document_changed", f => { f.reading = () => { f.documentId = "doc2"; }; }],
  ["tab_closed", f => { f.reading = () => f.chrome.tabs.onRemoved.emit(2); }],
]) {
  test("preserves reader control and rejects results on " + reason, async () => {
    const f = fixture();
    change(f);
    const res = await f.lookup(action, f.host);
    assert.equal(res.status, "cancelled");
    assert.equal(res.diagnostics.reason, reason === "early focus" ? "window_focused" : reason);
    assert.equal(res.diagnostics.cleanup, reason === "tab_closed" ? "gone" : "preserved");
    assert.equal(res.directContext, undefined);
    if (reason === "early focus" || !f.tab.url) assert.equal(f.messages.length, 0);
    assert.deepEqual(f.removed, []);
    assert.equal(f.listeners.size, 0);
  });
}

test("challenge, timeout, changed owner, panel closure and unverified comments leave no owned tab", async () => {
  for (const [status, reason, setup] of [
    ["timeout", "timeout", f => { f.tab.status = "loading"; }],
    ["not_found", "not_found", f => { f.reply = { status: "not_found" }; }],
    ["verification", "verification", f => { f.tab.url = "https://www.linkedin.com/checkpoint/"; }],
    ["cancelled", "reader_left", f => { f.reading = () => { f.state = "reader_left"; }; }],
    ["busy", "other_work", f => { f.reading = () => { f.state = "other_work"; }; }],
    ["local", "access_denied", f => { f.reading = f.revoke; }],
    ["cancelled", "host_changed", f => { f.creating = () => { f.state = "host_changed"; }; }],
    ["timeout", "timeout", f => { f.reply.postUrl = url + "wrong"; }],
    ["timeout", "timeout", f => { f.reply.directContext[0].actorUrl += "-other"; }],
  ]) {
    const f = fixture();
    setup(f);
    const result = await f.lookup(action, f.host);
    assert.equal(result.status, status);
    assert.equal(result.diagnostics.reason, reason);
    assert.equal(result.diagnostics.cleanup, "closed");
    assert.equal(result.directContext, undefined);
    assert.deepEqual(f.removed, [2]);
    assert.equal(f.listeners.size, 0);
  }
});

test("cleanup failure is visible and contains no browser text", async () => {
  const f = fixture();
  f.failCleanup = true;
  const r = await f.lookup(action, f.host);
  assert.equal(r.diagnostics.cleanup, "failed");
  assert.doesNotMatch(JSON.stringify(r.diagnostics), /sensitive|linkedin|alice|123456/i);
  assert.equal(f.listeners.size, 0);
});

test("late window creation after timeout releases exactly its original tab without reading", async () => {
  const f = fixture(10);
  f.creating = () => new Promise(resolve => setTimeout(resolve, 35));
  const r = await f.lookup(action, f.host);
  assert.equal(r.status, "timeout");
  assert.equal(r.diagnostics.cleanup, "closed");
  assert.deepEqual(f.removed, [2]);
  assert.equal(f.messages.length, 0);
  assert.equal(f.listeners.size, 0);
});
