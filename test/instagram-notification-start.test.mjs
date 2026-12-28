import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { instagramWindowTiming } from "../diagnostics/instagram-window-timing.js";
import { registeredScriptsForSources } from "../source-access-policy.js";
import { sourceRuntimeScripts } from "../source-catalog.js";

const home = "https://www.instagram.com/";
const file = "diagnostics/instagram-notification-start.js";
const code = readFileSync(new URL("../" + file, import.meta.url), "utf8");
const origin = 1_790_000_000_000;
const attempt = "private-attempt";
const marks = { startedAt: origin, boundAt: origin + 120,
  first: { initialState: "normal", requestAt: origin + 40, confirmedAt: origin + 60 } };
const added = (target, ...nodes) => ({ type: "childList", target, addedNodes: nodes, removedNodes: [] });
const element = (dialog = false) => ({
  isConnected: true, nodeType: 1,
  matches: selector => selector === '[role="dialog"][aria-modal="true"]' && dialog,
  contains(node) { for (; node; node = node.parentNode) if (node === this) return true; return false; },
});

function fixture({ url = home, frame = false, focused = false, ready = "loading", navigation = "navigate" } = {}) {
  let now = 10, receive, timeout, pending = [], disconnects = 0;
  const listeners = new Map();
  const dialog = element(true), heading = { ...element(), parentNode: dialog };
  const text = { parentNode: heading, nodeType: 3, isConnected: true, get data() { throw Error("Early text access"); } };
  const document = {
    hidden: false, readyState: ready, body: null, hasFocus: () => focused,
    createTreeWalker(root) {
      let i = 0;
      return { nextNode: () => root.descendants[i++] };
    },
  };
  const context = vm.createContext({
    document, location: { href: url }, NodeFilter: { SHOW_ELEMENT: 1 },
    Date: { now: () => origin + now },
    performance: { timeOrigin: origin + 5, now: () => now - 5, getEntriesByType: () => [{ type: navigation }] },
    addEventListener: (event, listener) => listeners.set(event, listener),
    removeEventListener: event => listeners.delete(event),
    setTimeout(fn, delay) { assert.equal(delay, 15_000); timeout = fn; return 1; },
    clearTimeout() { timeout = null; },
    MutationObserver: class {
      constructor(callback) { receive = callback; }
      observe(target, options) {
        assert.equal(options.subtree, true);
        if (target === document) {
          assert.deepEqual(Array.from(options.attributeFilter), ["role", "aria-modal"]);
          assert.equal(options.characterData, undefined);
        } else {
          assert.equal(target, dialog);
          assert.equal(options.characterData, true);
        }
      }
      disconnect() { disconnects++; }
      takeRecords() { const records = pending; pending = []; return records; }
    },
  });
  context.self = {};
  context.top = frame ? {} : context.self;
  vm.runInContext(code, context);
  const api = context.AkuInstagramNotificationStart;
  document.body = element();
  return {
    api, document, context, dialog, text, heading, listeners,
    active: () => !!timeout,
    stopped() { assert.equal(disconnects, 1); assert.equal(listeners.size, 0); assert.equal(timeout, null); },
    emit(at, ...records) { now = at; receive(records); },
    queue(at, record) { now = at; pending.push(record); },
    mount(at) { this.emit(at, added(document.body, dialog)); },
    expire() { timeout(); },
    take(input = marks, locate = () => ({ dialog, text })) {
      assert.equal(api.bind(attempt, input), true);
      now = Math.max(150, now);
      return JSON.parse(JSON.stringify(api.take(attempt, locate)));
    },
  };
}

test("document_start is isolated to the optional Instagram Home registration and never reinjected at idle", () => {
  const entries = registeredScriptsForSources(["instagram"]);
  const start = entries.find(s => s.js.includes(file));
  assert.deepEqual(start, {
    id: "aku-source-instagram-notification-start", matches: [home], js: [file],
    runAt: "document_start", world: "ISOLATED", persistAcrossSessions: true,
  });
  assert.equal(entries.find(s => s.id === "aku-source-instagram-feed").runAt, "document_idle");
  assert.equal(registeredScriptsForSources(["x", "facebook", "linkedin"]).some(s => s.js.includes(file)), false);
  assert.equal(sourceRuntimeScripts().includes(file), false);
  assert.doesNotMatch(code, /chrome\.|getComputedStyle|getBoundingClientRect|\.textContent|\.innerText|\.data\b|\.click\(|requestAnimationFrame/);
  for (const config of [{ frame: true }, { url: home + "direct/" }, { url: home + "?feed=1" }]) {
    assert.equal(fixture(config).api, undefined);
  }
  for (const config of [{ focused: true }, { navigation: "reload" }, { navigation: "back_forward" }, { ready: "complete" }]) {
    const f = fixture(config);
    assert.equal(f.active(), false);
    assert.deepEqual(f.take(), { version: 1, status: config.ready ? "late_start" : "context_changed" });
  }
});

test("classifies first matching text relative to request and readback, including clock ties", () => {
  for (const [at, phase] of [[29, "before"], [40, "during"], [53, "during"], [60, "during"], [72, "after"]]) {
    const f = fixture();
    f.document.hidden = at === 29;
    f.mount(at);
    f.document.hidden = !f.document.hidden;
    const result = f.take();
    assert.deepEqual(result, {
      version: 1, status: "observed", startMs: 10, dialogMs: at, promptMs: at, documentHidden: at === 29,
      first: { phase, requestMs: 40, confirmedMs: 60, fromRequestMs: at - 40, fromConfirmationMs: at - 60 },
    });
    f.stopped();
    assert.equal(f.api.bind("retry", marks), false);
    assert.equal(f.api.take(attempt, () => null).status, "consumed");
    assert.doesNotMatch(JSON.stringify(result), /private|1790000|instagram|https?:|windowId|tabId|documentId/);
  }
});

test("does not backdate a lazy prompt to a shell or miss pending mutation records", () => {
  const f = fixture();
  const outer = { ...element(), firstElementChild: f.dialog, descendants: [f.dialog] };
  f.emit(20, added(f.document.body, outer));
  f.document.hidden = true;
  f.emit(70, added(f.dialog, f.heading));
  f.queue(80, added(f.heading, f.text));
  const result = f.take();
  assert.equal(result.dialogMs, 20);
  assert.equal(result.promptMs, 150); // The pending record was processed at take(), not at 80.
  assert.equal(result.documentHidden, true);
  assert.equal(result.first.phase, "after");
  const late = fixture();
  late.emit(20, { type: "attributes", target: late.dialog });
  late.emit(82, added(late.dialog, late.heading));
  assert.equal(late.take().promptMs, 82);
});

test("nested insertions in one DOM commit do not spend the element budget revisiting the same subtree", () => {
  const f = fixture();
  let checks = 0;
  const chain = Array.from({ length: 200 }, () => ({ ...element(), matches() { checks++; return false; } }));
  const mutations = chain.map((node, index) => {
    node.firstElementChild = chain[index + 1];
    node.descendants = chain.slice(index + 1);
    return added(chain[index - 1] ?? f.document.body, node);
  });
  f.emit(16, ...mutations);
  f.mount(20);
  assert.equal(f.take().status, "observed");
  assert.equal(checks, chain.length);
});

test("a single oversized insertion stops the probe at its element budget", () => {
  const f = fixture();
  let checks = 0;
  const node = { ...element(), matches() { checks++; return false; } };
  f.emit(14, added(f.document.body, { ...element(), firstElementChild: node,
    descendants: Array.from({ length: 20_000 }, () => ({ ...node })) }));
  assert.deepEqual(f.take(), { version: 1, status: "limit" });
  assert.equal(checks, 16_383);
  f.stopped();
});

test("separates initial containment from the nominal 300 ms allowance after moving a pinned feed", () => {
  for (const [at, paint, phase] of [[75, "before", "before"], [250, "during", "before"], [423, "after", "after"]]) {
    const f = fixture();
    f.mount(at);
    f.emit(500, added(f.document.body, element()));
    const result = f.take({ ...marks, moved: { initialState: "normal", paintStart: origin + 100,
      paintEnd: origin + 400, requestAt: origin + 410, confirmedAt: origin + 420 } });
    assert.equal(result.first.phase, "after");
    assert.deepEqual(result.moved, { phase, paint, requestMs: 410, confirmedMs: 420,
      fromRequestMs: at - 410, fromConfirmationMs: at - 420 });
  }
});

test("missing, automatic and unverified minimization never yield invented transition times", () => {
  for (const [first, phase] of [
    [{ initialState: "minimized" }, "already_minimized"], [{ initialState: "normal" }, "not_requested"],
    [{ requestAt: origin + 50 }, "unverified"], [{ requestAt: origin + 50, confirmedAt: origin + 30 }, "unverified"],
    [{ requestAt: origin + 50, confirmedAt: origin + 151 }, "unverified"],
  ]) {
    const f = fixture(); f.mount(30);
    assert.deepEqual(f.take({ ...marks, first }).first, { phase });
  }
  const f = fixture(); f.mount(73);
  assert.deepEqual(f.take({ ...marks, first: { initialState: "unknown", foundMinimizedAt: origin + 4 } }).first,
    { phase: "already_minimized", seenMinimizedMs: 4 });
});

test("a new document at the same Home URL cannot inherit a previous lease", () => {
  for (const boundAt of [null, origin + 9, origin + 151]) {
    const f = fixture(); f.mount(70);
    assert.deepEqual(f.take({ ...marks, boundAt }), { version: 1, status: "document_unverified" });
  }
});

test("rejects a missing, ambiguous, removed, replaced or edited prompt without disclosing earlier evidence", () => {
  for (const [reason, change] of [
    ["not_observed", () => {}],
    ["ambiguous", f => f.emit(40, added(f.document.body, element(true)))],
    ["dialog_changed", f => { f.dialog.isConnected = false; f.emit(42, added(f.document.body, element(true))); }],
    ["dialog_changed", f => f.emit(42, { ...added(f.document.body, f.dialog), removedNodes: [f.dialog] })],
    ["dialog_changed", f => f.emit(42, { type: "attributes", target: f.dialog })],
    ["text_changed", f => f.emit(43, { type: "characterData", target: f.text })],
    ["unconfirmed", f => { f.text.parentNode = null; }],
    ["clock_unverified", f => { f.context.performance.timeOrigin = origin - 100; }],
    ["clock_unverified", f => { f.context.performance.now = () => 10_000; }],
    ["context_changed", f => { f.context.location.href += "direct/"; }],
    ["expired", f => f.expire()],
    ["expired", f => f.emit(16_000, added(f.document.body, element()))],
    ["limit", f => f.emit(70, ...Array(4096).fill(added(f.document.body)))],
    ["limit", f => { for (let i = 0; i < 256; i++) f.emit(50, added(f.document.body)); }],
  ]) {
    const f = fixture();
    if (reason !== "not_observed") f.mount(20);
    change(f);
    assert.deepEqual(f.take(), { version: 1, status: reason });
    assert.equal(f.active(), false);
    assert.equal(f.listeners.size, 0);
  }
  for (const event of ["pagehide", "popstate", "hashchange", "focus"]) {
    const f = fixture(); f.mount(20); f.listeners.get(event)();
    assert.equal(f.take().status, "context_changed");
  }
});

test("does not classify before ownership or use another document, attempt or prompt", () => {
  const f = fixture(); f.mount(20);
  f.emit(150, added(f.document.body));
  let calls = 0;
  const locate = () => { calls++; return { dialog: element(true), text: f.text }; };
  assert.equal(f.api.take(attempt, locate).status, "document_unverified");
  assert.equal(f.api.bind(attempt, marks), true);
  assert.equal(f.api.take("other", locate).status, "document_unverified");
  assert.equal(calls, 0);
  assert.equal(f.api.take(attempt, locate).status, "unconfirmed");
  assert.equal(calls, 1);
  for (const [fn, status] of [[() => null, "unconfirmed"], [() => { throw Error(); }, "unavailable"]]) {
    const fresh = fixture(); fresh.mount(20);
    assert.equal(fresh.take(marks, fn).status, status);
    fresh.stopped();
  }
});

test("window timing stays private to one newly opened Instagram lease", () => {
  const fresh = () => instagramWindowTiming({ startedAt: Date.now(), tabId: 20, windowId: 30, initialState: "normal" });
  const timer = fresh();
  const lease = { source: "instagram", windowId: 30, tabId: 20, opened: true, boundUrl: home,
    boundAt: new Date().toISOString() };
  for (const mismatch of [{ source: "x" }, { tabId: 19 }, { windowId: 32 }, { boundUrl: home + "explore" },
    { opened: false }, { boundAt: undefined }, { boundAt: new Date(0).toISOString() }]) {
    assert.equal(timer.read({ ...lease, ...mismatch }), null);
  }
  timer.request(30);
  timer.confirm(30, "normal", false);
  timer.confirm(30, "minimized", true);
  assert.equal(timer.read(lease).first.confirmedAt, undefined);
  timer.confirm(30, "minimized", false);
  assert.ok(timer.read(lease).first.confirmedAt >= timer.read(lease).first.requestAt);
  timer.move(35, "normal", 300);
  assert.equal(timer.read(lease), null);
  assert.equal(timer.read({ ...lease, windowId: 35 }), null);
  const movedLease = { ...lease, windowId: 35, feedDocumentId: "pinned" };
  const { moved } = timer.read(movedLease);
  assert.equal(moved.paintEnd - moved.paintStart, 300);
  timer.request(35); timer.request(35);
  assert.equal(timer.read(movedLease), null);
  const other = fresh(); other.request(31);
  assert.equal(other.read({ ...lease, boundAt: new Date().toISOString() }), null);
  const changed = fresh(); changed.confirm(31, "minimized", false);
  assert.equal(changed.read({ ...lease, boundAt: new Date().toISOString() }), null);
});
