import test from "node:test";
import assert from "node:assert/strict";
import { adapterDeliveryFrame } from "../capture-observation-policy.js";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const source = read("content-script.js");
const text = "This exact LinkedIn post has enough specific text for a strong signature when its native ID is temporarily missing.";
const fallback = { author: "Example", text };
const native = { ...fallback, platformId: "linkedin:share:123456", permalink: "https://www.linkedin.com/feed/update/urn:li:share:123456/" };
const next = { ...native, platformId: "linkedin:share:234567", text: "New post with another ID" };
const root = { isConnected: true };

function fixture() {
  let y = 0, now = 1000, url = "https://www.linkedin.com/feed/";
  let visible = () => [native], current = root;
  const context = vm.createContext({
    URL, performance, Date: class extends Date { static now() { return now; } }, setTimeout: () => 1, clearTimeout() {},
    CAPTURE_DEADLINE_RESERVE_MS: 100, sourceMatchesPage: () => true,
    assertNoXAccessChallenge() {}, sourceAdapters: { get: () => ({}), capabilities: () => ({}) },
    captureVisibleSnapshot: async () => ({ scrollY: y, blocks: visible(y), qualityReports: [] }),
    discoverSourceCandidates: () => ({ candidates: visible(y) }), candidateVisible: () => true,
    extractBlock: element => element, getScrollContext: () => current,
    updateCaptureProgress() {}, readScrollPosition: () => ({ x: 0, y }),
    viewportHeight: () => 600, scrollToContext: (_, position) => { y = position.y; },
    scrollByContext: (_, delta) => { y += delta; }, delay: async ms => { now += ms; },
    restoreScrollContext: async (_, position) => { y = position.y; return true; },
    summarizeFieldCoverage: () => ({}), qualityPolicy: { summarize: () => ({}) },
    mediaAcquisitionEngine: { summarize: () => ({ outcomes: { recovered: 0 } }) },
    window: { get location() { return new URL(url); } }, document: { title: "", readyState: "complete" },
    sourceEvents: () => [], describeScrollContext: () => "#workspace",
  });
  for (const name of ["bounded-capture-policy.js", "linkedin-continuation.js"]) vm.runInContext(read(name), context);
  context.capturePolicy = context.AkuBoundedCapturePolicy;
  for (const name of ["source-adapter-runtime.js", "adapters/linkedin-adapter.js"]) vm.runInContext(read(name), context);
  const linkedin = context.AkuSourceAdapters.get("linkedin");
  context.sourceAdapters.get = source => source === "linkedin"
    ? { ...linkedin, continuation: { ...linkedin.continuation, finalScroll: undefined } } : {};
  for (const name of ["compactText", "blockIdentity", "snapshotMatchesContinuation"]) {
    const i = source.indexOf("  function " + name + "(");
    vm.runInContext(source.slice(i, source.indexOf("\n  }", i) + 4), context);
  }
  vm.runInContext(source.slice(source.indexOf("  async function collectBoundedObservation("),
    source.indexOf("  async function hydratePersistentAvatarEvidence(")), context);
  const payload = {
    source: "linkedin", sourceFreshness: {}, captureLeaseId: "lease", scrolls: 1, scrollSettleMs: 150,
    adapterGrant: { version: 2, source: "linkedin", grantId: "grant", deadlineMs: 30000, maxKeys: 8 },
    adapterDelivery: { seq: 1, remainingKeys: 8, expiresAtMs: 20000 },
  };
  return {
    context, payload, y: () => y, setURL: value => { url = value; }, setRoot: value => { current = value; },
    seed: async () => {
      visible = pos => pos === 0 ? [native] : [next];
      const initial = await context.collectBoundedObservation(payload);
      assert.equal(initial.coverage.frontier.hasMoreCandidateSignal, true);
      assert.equal(y, 0);
      return initial;
    },
    follow: (blocks, overrides = {}) => {
      visible = blocks;
      return context.collectBoundedObservation({ ...payload, acquisitionRound: 2, scrolls: 3,
        continuation: { startScrollY: 0, anchorKeys: [native.platformId], settleMs: 900 },
        adapterDelivery: { ...payload.adapterDelivery, seq: 2, remainingKeys: 6, priorIdentities: [native.platformId, next.platformId] },
        ...overrides });
    },
  };
}

test("D5: zero checkpoint, native-to-text overlap and new evidence use one remaining slot", async () => {
  const f = fixture();
  await f.seed();
  const result = await f.follow(y => y === 0 ? [fallback] : [{ platformId: "linkedin:share:345678", text: "new" }]);
  const trace = result.coverage.linkedInContinuation;
  assert.equal(trace.requestedY, 0);
  assert.equal(trace.reachedY, 0);
  assert.equal(trace.match, "author_text");
  assert.equal(result.coverage.discoveredKeys, 1);
  assert.equal(result.snapshots[0].newCandidateCount, 0);
  assert.equal(f.y(), 0);
});

test("D5: a shifted feed is reacquired within the scroll budget", async () => {
  const f = fixture();
  await f.seed();
  const result = await f.follow(y => y === 210 ? [native] : [next]);
  const trace = result.coverage.linkedInContinuation;
  assert.equal(trace.reachedY, 210);
  assert.equal(trace.adjustments, 1);
  assert.equal(trace.match, "native");
  assert.ok(result.coverage.performedScrolls + trace.adjustments <= 3);
  assert.equal(f.y(), 0);
});

test("D5: a slow feed can settle without a second scroll", async () => {
  const f = fixture();
  await f.seed();
  let calls = 0;
  const result = await f.follow(() => ++calls < 3 ? [] : [native]);
  assert.equal(result.coverage.linkedInContinuation.probes, 3);
  assert.equal(result.coverage.linkedInContinuation.adjustments, 0);
});

test("D5: a passive match cannot authorize a different post at capture time", async () => {
  const f = fixture();
  await f.seed();
  let calls = 0;
  await assert.rejects(f.follow(() => ++calls === 1 ? [native] : [next]),
    e => e.continuation.reason === "identity_mismatch");
});

for (const [reason, change, blocks, overrides] of [
  ["checkpoint_missing", null, [native], { captureLeaseId: "different" }],
  ["unbound_anchor", null, [native], { continuation: { startScrollY: 0, anchorKeys: [next.platformId] } }],
  ["feed_changed", f => f.setURL("https://www.linkedin.com/feed/?changed"), [native]],
  ["feed_changed", f => f.setRoot({ isConnected: true }), [native]],
  ["deadline", null, [native], { adapterDelivery: { seq: 2, remainingKeys: 6, expiresAtMs: 1250 } }],
  ["identity_mismatch", null, [{ ...fallback, platformId: "different" }]],
  ["identity_mismatch", null, [fallback, fallback]],
  ["no_candidates", null, []],
  ["not_ready", f => { f.context.document.readyState = "loading"; }, [native]],
]) {
  test("D5: fail closed and keep only bounded diagnostics: " + reason + " " + JSON.stringify(overrides ?? {}), async () => {
    const f = fixture();
    await f.seed();
    change?.(f);
    await assert.rejects(f.follow(() => blocks, overrides), error => {
      assert.equal(error.continuation?.reason, reason);
      assert.doesNotMatch(JSON.stringify(error.continuation), /Example|linkedin:|https|signature/);
      return true;
    });
    assert.equal(f.y(), 0);
  });
}

test("D5: another document cannot use a checkpoint, and a consumed checkpoint cannot be replayed", async () => {
  const f = fixture();
  await f.seed();
  await assert.rejects(fixture().follow(() => [native]), e => e.continuation.reason === "checkpoint_missing");
  await f.follow(() => [native]);
  await assert.rejects(f.follow(() => [native]), e => e.continuation.reason === "checkpoint_missing");
});

test("P5: snapshot timing is nested, counts new keys and records actual settling", async () => {
  const { context, payload } = fixture();
  let clock = 0;
  context.performance = { now: () => clock };
  context.delay = async ms => { clock += ms + 3; };
  context.restoreScrollContext = async () => { clock += 12; return true; };
  context.captureVisibleSnapshot = async (...args) => {
    const sample = args.at(-1);
    clock += 10;
    sample.beginPermalinks();
    clock += 25;
    sample.endPermalinks(1);
    clock += 15;
    return { blocks: [native], qualityReports: [], scrollY: 0 };
  };
  const { coverage } = await context.collectBoundedObservation(payload);
  const t = coverage.linkedInTiming;
  assert.equal(coverage.elapsedMs, 265);
  assert.deepEqual(JSON.parse(JSON.stringify(t)), {
    version: 1, settleMs: 153, otherContentMs: 12, snapshots: [
      { snapshotMs: 50, permalinkMs: 25, permalinkCandidates: 1, newCandidates: 1 },
      { snapshotMs: 50, permalinkMs: 25, permalinkCandidates: 1, newCandidates: 0 },
    ],
  });
  const limited = await context.collectBoundedObservation({ ...payload,
    adapterDelivery: { ...payload.adapterDelivery, remainingKeys: 1 } });
  assert.equal(limited.coverage.linkedInTiming.snapshots.length, 1);
  assert.equal(limited.coverage.linkedInTiming.settleMs, 0);
  assert.equal(limited.coverage.elapsedMs, 62);
});

async function projectedScroll({ adaptive = true, incoming = false, loading = false,
  mismatch = false, unknown = false, complete = true, short = false, repeated = false,
  changed = false, rollback = false, priorFinal = [native] } = {}) {
  const f = fixture();
  const { context, payload } = f;
  let clock = 0;
  context.performance = { now: () => clock };
  context.delay = async ms => { clock += ms; };
  context.window.innerHeight = 900;
  context.document.querySelector = () => loading ? {} : null;
  const scrollRoot = { isConnected: true, clientHeight: 600, clientTop: 0,
    contains: () => true, getBoundingClientRect: () => ({ top: 50 }) };
  f.setRoot(scrollRoot);
  for (const name of ["source-adapter-runtime.js", "linkedin-permalink-policy.js", "adapters/linkedin-adapter.js"]) {
    vm.runInContext(read(name), context);
  }
  if (adaptive) context.sourceAdapters = context.AkuSourceAdapters;
  if (repeated) {
    if (rollback) context.capturePolicy = { ...context.capturePolicy, linkedInRepeatedFrontier: false };
    context.AkuLinkedInContinuation.remember(payload,
      [{ scrollY: 0, blocks: [native] }, { scrollY: 450, blocks: priorFinal }],
      context.window.location.href, scrollRoot, b => b.platformId);
    context.extractBlock = () => native;
    payload.acquisitionRound = 2;
    payload.continuation = { startScrollY: 0, anchorKeys: [native.platformId], settleMs: 900 };
    payload.adapterDelivery = { ...payload.adapterDelivery, seq: 2, stream: true, final: false, priorIdentities: [native.platformId] };
  }
  const card = { isConnected: true, contains: n => n === card,
    closest: () => null, matches: () => false, querySelectorAll: () => [],
    getAttribute: name => name === "data-urn" ? (mismatch ? "urn:li:share:654321" : "urn:li:share:123456") : null,
    getBoundingClientRect: () => ({ top: -250, bottom: short ? 700 : 1200, width: unknown ? 0 : 450, height: 1450 }) };
  const cards = [card];
  if (incoming) cards.push({ isConnected: true,
    getBoundingClientRect: () => ({ top: 900, bottom: 1300, width: 450, height: 400 }) });
  context.discoverSourceCandidates = () => ({ candidates: cards });
  context.captureVisibleSnapshot = async () => {
    const block = f.y() > 450 && incoming ? next : native;
    return { scrollY: f.y(), blocks: !repeated && f.y() === 0 ? [] : [{ ...block,
      text: changed ? block.text + " updated" : block.text, feedPosition: 1,
      captureQuality: { verdict: complete ? "complete" : "usable_degraded" } }],
      visibleContainerCount: 1, selectorCandidateCount: cards.length, qualityReports: [] };
  };
  const result = await context.collectBoundedObservation({ ...payload, scrolls: 2, scrollFraction: 0.75, scrollSettleMs: 1400 });
  assert.equal(f.y(), 0);
  return result.coverage;
}

test("F3: only verified repeats with stable geometry can skip the last strip", async () => {
  const options = { short: true, repeated: true };
  const before = await projectedScroll({ ...options, rollback: true });
  const after = await projectedScroll(options);
  assert.equal(before.performedScrolls, 2);
  assert.equal(before.elapsedMs - after.elapsedMs, 1400);
  assert.equal(after.discoveredKeys, before.discoveredKeys);
  assert.equal(after.frontier.hasMoreCandidateSignal, false);
  assert.equal(after.scrollStopReason, "repeated_frontier");
  assert.equal(after.performedScrolls, 1);
  for (const change of [{ incoming: true }, { loading: true }, { mismatch: true },
    { unknown: true }, { complete: false }, { repeated: false }, { changed: true },
    { priorFinal: [] }, { priorFinal: [native, native] },
    { priorFinal: [{ ...native, presentation: { adEvidence: { kind: "platform_ad_label" } } }] }]) {
    assert.equal((await projectedScroll({ ...options, ...change })).performedScrolls, 2);
  }
});

test("F3: preserve a new identity first mounted on the final scroll", async () => {
  const options = { short: true, repeated: true, incoming: true };
  const before = await projectedScroll({ ...options, rollback: true });
  const after = await projectedScroll(options);
  assert.equal(after.linkedInScrollDecision, "next_candidate");
  assert.equal(after.discoveredKeys, 1);
  assert.equal(after.discoveredKeys, before.discoveredKeys);
  assert.equal(after.elapsedMs, before.elapsedMs);
});

test("P5c: skip only the final fully covered strip without creating a continuation", async () => {
  const before = await projectedScroll({ adaptive: false });
  const after = await projectedScroll();
  assert.equal(before.performedScrolls, 2);
  assert.equal(after.performedScrolls, 1);
  assert.equal(after.discoveredKeys, 1);
  assert.equal(before.discoveredKeys, after.discoveredKeys);
  assert.equal(before.elapsedMs - after.elapsedMs, 1400);
  assert.equal(after.linkedInScrollDecision, "same_card");
  assert.equal(after.frontier.hasMoreCandidateSignal, false);
  assert.equal(after.scrollStopReason, "covered_by_captured_card");
});

test("P5c: a post entering on scroll two still yields a key and a continuation", async () => {
  const before = await projectedScroll({ adaptive: false, incoming: true });
  const after = await projectedScroll({ incoming: true });
  assert.equal(after.linkedInScrollDecision, "next_candidate");
  assert.equal(after.performedScrolls, 2);
  assert.equal(after.discoveredKeys, 2);
  assert.equal(before.discoveredKeys, after.discoveredKeys);
  assert.equal(after.frontier.hasMoreCandidateSignal, true);
  assert.equal(before.elapsedMs, after.elapsedMs);
});

test("P5c: uncertain coverage, hydration, identity or layout retain the scroll", async () => {
  for (const options of [{ loading: true }, { mismatch: true }, { unknown: true }, { complete: false }, { short: true }]) {
    const result = await projectedScroll(options);
    assert.equal(result.performedScrolls, 2);
    assert.equal(result.linkedInTiming.settleMs, 2800);
  }
});

test("stream verifies successive anchors and charges only new identities across a gap", async () => {
  const f = fixture();
  const third = { ...native, platformId: "linkedin:share:345678", text: "Third post" };
  f.payload.adapterGrant.browserMs = 18000;
  Object.assign(f.payload.adapterDelivery, { usedMs: 0, usedKeys: 0, final: false });
  let observation = await f.seed();
  let payload = f.payload;
  for (let seq = 1; seq <= 3; seq++) {
    const frame = adapterDeliveryFrame(payload, observation, 1000, 5000);
    assert.deepEqual(frame, { version: 2, grantId: "grant", seq, browserMs: seq * 1000,
      stream: true, stop: seq === 3 ? "no_gain" : "progress" });
    if (seq === 3) break;
    const { scrollY, anchorKeys } = observation.coverage.frontier;
    payload = { acquisitionRound: seq + 1, scrolls: 1, ...f.payload,
      continuation: { startScrollY: scrollY, anchorKeys, settleMs: 900 },
      adapterDelivery: { ...f.payload.adapterDelivery, seq: seq + 1, stream: true,
        usedMs: frame.browserMs, usedKeys: seq + 1, remainingKeys: 7 - seq,
        priorIdentities: [native, next, third].slice(0, seq + 1).map(b => b.platformId) } };
    observation = await f.follow(y => y === scrollY ? [seq === 1 ? next : third] :
      [seq === 1 ? third : fallback], payload);
    assert.equal(observation.coverage.acquisitionRound, seq + 1);
    assert.equal(observation.coverage.continuationAnchorMatched, true);
    assert.equal(observation.coverage.discoveredKeys, seq === 1 ? 1 : 0);
    assert.equal(f.y(), 0);
  }
  const exhausted = adapterDeliveryFrame(payload, observation, 1000, 20000);
  assert.equal(exhausted.stop, "exhausted");
  assert.equal(adapterDeliveryFrame({ ...payload, acquisitionRound: 2 }, observation, 1000, 5000), null);
});

test("stream cannot skip the pending checkpoint", async () => {
  const f = fixture();
  await f.seed();
  await assert.rejects(f.follow(() => [native], { acquisitionRound: 3,
    adapterDelivery: { ...f.payload.adapterDelivery, seq: 3, stream: true, final: false } }),
    e => e.continuation?.reason === "sequence_mismatch");
});

function instagramScrollFixture() {
  const f = fixture();
  const c = f.context;
  f.setURL("https://www.instagram.com/");
  f.setRoot(c.window);
  const root = { clientHeight: 600, scrollHeight: 1400 };
  const main = { querySelector: () => null, parentElement: root };
  Object.assign(c.document, {
    scrollingElement: root, documentElement: root, visibilityState: "hidden",
    hasFocus: () => false, querySelector: selector => selector === "main" ? main : null,
  });
  c.getComputedStyle = () => ({ overflowY: "auto" });
  c.AkuSourceAdapters = { register(adapter) { c.sourceAdapters.get = () => adapter; } };
  vm.runInContext(read("diagnostics/instagram-notification.js"), c);
  vm.runInContext(read("adapters/instagram-adapter.js"), c);
  c.qualityPolicy.summarize = () => ({ verdict: "complete" });
  c.scrollNextEligibleCandidateIntoView = () => false;
  c.discoverSourceCandidates = () => ({ candidates: [] });
  c.scrollByContext = () => {};
  Object.defineProperty(c.window, "scrollY", { get: f.y });
  const writes = [];
  c.window.innerHeight = 600;
  c.window.scrollTo = options => {
    writes.push(options.top);
    assert.equal(options.behavior, "instant");
    c.scrollToContext(c.window, { y: options.top });
  };
  const start = source.indexOf("  async function restoreScrollContext(");
  vm.runInContext(source.slice(start, source.indexOf("\n  }", start) + 4), c);
  const payload = { ...f.payload, source: "instagram", acquisitionRound: 1, continuation: null,
    instagramCommandStartMs: 1000,
    adapterGrant: { ...f.payload.adapterGrant, source: "instagram", browserMs: 18000 },
    adapterDelivery: { ...f.payload.adapterDelivery, usedMs: 0, usedKeys: 0, final: false },
    tabAcquisition: { ownership: "managed", opened: true, openedTabDisposition: "close_after_session",
      captureSurface: { available: true, windowState: "minimized", windowFocused: false } } };
  const run = () => f.follow(y => [{ platformId: "instagram:p:" + (y ? "B" : "A"), text: "caption" }], payload);
  return { ...f, root, main, writes, run, payload };
}

function internalInstagramFixture() {
  const f = instagramScrollFixture();
  const c = f.context;
  c.Element = class {};
  c.window.innerHeight = 917;
  c.window.innerWidth = 1100;
  Object.assign(f.root, { scrollHeight: 917, clientHeight: 917 });
  const writes = [];
  const rect = (top, height) => ({ top, bottom: top + height, height, left: 0, right: 780, width: 780 });
  const feed = Object.assign(new c.Element(), {
    isConnected: true, clientHeight: 917, clientWidth: 780, scrollHeight: 917 + 2306 + 40,
    scrollTop: 40, scrollLeft: 0, parentElement: f.main, closest: () => null,
    contains: node => node.parentElement === feed, getBoundingClientRect: () => rect(0, 917),
    scrollTo(options) {
      assert.equal(options.behavior, "instant");
      writes.push(options.top);
      this.scrollTop = options.top;
    },
  });
  const cards = ["A", "B", "C"].map((id, i) => Object.assign(new c.Element(), {
    parentElement: feed, closest: () => null, isConnected: true, id,
    querySelectorAll: () => [{ href: "https://www.instagram.com/p/" + id + "/" }],
    getBoundingClientRect: () => rect(i * 917 + 40 - feed.scrollTop, 917),
  }));
  Object.assign(f.main, { isConnected: true, clientHeight: 917, scrollHeight: 917,
    querySelectorAll: () => cards, querySelector: () => cards[0] });
  c.getComputedStyle = el => ({ overflowY: el === feed || el === f.main ? "auto" : "visible", opacity: "1" });
  for (const name of ["isVisibleInViewport", "readScrollPosition", "viewportHeight", "candidateVisible"]) {
    const start = source.indexOf("  function " + name + "(");
    vm.runInContext(source.slice(start, source.indexOf("\n  }", start) + 4), c);
  }
  Object.assign(f.payload, { scrollFraction: 0.5, scrolls: 2 });
  c.captureVisibleSnapshot = async (_, __, root) => ({
    scrollY: c.readScrollPosition(root).y, qualityReports: [],
    blocks: cards.filter(card => c.candidateVisible(c.sourceAdapters.get(), card, root))
      .map(card => ({ platformId: "instagram:p:" + card.id, text: "post" })),
  });
  return { ...f, feed, cards, internalWrites: writes };
}

function mountInstagramDialogs(f, ...dialogs) {
  const c = f.context;
  const style = c.getComputedStyle;
  c.getComputedStyle = el => ({ ...style(el), display: el.display ?? "block",
    visibility: el.visibility ?? "visible", opacity: el.opacity ?? "1", contentVisibility: el.contentVisibility });
  const query = c.document.querySelector;
  c.document.querySelector = s => s.includes("dialog") ? dialogs[0] ?? null : query(s);
  c.document.querySelectorAll = s => s.includes("dialog") ? dialogs : [];
}

function instagramDialog(overrides = {}) {
  return { isConnected: true, matches: () => false, contains: () => false, ...overrides };
}

test("Instagram ignores only unrendered dialogs and still verifies and restores the feed", async () => {
  const f = internalInstagramFixture();
  mountInstagramDialogs(f, instagramDialog({ display: "none" }),
    instagramDialog({ parentElement: { display: "none" } }));
  const { coverage } = await f.run();
  assert.equal(coverage.instagramScrollSelection.before.dialogState, "hidden");
  assert.equal(coverage.instagramScrollSelection.before.reason, "selected");
  assert.equal(coverage.instagramScroll.verifiedSteps, 2);
  assert.deepEqual(f.internalWrites, [498.5, 957, 40]);
  assert.equal(coverage.restored, true);
});

for (const [name, dialog] of [
  ["rendered", instagramDialog()],
  ["transparent", instagramDialog({ opacity: "0" })],
  ["potentially visible children", instagramDialog({ visibility: "hidden" })],
  ["top layer", instagramDialog({ display: "none", matches: () => true })],
  ["focused or enclosing the feed", instagramDialog({ display: "none", contains: () => true })],
  ["invalidated", instagramDialog({ display: "none", isConnected: false })],
  ["unknown", instagramDialog({ matches() { throw Error("private fixture detail"); } })],
]) {
  test("Instagram blocks internal and window scroll for dialog state: " + name, async () => {
    const f = internalInstagramFixture();
    mountInstagramDialogs(f, instagramDialog({ display: "none" }), dialog);
    const writes = [];
    f.context.scrollToContext = f.context.scrollByContext = f.context.scrollNextEligibleCandidateIntoView =
      () => { writes.push("unexpected"); };
    const { coverage, snapshots } = await f.run();
    assert.equal(coverage.instagramScrollSelection.before.reason, "dialog");
    assert.doesNotMatch(JSON.stringify(coverage.instagramScrollSelection), /private|https:|caption/);
    assert.equal(coverage.scrollStopReason, "context_changed");
    assert.equal(snapshots.length, 1);
    assert.deepEqual(f.internalWrites, []);
    assert.deepEqual(writes, []);
    assert.equal(coverage.restoreAttempted, false);
    assert.equal(coverage.restored, true);
  });
}

test("Instagram distinguishes a focused control from a dialog containing Home without logging elements", async () => {
  for (const [focus, main] of [[true, false], [false, true], [true, true]]) {
    const f = internalInstagramFixture();
    const active = { text: "private control" };
    f.context.document.activeElement = active;
    mountInstagramDialogs(f, instagramDialog({
      contains: element => (focus && element === active) || (main && element === f.main),
    }));
    const { coverage } = await f.run();
    const probe = coverage.instagramScrollSelection.before;
    assert.equal(probe.dialogState, "owns_focus_or_feed");
    assert.equal(probe.dialogOwnsFocus, focus);
    assert.equal(probe.dialogContainsMain, main);
    assert.doesNotMatch(JSON.stringify(probe), /private|control|https:/);
    assert.deepEqual(f.internalWrites, []);
    assert.deepEqual(f.writes, []);
  }
});

function dialogNode(tag, attrs = {}, ...children) {
  const el = { nodeType: 1, localName: tag, getAttribute: name => attrs[name] ?? null };
  let last;
  for (const child of children) {
    const node = typeof child === "string" ? { nodeType: 3, data: child, length: child.length } : child;
    if (last) last.nextSibling = node;
    else el.firstChild = node;
    last = node;
  }
  return el;
}

function dialogCase(f, root, focus = root) {
  f.context.document.activeElement = focus;
  const dialog = Object.assign(root, instagramDialog({
    contains: node => node === focus,
    getBoundingClientRect: () => ({ top: 20, bottom: 180, left: 20, right: 320, width: 300, height: 160 }),
  }));
  mountInstagramDialogs(f, dialog);
  return dialog;
}

function notificationFixture({ title = "Turn on Notifications?", later = "Not Now", enable = "Turn On" } = {}) {
  const f = internalInstagramFixture();
  const doc = f.context.document;
  Object.assign(f.payload, { mode: "catch_up", sameTabMutationAllowed: true, pendingContentPolicy: "reveal_if_present" });
  f.payload.tabAcquisition.captureVisibilityMode = "managed_window_adaptive";
  const clicks = [];
  const rendered = { checkVisibility: () => true, closest: () => null, getClientRects: () => [{}] };
  const heading = Object.assign(dialogNode("span", {}, title), rendered);
  heading.firstChild.parentElement = heading;
  const controls = [enable, later].map(label => Object.assign(dialogNode("button", {}, label), rendered, {
    isConnected: true, innerText: label, textContent: label, hasAttribute: () => false,
    matches: () => false, contains(node) { return node === this; },
    getBoundingClientRect: () => ({ width: 100, height: 24, left: 30, top: 120 }),
    click() { clicks.push(label); this.onClick?.(); },
  }));
  const dialog = dialogCase(f, dialogNode("div", { role: "dialog", "aria-modal": "true" }, heading, ...controls));
  heading.parentElement = dialog;
  Object.assign(dialog, rendered, { querySelector: () => null, querySelectorAll: () => controls });
  doc.createTreeWalker = () => {
    const nodes = [heading, heading.firstChild, ...controls];
    return { nextNode: () => nodes.shift() };
  };
  doc.elementFromPoint = () => controls[1];
  controls[1].onClick = () => mountInstagramDialogs(f);
  return { ...f, doc, clicks, dialog, heading, later: controls[1], enable: controls[0] };
}

for (const labels of [
  { title: "Turn on Notifications?", later: "Not Now", enable: "Turn On" },
  { title: "Aktifkan Notifikasi?", later: "Lain Kali", enable: "Aktifkan" },
]) {
  test("Instagram defers only " + labels.later + " once and restores the original feed", async () => {
    const f = notificationFixture(labels);
    const { coverage } = await f.run();
    assert.deepEqual(f.clicks, [labels.later]);
    const probe = coverage.instagramScrollSelection;
    assert.equal(probe.before.reason, "dialog");
    assert.equal(probe.notificationPrompt, "deferred");
    assert.deepEqual({ ...probe.notificationDiagnostic }, {
      version: 1, phase: "settle", reason: "cleared", clickAttempted: true,
    });
    assert.equal(probe.after.reason, "selected");
    assert.deepEqual(f.internalWrites, [498.5, 957, 40]);
    assert.equal(coverage.restored, true);
    assert.doesNotMatch(JSON.stringify(probe), /Not Now|Turn On|Lain Kali|Aktifkan|https:/i);
  });
}

test("Instagram does not act on unrelated or ambiguous dialogs", async () => {
  for (const opts of [
    { title: "Save your login info?" }, { title: "Confirm your identity" },
    { title: "Allow all cookies" }, { later: "OK" }, { later: "Turn On" },
    { enable: "Delete" }, { enable: "Not Now" }, { later: "Lain kali" },
  ]) {
    const f = notificationFixture(opts);
    const { coverage } = await f.run();
    if (opts.title) assert.equal(coverage.instagramScrollSelection.notificationDiagnostic, undefined);
    assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []]);
  }
});

test("Instagram diagnoses the blocking ancestor and the same popup across freshness probes", async () => {
  const f = notificationFixture();
  let now = 0;
  f.context.performance = { now: () => now };
  const box = { opacity: "0", parentElement: f.dialog };
  const timeline = { currentTime: 0 };
  f.context.document.timeline = timeline;
  const animation = {
    effect: { target: box, getKeyframes: () => [{ opacity: "0" }, { opacity: "1" }] },
    playState: "running", currentTime: 0, timeline, playbackRate: 1,
  };
  f.heading.parentElement = box;
  f.heading.checkVisibility = () => box.opacity !== "0";
  f.dialog.getAnimations = f.heading.getAnimations = () => [];
  box.getAnimations = () => [animation];
  const adapter = f.context.sourceAdapters.get("instagram");
  for (let index = 1; index <= 6; index++) {
    now = (index - 1) * 250;
    timeline.currentTime = animation.currentTime = now;
    adapter.observeNotification({ start: 1000, index });
  }
  f.payload.sourceFreshness.probeCount = 6;
  const { coverage } = await f.run();
  const selection = JSON.parse(JSON.stringify(coverage.instagramScrollSelection));
  assert.deepEqual(selection.notificationDiagnostic, {
    version: 1, phase: "prompt", reason: "not_rendered", clickAttempted: false,
    obstruction: { reason: "transparent", depth: 1 },
  });
  assert.deepEqual(selection.notificationVisibility, {
    version: 1, probes: 6, samples: 7, spanMs: 1250, first: "transparent", last: "transparent",
    comparison: "unchanged", opacity: "unchanged", firstAnimation: "running", lastAnimation: "running", clock: "moved",
    rendering: { depth: 1, documentClock: "moved", opacityAnimation: "running", animationClock: "moved" },
  });
  assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []]);
  assert.equal(adapter.finishNotificationObservation(1000, 6, true), undefined);
});

test("IG8 reaches Instagram coverage without authorizing a click or a scroll", async () => {
  for (const replace of [false, true]) {
    const f = notificationFixture();
    let now = 0;
    f.context.performance = { now: () => now };
    const timeline = f.doc.timeline = { currentTime: 15 };
    const box = { opacity: "0", parentElement: f.dialog, contains: b => b.localName === "button" };
    f.context.CSSAnimation = class {};
    const animation = Object.assign(new f.context.CSSAnimation(), {
      timeline, playState: "running", playbackRate: 1, currentTime: 10,
      effect: {
        target: box,
        getKeyframes: () => [{ opacity: "0", computedOffset: 0 }, { opacity: "1", computedOffset: 1 }],
        getComputedTiming: () => ({ duration: 240, delay: 0, endDelay: 0, iterations: 1, iterationStart: 0,
          direction: "normal", fill: "both" }),
      },
    });
    f.heading.parentElement = box;
    f.heading.checkVisibility = () => false;
    f.dialog.getAnimations = f.heading.getAnimations = () => [];
    box.getAnimations = () => [animation];
    const adapter = f.context.sourceAdapters.get("instagram");
    for (let index = 1; index <= 6; index++) {
      if (index === 4 && replace) f.enable.nextSibling = { ...f.later };
      now = (index - 1) * 250;
      adapter.observeNotification({ start: 1000, index });
    }
    f.payload.sourceFreshness.probeCount = 6;
    const { coverage } = await f.run();
    const selection = JSON.parse(JSON.stringify(coverage.instagramScrollSelection));
    const { profile } = selection.notificationVisibility.rendering;
    assert.equal(profile.kind, "css_animation");
    assert.equal(profile.shape, "match");
    assert.equal(profile.controls, replace ? "changed" : "inside");
    assert.deepEqual(selection.notificationDiagnostic, {
      version: 1, phase: "prompt", reason: "not_rendered", clickAttempted: false,
      obstruction: { reason: "transparent", depth: 1 },
    });
    assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []]);
  }
});

test("IG10 never clicks a prompt already visible on the first snapshot", async () => {
  const f = notificationFixture();
  f.payload.tabAcquisition.renderPilot = true;
  const { coverage } = await f.run();
  assert.equal(coverage.instagramScrollSelection.notificationDiagnostic.reason, "pilot_read_only");
  assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []]);
});

test("IG10 requires a stable stall, native completion, two frames and both hit targets", async () => {
  const { stalledPrompt } = await import("../diagnostics/instagram-render-pilot.js");
  for (const fault of ["none", "label", "clock", "missing_end", "focus", "obscured", "hidden", "new_text"]) {
    const f = notificationFixture();
    const ctx = f.context;
    const handlers = {}, frames = [];
    const listen = (name, fn) => { handlers[name] = fn; };
    let now = 0, resolve;
    Object.assign(ctx, { AbortController, performance: { now: () => now },
      requestAnimationFrame: cb => frames.push(cb), cancelAnimationFrame() {}, CSSAnimation: class {} });
    ctx.window.addEventListener = listen;
    const timeline = f.doc.timeline = { currentTime: 15 };
    const box = { opacity: "0", parentElement: f.dialog, contains: b => b.localName === "button", addEventListener: listen };
    const animation = Object.assign(new ctx.CSSAnimation(), {
      timeline, playState: "running", playbackRate: 1, currentTime: 10, animationName: "private",
      addEventListener: listen, finished: new Promise(done => { resolve = done; }),
      effect: { target: box,
        getKeyframes: () => [{ opacity: "0", computedOffset: 0, transform: "scale(.5)" }, { opacity: "1", computedOffset: 1 }],
        getComputedTiming: () => ({ duration: 260, delay: 0, endDelay: 0, iterations: 1, iterationStart: 0,
          direction: "normal", fill: "none" }),
      },
    });
    box.getAnimations = () => [animation];
    f.dialog.getAnimations = f.heading.getAnimations = () => [];
    f.heading.checkVisibility = () => box.opacity === "1";
    let parent = box;
    for (let i = 0; i < 4; i++) parent = { parentElement: parent, getAnimations: () => [] };
    f.heading.parentElement = parent;
    Object.assign(f.payload.tabAcquisition, { notificationTiming: "bound", renderPilot: true });
    f.payload.diagnosticAttempt = "private";
    ctx.AkuInstagramNotificationStart = { take: () => ({ status: "observed", documentHidden: true, first: { phase: "after" } }) };
    for (let index = 1; index <= 6; index++) {
      ctx.sourceAdapters.get("instagram").observeNotification({ start: 1000, index });
      now += 250;
    }
    f.payload.sourceFreshness.probeCount = 6;
    const { coverage } = await f.run();
    const selection = coverage.instagramScrollSelection;
    assert.ok(stalledPrompt(selection), JSON.stringify(selection));
    assert.doesNotMatch(JSON.stringify(selection), /private|Not Now|Turn On/);
    if (fault === "label") f.later.textContent = "changed";
    if (fault === "clock") timeline.currentTime++;
    const check = ctx.AkuInstagramRenderProbe;
    assert.equal(check("wrong", "before"), "unverified");
    if (["label", "clock"].includes(fault)) {
      assert.equal(check("private", "before"), "unverified");
    } else {
      assert.equal(check("private", "before"), "ready", fault);
      if (fault === "focus") handlers.focus();
      if (fault === "new_text") f.heading.firstChild.data = "changed";
      if (fault !== "hidden") {
        box.opacity = "1";
        box.getAnimations = () => [];
        timeline.currentTime += 300;
        if (fault !== "missing_end") handlers.animationend({ target: box, animationName: "private", isTrusted: true });
        handlers.finish({ target: animation, isTrusted: true });
        resolve();
        await Promise.resolve();
        frames.shift()?.(300);
        frames.shift()?.(316);
      }
      f.enable.getBoundingClientRect = () => ({ left: 160, top: 120, width: 100, height: 24 });
      f.doc.elementFromPoint = x => x > 150 && fault !== "obscured" ? f.enable : f.later;
      assert.equal(check("private", "after"), ({
        none: "eligible", obscured: "rendered_ineligible", hidden: "still_hidden",
      })[fault] ?? "unverified", fault);
    }
    assert.equal(ctx.AkuInstagramRenderProbe, undefined);
    assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []]);
  }
});

test("IG9 reuses the final notification identity and leaves every click and scroll guard in control", async () => {
  for (const mode of ["defer", "transparent", "normal", "failed", "unavailable", "disabled"]) {
    const f = notificationFixture();
    const state = f.payload.tabAcquisition;
    if (mode !== "disabled") state.notificationTiming = mode === "unavailable" ? "unavailable" : "bound";
    if (mode === "normal") state.captureSurface.windowState = "normal";
    if (mode !== "defer") f.heading.checkVisibility = () => false;
    f.payload.diagnosticAttempt = "private-attempt";
    const reads = [];
    f.context.AkuInstagramNotificationStart = { take(id, locate) {
      if (mode === "failed") throw Error("Diagnostic unavailable");
      const result = locate();
      reads.push([id, result?.dialog === f.dialog, result?.text === f.heading.firstChild]);
      return { version: 1, status: "observed", promptMs: 76, first: { phase: "after" } };
    } };
    const { coverage } = await f.run();
    const selection = JSON.parse(JSON.stringify(coverage.instagramScrollSelection));
    if (mode === "disabled") assert.equal(selection.notificationTiming, undefined);
    else if (mode === "failed" || mode === "unavailable") {
      assert.deepEqual(selection.notificationTiming, { version: 1, status: "unavailable" });
    } else {
      assert.deepEqual(reads, [["private-attempt", true, true]], mode);
      assert.equal(selection.notificationTiming.first.phase, "after");
    }
    assert.doesNotMatch(JSON.stringify(selection), /private-attempt|Not Now|Turn On|https:/);
    if (mode === "defer") {
      assert.deepEqual(f.clicks, ["Not Now"]);
      assert.equal(selection.notificationPrompt, "deferred");
    } else {
      assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []], mode);
      if (mode === "normal") assert.equal(selection.before.reason, "unsafe_surface");
      else assert.equal(selection.notificationDiagnostic.reason, "not_rendered");
    }
  }
});

test("Instagram never uses earlier visibility to authorize a later click", async () => {
  const f = notificationFixture();
  const adapter = f.context.sourceAdapters.get("instagram");
  adapter.observeNotification({ start: 1000, index: 1 });
  f.payload.sourceFreshness.probeCount = 1;
  f.heading.contentVisibility = "hidden";
  f.heading.checkVisibility = () => false;
  const { coverage } = await f.run();
  const { notificationDiagnostic, notificationVisibility } = coverage.instagramScrollSelection;
  assert.equal(notificationDiagnostic.obstruction.reason, "content_hidden");
  assert.equal(notificationVisibility.comparison, "changed");
  assert.equal(notificationVisibility.last, "content_hidden");
  assert.deepEqual(f.clicks, []);
});

function wrapNotificationText(f, depth = 1) {
  const text = f.heading.firstChild;
  for (let i = 0; i < depth; i++) {
    text.parentElement = {
      display: "contents", parentElement: text.parentElement, closest: () => null,
      checkVisibility: () => false, getClientRects: () => [],
    };
  }
  f.lines = [{ left: 40, right: 200, top: 32, bottom: 52, width: 160, height: 20 }];
  f.doc.createRange = () => ({
    selectNodeContents(node) { assert.equal(node, text); },
    getClientRects: () => f.lines,
  });
  f.doc.elementFromPoint = (x, y) => y < 100 ? text.parentElement : f.later;
}

test("Instagram verifies each line inside nested boxless wrappers before deferring once", async () => {
  const f = notificationFixture({ title: "Aktifkan Notifikasi?", later: "Lain Kali", enable: "Aktifkan" });
  wrapNotificationText(f, 2);
  f.lines.push({ ...f.lines[0], top: 54, bottom: 74 });
  const adapter = f.context.sourceAdapters.get("instagram");
  adapter.observeNotification({ start: 1000, index: 1 });
  f.payload.sourceFreshness.probeCount = 1;
  const { coverage } = await f.run();
  assert.deepEqual(f.clicks, ["Lain Kali"]);
  const probe = coverage.instagramScrollSelection;
  assert.equal(probe.notificationDiagnostic.promptLayout, "contents");
  assert.equal(probe.notificationVisibility.first, "rendered");
  assert.equal(probe.notificationVisibility.last, "rendered");
  assert.equal(probe.notificationPrompt, "deferred");
  assert.equal(probe.after.reason, "selected");
  assert.equal(coverage.restored, true);
});

for (const [reason, change] of [
  ["hidden_wrapper", f => { f.heading.firstChild.parentElement.opacity = "0"; }],
  ["hidden_wrapper", f => { f.heading.firstChild.parentElement.parentElement.visibility = "hidden"; }],
  ["hidden_ancestor", f => { f.heading.checkVisibility = () => false; }],
  ["wrapper_limit", f => wrapNotificationText(f, 7)],
  ["no_text_bounds", f => { f.lines = []; }],
  ["no_text_bounds", f => { f.lines[0].width = 0; }],
  ["text_outside", f => { f.lines[0].right = 330; }],
  ["text_obscured", f => {
    f.lines.push({ ...f.lines[0], top: 54, bottom: 74 });
    f.doc.elementFromPoint = (x, y) => y < 50 ? f.heading.firstChild.parentElement : f.later;
  }],
  ["text_obscured", f => { f.doc.elementFromPoint = () => f.heading; }],
  ["operation_failed", f => { f.doc.createRange = () => { throw new Error("private"); }; }],
  ["inactive", f => { f.later.closest = () => f.later; }],
  ["pair_unverified", f => { f.later.innerText = "Turn On"; }],
  ["occluded", f => { f.doc.elementFromPoint = (x, y) => y < 100 ? f.heading.firstChild.parentElement : f.enable; }],
]) {
  test("Instagram blocks unsafe boxless prompt: " + reason, async () => {
    const f = notificationFixture();
    wrapNotificationText(f, 2);
    change(f);
    const { coverage } = await f.run();
    const trace = coverage.instagramScrollSelection.notificationDiagnostic;
    assert.equal(trace.reason, reason);
    assert.equal(trace.promptLayout, "contents");
    assert.equal(trace.clickAttempted, false);
    assert.doesNotMatch(JSON.stringify(trace), /private|Not Now|Turn On/i);
    assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []]);
  });
}

// Every fixture below looks like a notification prompt at snapshot zero.
// The decision may change when the adapter checks the actual controls.
const privateDetail = "private @reader https://private.invalid/account";
const throwPrivate = () => { throw new Error(privateDetail); };
function afterFirstSnapshot(change) {
  return f => {
    const capture = f.context.captureVisibleSnapshot;
    f.context.captureVisibleSnapshot = async (...args) => {
      const result = await capture(...args);
      change(f);
      return result;
    };
  };
}

for (const [phase, reason, change, fields = {}] of [
  ["eligibility", "quota", f => { f.payload.adapterDelivery.remainingKeys = 1; }],
  ["eligibility", "not_eligible", f => { f.payload.sameTabMutationAllowed = false; }],
  ["eligibility", "focus_outside", f => { f.doc.activeElement = null; }],
  ["context", "unsafe_context", f => { f.payload.tabAcquisition.captureVisibilityMode = "same_window"; },
    { context: "unmanaged_tab" }],
  ["context", "unsafe_context", afterFirstSnapshot(f => { f.payload.tabAcquisition.captureSurface.windowFocused = true; }),
    { context: "unsafe_surface" }],
  ["context", "unsafe_context", afterFirstSnapshot(f => { f.main.isConnected = false; }), { context: "feed_replaced" }],
  ["dialog", "dialog_missing", afterFirstSnapshot(f => mountInstagramDialogs(f))],
  ["dialog", "multiple_dialogs", f => mountInstagramDialogs(f, f.dialog, instagramDialog())],
  ["dialog", "focus_outside", afterFirstSnapshot(f => { f.doc.activeElement = f.main; })],
  ["dialog", "detached", afterFirstSnapshot(f => { f.dialog.isConnected = false; })],
  ["dialog", "encloses_feed", afterFirstSnapshot(f => { f.dialog.contains = () => true; })],
  ["dialog", "probe_failed", afterFirstSnapshot(f => { f.dialog.getBoundingClientRect = throwPrivate; })],
  ["dialog", "probe_limit", afterFirstSnapshot(f => {
    f.later.nextSibling = dialogNode("p", {}, ...Array.from({ length: 161 }, () => dialogNode("span")));
  })],
  ["dialog", "category_changed", afterFirstSnapshot(f => { f.heading.firstChild.data = "Confirm your identity"; })],
  ["dialog", "button_count", afterFirstSnapshot(f => { f.enable.nextSibling = null; })],
  ["dialog", "dialog_label", f => {
    const attr = f.dialog.getAttribute;
    f.dialog.getAttribute = name => name === "aria-label" ? privateDetail : attr(name);
  }],
  ["dialog", "dialog_role", f => {
    const attr = f.dialog.getAttribute;
    f.dialog.getAttribute = name => name === "role" ? "alertdialog" : attr(name);
  }],
  ["dialog", "not_modal", f => {
    const attr = f.dialog.getAttribute;
    f.dialog.getAttribute = name => name === "aria-modal" ? "false" : attr(name);
  }],
  ["dialog", "outside_viewport", f => { f.dialog.getBoundingClientRect = () => ({ width: 0, height: 0 }); }],
  ["dialog", "protected_content", f => { f.dialog.querySelector = () => ({ localName: "a", href: privateDetail }); },
    { protectedKind: "link" }],
  ["dialog", "protected_content", f => { f.dialog.querySelector = () => ({ localName: privateDetail }); },
    { protectedKind: "interactive" }],
  ["dialog", "not_rendered", f => { f.dialog.checkVisibility = () => false; }],
  ["dialog", "operation_failed", f => { f.dialog.checkVisibility = throwPrivate; }],
  ["prompt", "not_standalone", f => { f.heading.closest = () => f.enable; }],
  ["prompt", "not_rendered", f => { f.heading.checkVisibility = () => false; },
    { obstruction: { reason: "unexplained" } }],
  ["prompt", "hidden_style", f => { f.heading.checkVisibility = () => false; f.heading.opacity = "0"; },
    { obstruction: { reason: "transparent", depth: 0 } }],
  ["prompt", "no_box", f => { f.heading.getClientRects = () => []; },
    { obstruction: { reason: "unexplained" } }],
  ["prompt", "prompt_missing", f => { f.doc.createTreeWalker = () => ({ nextNode: () => null }); }],
  ["prompt", "multiple_prompts", f => {
    f.doc.createTreeWalker = () => ({ nextNode: () => f.heading.firstChild });
  }],
  ["prompt", "walk_limit", f => {
    let reads = 0;
    f.doc.createTreeWalker = () => ({ nextNode: () => ++reads <= 161 ? f.heading : throwPrivate() });
  }],
  ["controls", "button_count", f => { f.dialog.querySelectorAll = () => [f.later]; }],
  ["controls", "non_native_button", f => {
    f.later.localName = "div";
    f.later.getAttribute = name => name === "role" ? "button" : null;
  }],
  ["controls", "form_owner", f => { f.enable.form = {}; }],
  ["controls", "disabled_or_bound", f => { f.later.matches = () => true; }],
  ["controls", "inactive", f => { f.enable.closest = () => ({}); }],
  ["controls", "not_rendered", f => { f.later.checkVisibility = () => false; }],
  ["labels", "operation_failed", f => { Object.defineProperty(f.later, "innerText", { get: throwPrivate }); }],
  ["labels", "pair_unverified", f => { f.later.innerText = privateDetail; }, { deferLabel: "unrecognized" }],
  ["labels", "pair_unverified", f => { f.enable.textContent = privateDetail; }, { enableLabel: "text_mismatch" }],
  ["labels", "pair_unverified", f => {
    f.later.hasAttribute = key => key === "aria-label";
    f.later.getAttribute = key => key === "aria-label" ? privateDetail : null;
    f.enable.hasAttribute = key => key === "aria-labelledby";
  }, { deferLabel: "aria_mismatch", enableLabel: "indirect_label" }],
  ["hit_test", "empty_bounds", f => { f.later.getBoundingClientRect = () => ({ width: 0, height: 0 }); }],
  ["hit_test", "no_target", f => { f.doc.elementFromPoint = () => null; }],
  ["hit_test", "occluded", f => { f.doc.elementFromPoint = () => f.enable; }],
  ["hit_test", "operation_failed", f => { f.doc.elementFromPoint = throwPrivate; }],
  ["before_click", "detached", f => { f.later.isConnected = false; }],
  ["before_click", "unsafe_context", f => {
    f.doc.elementFromPoint = () => { f.doc.hasFocus = () => true; return f.later; };
  }, { context: "visible_or_focused" }],
  ["before_click", "insufficient_time", f => { f.payload.adapterDelivery.expiresAtMs = 1450; }],
  ["click", "operation_failed", f => { f.later.onClick = throwPrivate; }],
  ["settle", "operation_failed", f => { f.later.onClick = () => {}; f.context.delay = throwPrivate; }],
  ["settle", "unsafe_context", f => { f.later.onClick = () => { f.doc.hasFocus = () => true; }; },
    { context: "visible_or_focused" }],
  ["settle", "unsafe_context", f => { f.later.onClick = () => f.setURL("https://www.instagram.com/direct/"); },
    { context: "route_changed" }],
  ["settle", "dialog_present", f => { f.later.onClick = () => {}; }],
]) {
  test("Instagram reports " + [phase, reason, ...Object.values(fields)].join("/") + " without page data", async () => {
    const f = notificationFixture();
    change(f);
    const { coverage, snapshots } = await f.run();
    const selection = coverage.instagramScrollSelection;
    const clickAttempted = phase === "click" || phase === "settle";
    const wire = JSON.parse(JSON.stringify(selection));
    assert.deepEqual(wire.notificationDiagnostic, { version: 1, phase, reason, clickAttempted, ...fields });
    assert.ok(JSON.stringify(wire.notificationDiagnostic).length <= 160);
    assert.doesNotMatch(JSON.stringify(selection), /private|reader|https:|Not Now|Turn On|Aktifkan/i);
    assert.deepEqual(f.clicks, clickAttempted ? ["Not Now"] : []);
    assert.deepEqual([f.internalWrites, f.writes], [[], []]);
    assert.ok(snapshots[0].blocks.length);
    if (phase === "eligibility") assert.equal(selection.notificationPrompt, undefined);
    else if (reason === "insufficient_time") assert.equal(selection.notificationPrompt, "budget");
    else if (reason === "dialog_present") assert.equal(selection.notificationPrompt, "still_blocked");
    else if (reason === "unsafe_context" && phase !== "before_click") assert.equal(selection.notificationPrompt, "context_changed");
    else assert.equal(selection.notificationPrompt, "unverified");
  });
}

for (const [name, change] of [
  ["shared tab", f => { f.payload.tabAcquisition.ownership = "shared"; }],
  ["same window", f => { f.payload.tabAcquisition.captureVisibilityMode = "same_window"; }],
  ["reused tab", f => { f.payload.tabAcquisition.opened = false; }],
  ["foreground", f => { f.payload.foregroundAuthorized = true; }],
  ["missing lease", f => { f.payload.captureLeaseId = ""; }],
  ["missing mode", f => { f.payload.mode = ""; }],
  ["read only", f => { f.payload.sameTabMutationAllowed = false; }],
  ["detect only", f => { f.payload.pendingContentPolicy = "detect_only"; }],
  ["follow-up", f => { f.payload.acquisitionRound = 2; }],
  ["no time", f => { f.payload.adapterDelivery.expiresAtMs = 1450; }],
  ["quota", f => { f.payload.adapterDelivery.remainingKeys = 1; }],
  ["occluded", f => { f.doc.elementFromPoint = () => f.enable; }],
  ["hidden prompt", f => { f.heading.checkVisibility = () => false; }],
  ["extra dialog", f => mountInstagramDialogs(f, f.dialog, instagramDialog())],
  ["form", f => { f.later.form = {}; }],
  ["misleading label", f => { f.later.innerText = "Turn On"; }],
  ["editable", f => { f.dialog.querySelector = () => ({}); }],
  ["focused after snapshot", f => { f.doc.createTreeWalker = () => {
    f.doc.hasFocus = () => true;
    const nodes = [f.heading.firstChild];
    return { nextNode: () => nodes.shift() };
  }; }],
]) {
  test("Instagram leaves notification prompt alone on " + name, async () => {
    const f = notificationFixture();
    change(f);
    const result = await f.run();
    assert.ok(result.snapshots[0].blocks.length);
    assert.deepEqual([f.clicks, f.internalWrites, f.writes], [[], [], []]);
  });
}

test("Instagram waits only inside the scroll budget for a delayed dismissal", async () => {
  const f = notificationFixture();
  const delay = f.context.delay;
  let waited = 0;
  f.later.onClick = () => {};
  f.context.delay = async ms => {
    await delay(ms);
    if (!f.clicks.length) return;
    waited += ms;
    if (waited === 100) {
      mountInstagramDialogs(f);
      f.context.delay = delay;
    }
  };
  const { coverage } = await f.run();
  assert.equal(waited, 100);
  assert.deepEqual(f.clicks, ["Not Now"]);
  assert.equal(coverage.instagramScroll.verifiedSteps, 2);
});

test("Instagram refuses scroll after a stuck prompt, replacement or focus change", async () => {
  for (const change of [
    () => {}, f => mountInstagramDialogs(f, instagramDialog()),
    f => { mountInstagramDialogs(f); f.main.isConnected = false; },
    f => { mountInstagramDialogs(f); f.doc.hasFocus = () => true; },
    f => { mountInstagramDialogs(f); f.setURL("https://www.instagram.com/direct/"); },
    f => { mountInstagramDialogs(f); f.feed.scrollHeight = f.feed.clientHeight; },
    f => { mountInstagramDialogs(f); f.cards[0].querySelectorAll = () => []; },
  ]) {
    const f = notificationFixture();
    f.later.onClick = () => change(f);
    const { snapshots } = await f.run();
    assert.deepEqual(f.clicks, ["Not Now"]);
    assert.ok(snapshots[0].blocks.length);
    assert.deepEqual([f.internalWrites, f.writes], [[], []]);
  }
});

test("Instagram classifies only bounded dialog evidence and does not expose page strings", async () => {
  for (const [prompt, category] of [
    ["Turn on Notifications?", "notifications"], ["Aktifkan Notifikasi", "notifications"],
    ["Save Your Login Info?", "save_login"], ["Simpan info login Anda?", "save_login"],
    ["Save login info on this browser?", "save_login"], ["Allow the use of cookies from Instagram?", "cookies"],
    ["Open in the Instagram app", "open_app"], ["Not Now", "unknown"],
    ["Private notification preview from @private", "unknown"],
  ]) {
    const f = internalInstagramFixture();
    const button = dialogNode("button", { "aria-label": "private name" }, "Not Now");
    const dialog = dialogNode("div", { role: "dialog", "aria-modal": "true", id: "private" },
      dialogNode("h2", {}, dialogNode("span", {}, prompt)), button,
      dialogNode("p", {}, "https://private.invalid/sensitive"), dialogNode("article", {}, "Turn on notifications"));
    dialogCase(f, dialog, button);
    const { coverage } = await f.run();
    const probe = coverage.instagramScrollSelection.before;
    assert.equal(probe.reason, "dialog");
    assert.equal(probe.dialogOwnsFocus, true);
    assert.equal(probe.dialogDiagnostic.category, category);
    assert.equal(probe.dialogDiagnostic.focus, "button");
    assert.equal(probe.dialogDiagnostic.role, "dialog");
    assert.equal(probe.dialogDiagnostic.box, "in_view");
    assert.equal(probe.dialogDiagnostic.ariaModal, true);
    assert.equal(probe.dialogDiagnostic.buttons, 1);
    assert.equal(JSON.stringify(probe).includes(prompt), false);
    assert.doesNotMatch(JSON.stringify(probe), /private|https:|sensitive|Not Now|caption/);
    assert.deepEqual(f.internalWrites, []);
    assert.deepEqual(f.writes, []);
  }
});

test("Instagram labels a late alert without falling through to window scroll", async () => {
  const f = internalInstagramFixture();
  f.payload.tabAcquisition.captureSurface.windowState = "normal";
  dialogCase(f, dialogNode("div", { role: "alertdialog", "aria-label": "Turn on push notifications" }));
  const { coverage } = await f.run();
  const { before, after } = coverage.instagramScrollSelection;
  assert.equal(before.reason, "unsafe_surface");
  assert.equal(after.reason, "dialog");
  assert.equal(after.dialogDiagnostic.category, "notifications");
  assert.equal(after.dialogDiagnostic.role, "alertdialog");
  assert.equal(after.dialogDiagnostic.focus, "self");
  assert.equal(coverage.performedScrolls, 0);
  assert.deepEqual(f.writes, []);
});

test("Instagram ignores unrelated content, limits reads and preserves a blocking decision on errors", () => {
  for (const [reason, root] of [
    ["conflict", dialogNode("div", {}, "Turn on notifications", "Save your login info?")],
    ["nested", dialogNode("div", {}, dialogNode("div", { role: "dialog" }, "Turn on notifications"),
      dialogNode("div", { "aria-hidden": "true" }, "Save your login info?"),
      dialogNode("div", { contenteditable: "true" }, "Turn on notifications"))],
    ["limit", dialogNode("div", {}, ...Array.from({ length: 200 }, () => dialogNode("span")), "Turn on notifications")],
    ["unavailable", { getAttribute() { throw new Error("private failure"); } }],
  ]) {
    const f = internalInstagramFixture();
    dialogCase(f, root);
    const probe = {};
    assert.equal(f.context.sourceAdapters.get().blocksFeedScroll(probe), true);
    assert.equal(probe.dialogDiagnostic.category, "unknown", reason);
    if (reason === "limit") assert.equal(probe.dialogDiagnostic.limited, true);
    assert.equal(probe.dialogState, "owns_focus_or_feed");
    assert.doesNotMatch(JSON.stringify(probe), /private|notifications|save_login/);
  }
});

test("Instagram rechecks dialog state after the first snapshot before writing to the window", async () => {
  const f = instagramScrollFixture();
  const snapshot = f.context.captureVisibleSnapshot;
  f.context.captureVisibleSnapshot = async (...args) => {
    const result = await snapshot(...args);
    mountInstagramDialogs(f, instagramDialog());
    return result;
  };
  const { coverage } = await f.run();
  assert.equal(coverage.scrollStopReason, "context_changed");
  assert.deepEqual(f.writes, []);
});

test("Instagram cancels a pending window retry if a blocking dialog arrives during settle", async () => {
  const f = instagramScrollFixture();
  f.context.scrollByContext = () => mountInstagramDialogs(f, instagramDialog());
  const { coverage } = await f.run();
  assert.equal(coverage.instagramScroll.outcome, "context_changed");
  assert.deepEqual(f.writes, []);
});

test("Instagram refuses a managed window continuation behind a dialog", async () => {
  const f = instagramScrollFixture();
  mountInstagramDialogs(f, instagramDialog());
  const writes = [];
  f.context.scrollToContext = () => { writes.push("unexpected"); };
  f.payload.acquisitionRound = 2;
  f.payload.continuation = { startScrollY: 350, anchorKeys: ["instagram:p:A"], settleMs: 300 };
  Object.assign(f.payload.adapterDelivery, { seq: 2, priorIdentities: ["instagram:p:A"] });
  await assert.rejects(f.run(), /dialog/);
  assert.deepEqual(writes, []);
});

test("Instagram stops after a window move if a dialog opens, then restores the position", async () => {
  const f = instagramScrollFixture();
  f.context.scrollByContext = (root, y) => {
    f.context.scrollToContext(root, { y });
    mountInstagramDialogs(f, instagramDialog());
  };
  const { coverage, snapshots } = await f.run();
  assert.equal(coverage.scrollStopReason, "context_changed");
  assert.equal(coverage.performedScrolls, 0);
  assert.equal(snapshots.length, 1);
  assert.equal(f.y(), 0);
});

test("Instagram rechecks a hidden dialog on settle and only restores when it opens", async () => {
  const f = internalInstagramFixture();
  const dialog = Object.assign(dialogNode("div", { role: "dialog", "aria-label": "Pesan" }),
    instagramDialog({ display: "none" }));
  mountInstagramDialogs(f, dialog);
  const wait = f.context.delay;
  f.context.delay = async ms => {
    await wait(ms);
    if (f.internalWrites.length) dialog.display = "block";
  };
  const { coverage, snapshots } = await f.run();
  assert.equal(coverage.instagramScroll.verifyReason, "dialog");
  assert.equal(coverage.instagramScroll.dialogDiagnostic.category, "messages");
  assert.equal(coverage.instagramScroll.dialogDiagnostic.basis, "label");
  assert.equal(coverage.performedScrolls, 0);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(f.internalWrites, [498.5, 40]);
  assert.equal(coverage.restored, true);
});

function delayedInstagramFeed(change = () => {}) {
  const f = internalInstagramFixture();
  f.feed.scrollHeight = 917;
  const snapshot = f.context.captureVisibleSnapshot;
  f.context.captureVisibleSnapshot = async (...args) => {
    const result = await snapshot(...args);
    if (f.feed.scrollHeight === 917) {
      f.feed.scrollHeight = 3263;
      change(f);
    }
    return result;
  };
  return f;
}

test("Instagram rechecks late geometry once, keeping the initial post and element offset", async () => {
  const f = delayedInstagramFeed();
  const { coverage, snapshots } = await f.run();
  const { before, after, switchedAfterSnapshot } = coverage.instagramScrollSelection;
  assert.equal(before.reason, "no_scrollable_ancestor");
  assert.equal(after.reason, "selected");
  assert.ok(after.atMs >= before.atMs);
  assert.equal(after.remaining, 2306);
  assert.equal(switchedAfterSnapshot, true);
  assert.equal(snapshots[0].blocks[0].platformId, "instagram:p:A");
  assert.equal(snapshots[1].blocks[1].platformId, "instagram:p:B");
  assert.equal(coverage.instagramScroll.verifiedSteps, 2);
  assert.equal(coverage.frontier.continuationReady, false);
  assert.equal(coverage.frontier.anchorKeys.length, 0);
  assert.equal(coverage.restored, true);
  assert.deepEqual(f.internalWrites, [498.5, 957, 40]);
  assert.deepEqual(f.writes, []);
});

for (const [reason, configure] of [
  ["multiple_roots", f => { Object.assign(f.main, { clientHeight: 900, scrollHeight: 2000 }); }],
  ["root_narrow", f => { f.feed.clientWidth = 250; }],
  ["split_cards", f => {
    f.cards[1].parentElement = f.main;
    f.cards[1].getBoundingClientRect = f.cards[0].getBoundingClientRect;
  }],
  ["dialog", f => { f.context.document.querySelector = s => s === "main" ? f.main : s.includes("dialog") ? {} : null; }],
  ["excluded_panel", f => { f.cards.forEach(card => { card.closest = () => ({}); }); }],
  ["probe_error", f => { f.main.querySelectorAll = () => { throw Error("private fixture detail"); }; }],
  ["visible_or_focused", f => { f.context.document.hasFocus = () => true; }],
  ["budget", f => { f.payload.adapterGrant.browserMs = 250; }],
]) {
  test("Instagram distinguishes a rejected target: " + reason, async () => {
    const f = internalInstagramFixture();
    configure(f);
    const { coverage } = await f.run();
    const diagnostic = coverage.instagramScrollSelection;
    assert.equal(diagnostic.before.reason, reason);
    assert.equal(diagnostic.after.reason, reason === "root_narrow" ? reason : "not_retryable");
    assert.doesNotMatch(JSON.stringify(diagnostic), /private fixture|https:|instagram:p:|caption/);
    assert.deepEqual(f.internalWrites, []);
  });
}

for (const [reason, change] of [
  ["feed_replaced", f => { f.context.document.scrollingElement = { ...f.root }; }],
  ["visible_or_focused", f => { f.context.document.hasFocus = () => true; }],
  ["not_home", f => f.setURL("https://www.instagram.com/explore/")],
  ["budget", f => { f.context.Date.now = () => 18800; }],
  ["quota", f => { f.payload.adapterDelivery.remainingKeys = 1; }],
  ["probe_error", f => { f.main.querySelectorAll = () => { throw Error("sensitive"); }; }],
]) {
  test("Instagram late selection respects " + reason, async () => {
    const f = delayedInstagramFeed(change);
    const { coverage } = await f.run();
    assert.equal(coverage.instagramScrollSelection.after.reason, reason);
    assert.deepEqual(f.internalWrites, []);
    assert.doesNotMatch(JSON.stringify(coverage.instagramScrollSelection), /sensitive/);
  });
}

test("Instagram can switch from a scrollable document to a new feed range", async () => {
  const f = delayedInstagramFeed(f => { f.root.scrollHeight = 917; });
  f.root.scrollHeight = 1200;
  const { coverage } = await f.run();
  assert.equal(coverage.instagramScrollSelection.before.reason, "document_scrollable");
  assert.equal(coverage.instagramScrollSelection.before.documentRange, 283);
  assert.equal(coverage.instagramScrollSelection.after.documentRange, 0);
  assert.equal(coverage.instagramScroll.verifiedSteps, 2);
});

test("Instagram separates a scroll write error from a selection error", async () => {
  const f = internalInstagramFixture();
  f.feed.scrollTo = () => { throw Error("private fixture detail"); };
  const { coverage } = await f.run();
  assert.equal(coverage.instagramScrollSelection.after.reason, "selected");
  assert.equal(coverage.instagramScroll.errorPhase, "advance");
  assert.doesNotMatch(JSON.stringify(coverage.instagramScroll), /private fixture/);
});

test("Instagram refuses a late root when the captured anchor has changed", async () => {
  const f = delayedInstagramFeed(f => { f.cards[0].querySelectorAll = () => [{ href: "https://www.instagram.com/p/Z/" }]; });
  const { coverage } = await f.run();
  assert.equal(coverage.instagramScrollSelection.after.reason, "selected");
  assert.equal(coverage.instagramScroll.outcome, "anchor_missing");
  assert.deepEqual(f.internalWrites, []);
});

test("Instagram v185 geometry: scroll only the verified feed and restore its nonzero offset", async () => {
  const f = internalInstagramFixture();
  const obs = await f.run();
  const { coverage: v } = obs;
  assert.equal(v.instagramScroll.remaining, 2306);
  assert.equal(v.instagramScrollSelection.before.reason, "selected");
  assert.equal(v.instagramScrollSelection.after.reason, "selected");
  assert.equal(v.instagramScroll.verifiedSteps, 2);
  assert.equal(v.scrollContainer, "instagram_feed");
  assert.equal(v.discoveredKeys, 2);
  assert.equal(obs.snapshots[1].blocks[1].platformId, "instagram:p:B");
  assert.equal(v.frontier.continuationReady, false);
  assert.equal(v.frontier.anchorKeys.length, 0);
  assert.equal(v.frontier.scrollY, 0);
  assert.equal(v.restored, true);
  assert.equal(f.feed.scrollTop, 40);
  assert.deepEqual(f.internalWrites, [498.5, 957, 40]);
  assert.deepEqual(f.writes, []);
  assert.equal(f.y(), 0);
});

for (const [name, configure] of [
  ["carousel or dialog", f => { f.cards[0].closest = () => ({}); }],
  ["ambiguous ancestors", f => { Object.assign(f.main, { clientHeight: 900, scrollHeight: 2000 }); }],
  ["short panel", f => { f.feed.clientHeight = 250; }],
  ["missing identity", f => { f.cards[0].querySelectorAll = () => []; }],
  ["wrong captured post", f => { f.cards[0].id = "other"; }],
  ["shared surface", f => { f.payload.tabAcquisition.ownership = "shared"; }],
  ["late deadline", f => { f.payload.adapterGrant.browserMs = 250; }],
  ["no slots after first snapshot", f => { f.payload.adapterDelivery.remainingKeys = 1; }],
  ["disabled", f => { f.context.capturePolicy = { ...f.context.capturePolicy, instagramInternalScroll: false }; }],
]) {
  test("Instagram leaves internal feed untouched: " + name, async () => {
    const f = internalInstagramFixture();
    configure(f);
    await f.run();
    assert.deepEqual(f.internalWrites, []);
    assert.equal(f.feed.scrollTop, 40);
  });
}

for (const [outcome, change] of [
  ["anchor_mismatch", f => { f.cards[0].getBoundingClientRect = () => ({ top: 0 }); }],
  ["context_changed", f => { f.setURL("https://www.instagram.com/explore/"); }],
  ["context_changed", f => { f.context.document.hasFocus = () => true; }],
  ["no_movement", f => { f.feed.scrollTop = 40; }],
  ["budget", f => { f.context.Date.now = () => 30000; }],
]) {
  test("Instagram rejects unverified internal progress and restores: " + outcome, async () => {
    const f = internalInstagramFixture();
    const wait = f.context.delay;
    f.context.delay = async ms => {
      await wait(ms);
      if (f.internalWrites.length === 1) change(f);
    };
    const { coverage, snapshots } = await f.run();
    assert.equal(coverage.instagramScroll.outcome, outcome);
    assert.equal(snapshots.length, 1);
    assert.equal(coverage.performedScrolls, 0);
    assert.deepEqual(f.internalWrites, [498.5, 40]);
    assert.equal(coverage.restored, true);
  });
}

test("Instagram internal scroll stops at the key quota even with steps remaining", async () => {
  const f = internalInstagramFixture();
  f.payload.adapterDelivery.remainingKeys = 2;
  const obs = await f.run();
  assert.deepEqual(f.internalWrites, [498.5, 40]);
  assert.equal(obs.coverage.scrollStopReason, "adapter_exhausted");
  assert.equal(obs.coverage.discoveredKeys, 2);
  assert.equal(adapterDeliveryFrame(f.payload, obs, 1200, 5000).stop, "exhausted");
});

test("Instagram internal scroll reports failed restoration without moving the window", async () => {
  const f = internalInstagramFixture();
  const scroll = f.feed.scrollTo.bind(f.feed);
  f.feed.scrollTo = options => { if (options.top !== 40) scroll(options); };
  const { coverage } = await f.run();
  assert.equal(coverage.restored, false);
  assert.equal(coverage.restoreAttempted, true);
  assert.deepEqual(f.writes, []);
});

test("Instagram internal scroll restores after an extraction exception", async () => {
  const f = internalInstagramFixture();
  const snapshot = f.context.captureVisibleSnapshot;
  f.context.captureVisibleSnapshot = async (...args) => {
    if (f.feed.scrollTop !== 40) throw new Error("fixture extraction failure");
    return snapshot(...args);
  };
  await assert.rejects(f.run(), /fixture extraction failure/);
  assert.deepEqual(f.internalWrites, [498.5, 40]);
});

test("Instagram retries one failed window scroll, admits the next post and restores instantly", async () => {
  const f = instagramScrollFixture();
  const { coverage, snapshots } = await f.run();
  assert.equal(coverage.instagramScroll.outcome, "recovered");
  assert.equal(coverage.instagramScroll.remaining, 800);
  assert.equal(coverage.instagramScroll.beforeSettleDelta, 0);
  assert.equal(coverage.instagramScroll.initialDelta, 0);
  assert.equal(coverage.instagramScroll.delta, 450);
  assert.equal(coverage.performedScrolls, 1);
  assert.equal(coverage.discoveredKeys, 2);
  assert.equal(snapshots[1].blocks[0].platformId, "instagram:p:B");
  assert.deepEqual(f.writes, [450, 0]);
  assert.equal(coverage.restored, true);
  assert.equal(f.y(), 0);
});

for (const [name, configure, expected] of [
  ["no range", f => { f.root.scrollHeight = 600; }, "no_range"],
  ["nested feed", f => { f.root.scrollHeight = 600; Object.assign(f.main,
    { clientHeight: 300, scrollHeight: 600, scrollTop: 0 }); }, "nested_scroll"],
  ["focus acquired", f => { f.context.document.hasFocus = () => true; }, "context_changed"],
  ["route changed", f => { f.context.scrollByContext = () => f.setURL("https://www.instagram.com/explore/"); }, "context_changed"],
  ["window restored", f => { f.payload.tabAcquisition.captureSurface.windowState = "normal"; }, "context_changed"],
  ["shared tab", f => { f.payload.tabAcquisition.ownership = "shared"; }, undefined],
  ["post target", f => { f.payload.targetUrl = "https://www.instagram.com/p/A/"; }, undefined],
  ["quota full", f => { f.payload.adapterDelivery.remainingKeys = 1; }, undefined],
  ["browser allowance", f => { f.payload.adapterGrant.browserMs = 400; }, "budget"],
  ["delivery allowance", f => { f.payload.adapterDelivery.expiresAtMs = 1400; }, "budget"],
  ["disabled", f => { f.context.capturePolicy = { ...f.context.capturePolicy, instagramScrollRecovery: false }; }, "disabled"],
  ["ordinary scroll", f => { f.context.scrollByContext = (root, y) => f.context.scrollToContext(root, { y }); }, "moved"],
]) {
  test("Instagram skips recovery for " + name, async () => {
    const f = instagramScrollFixture();
    configure(f);
    const { coverage } = await f.run();
    assert.equal(coverage.instagramScroll?.outcome, expected);
    assert.deepEqual(f.writes, []);
    assert.equal(f.y(), 0);
  });
}

for (const outcome of ["stalled", "context_changed", "budget"]) {
  test("Instagram keeps the original snapshot and restores after retry: " + outcome, async () => {
    const f = instagramScrollFixture();
    const delay = f.context.delay;
    f.context.delay = async ms => {
      await delay(ms);
      if (f.writes.length !== 1) return;
      if (outcome === "stalled") f.context.scrollToContext(f.context.window, { y: 0 });
      if (outcome === "context_changed") f.context.document.hasFocus = () => true;
      if (outcome === "budget") await delay(20000);
    };
    const { coverage, snapshots } = await f.run();
    assert.equal(coverage.instagramScroll.outcome, outcome);
    assert.equal(snapshots.length, 1);
    assert.equal(coverage.performedScrolls, 0);
    assert.deepEqual(f.writes, [450, 0]);
    assert.equal(f.y(), 0);
  });
}

test("Instagram advances only toward a distinct mounted post before restoring scroll", async () => {
  const f = fixture();
  f.setURL("https://www.instagram.com/");
  f.context.document.querySelector = () => null;
  let adapter;
  f.context.AkuSourceAdapters = { register(a) { adapter = a; } };
  vm.runInContext(read("adapters/instagram-adapter.js"), f.context);
  f.context.sourceAdapters.get = () => adapter;
  f.context.qualityPolicy.summarize = () => ({ verdict: "complete" });
  f.context.scrollNextEligibleCandidateIntoView = () => false;
  f.setRoot({ getBoundingClientRect: () => ({ bottom: 600 }) });
  let target = "C";
  f.context.discoverSourceCandidates = () => ({ candidates: [{
    getBoundingClientRect: () => ({ top: 640, width: 400, height: 520 }),
    querySelectorAll: () => [{ href: "https://www.instagram.com/reel/" + target + "/" }],
  }] });
  const payload = { ...f.payload, source: "instagram", acquisitionRound: 1, continuation: null,
    adapterGrant: { ...f.payload.adapterGrant, source: "instagram", browserMs: 18000 },
    adapterDelivery: { ...f.payload.adapterDelivery, usedMs: 0, usedKeys: 0, final: false } };
  const post = code => ({ platformId: "instagram:p:" + code, text: "caption" });
  const first = () => f.follow(y => [post(y ? "B" : "A")], payload);
  const stop = obs => adapterDeliveryFrame(payload, obs, 1200, 5000).stop;
  const obs = await first();
  assert.equal(stop(obs), "progress");
  assert.equal(f.y(), 0);
  target = "A";
  assert.equal(stop(await first()), "no_gain");
  target = "B";
  const repeated = await first();
  assert.equal(stop(repeated), "no_gain");
  assert.equal(repeated.coverage.frontier.instagramLateMount.requestedMs, 120);
  assert.equal(repeated.coverage.frontier.instagramLateMount.found, false);
  const sleep = f.context.delay;
  f.context.document.querySelector = () => ({});
  f.context.delay = async ms => { await sleep(ms); if (ms === 350) target = "C"; };
  const late = await first();
  assert.equal(stop(late), "progress");
  assert.equal(late.coverage.frontier.instagramLateMount.elapsedMs, 350);
  assert.equal(late.coverage.frontier.instagramLateMount.found, true);
  assert.equal(f.y(), 0);
  const { scrollY, anchorKeys } = obs.coverage.frontier;
  payload.continuation = { startScrollY: scrollY, anchorKeys, settleMs: 900 };
  payload.acquisitionRound = 2;
  Object.assign(payload.adapterDelivery, { stream: true, seq: 2, usedKeys: 2, usedMs: 1200,
    remainingKeys: 6, priorIdentities: ["instagram:p:A", "instagram:p:B"] });
  const next = await f.follow(y => [post(y === scrollY ? "B" : "C")], payload);
  assert.equal(next.coverage.continuationAnchorMatched, true);
  assert.equal(next.coverage.discoveredKeys, 1);
  assert.equal(stop(next), "no_gain");
  await assert.rejects(f.follow(() => [post("D")], payload), /frontier/);
  payload.adapterDelivery.remainingKeys = 1;
  const full = await f.follow(() => [post("B"), post("C"), post("D")], payload);
  assert.equal(full.snapshots[0].blocks.length, 2);
  assert.equal(stop(full), "exhausted");
});

function xFixture() {
  const f = fixture();
  f.setURL("https://x.com/home");
  f.context.capturePrimitives = { xReplySnapshotOwners: () => [] };
  f.context.qualityPolicy.summarize = () => ({ verdict: "complete" });
  f.payload.source = "x";
  Object.assign(f.payload.adapterGrant, { source: "x", browserMs: 18000 });
  Object.assign(f.payload.adapterDelivery, { usedMs: 0, usedKeys: 0, final: false });
  return f;
}

test("X stream verifies each overlap, carries time and stops on a repeated frontier", async () => {
  const f = xFixture();
  const posts = [1, 2, 3].map(id => ({ platformId: "x:status:" + id, text: "identical wording" }));
  let cursor = null;
  for (let seq = 1; seq <= 3; seq++) {
    const usedKeys = seq === 1 ? 0 : seq;
    const payload = { ...f.payload, acquisitionRound: seq, continuation: cursor,
      adapterDelivery: { ...f.payload.adapterDelivery, seq, stream: seq > 1, usedMs: (seq - 1) * 1000,
        usedKeys, remainingKeys: 8 - usedKeys, priorIdentities: posts.slice(0, usedKeys).map(p => p.platformId) } };
    const obs = await f.follow(y => y === (cursor?.startScrollY ?? 0) ?
      [posts[seq - 1]] : [posts[seq % 3]], payload);
    assert.equal(obs.coverage.discoveredKeys, [2, 1, 0][seq - 1]);
    assert.equal(obs.coverage.acquisitionRound, seq);
    if (seq > 1) assert.equal(obs.coverage.continuationAnchorMatched, true);
    assert.equal(obs.coverage.linkedInContinuation, undefined);
    assert.equal(f.y(), 0);
    const frame = adapterDeliveryFrame(payload, obs, 1000, 5000);
    assert.deepEqual(frame, { version: 2, grantId: "grant", seq, browserMs: seq * 1000,
      stream: true, stop: seq === 3 ? "no_gain" : "progress" });
    const { scrollY, anchorKeys } = obs.coverage.frontier;
    cursor = { startScrollY: scrollY, anchorKeys, settleMs: 900 };
    obs.coverage.captureQuality.verdict = "partial";
    assert.equal(adapterDeliveryFrame(payload, obs, 1000, 5000).stop, "no_gain");
  }
});

function xContinuationFixture() {
  const f = xFixture();
  const { context } = f;
  Object.assign(context.window, { innerHeight: 800, innerWidth: 1100 });
  context.viewportHeight = () => 800;
  f.setRoot(context.window);
  vm.runInContext(read("capture-primitives.js"), context);
  context.AkuCapturePrimitives = { ...context.AkuCapturePrimitives, xQuotedPostRoot: () => null };
  context.AkuXDOMShadow = { resolveIdentity: node => ({ status: node.status ?? "identified", permalink: node.url }) };
  let adapter;
  context.AkuSourceAdapters = { register(a) { adapter = a; }, get: () => adapter };
  vm.runInContext(read("adapters/x-adapter.js"), context);
  context.sourceAdapters.get = () => adapter;
  const post = id => ({ platformId: "x:status:" + id });
  const node = (id, top, extra = {}) => ({
    isConnected: true, url: "https://x.com/example/status/" + id, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top, bottom: top + 160, height: 160, left: 0, right: 500, width: 500 }), ...extra,
  });
  const anchor = node(10001, 40);
  const far = node(10002, 1350);
  const payload = {
    mode: "catch_up", scrolls: 2, scrollFraction: 0.5,
    tabAcquisition: { ownership: "managed", opened: false, recoveryCount: 0, captureSurface: {
      windowFocused: false, available: true, tabActive: true, tabDiscarded: false, tabStatus: "complete",
    } },
    continuation: { startScrollY: 800, anchorKeys: [post(10001).platformId], settleMs: 900 },
    adapterDelivery: { ...f.payload.adapterDelivery, seq: 2, stream: true, usedKeys: 1,
      remainingKeys: 7, usedMs: 1000, priorIdentities: [post(10001).platformId] },
  };
  function run(nodes = [anchor, far], overrides = {}, visible = y => y < 1600 ? [post(10001)] : [post(10002)]) {
    context.discoverSourceCandidates = () => ({ candidates: nodes });
    return f.follow(visible, { ...payload, ...overrides });
  }
  return { ...f, run, node, anchor, far, payload, post };
}

test("X2 advances one viewport only at the repeated first overlap and restores the original position", async () => {
  const f = xContinuationFixture();
  const { coverage: c } = await f.run();
  assert.equal(c.xContinuationStep, "one_viewport");
  assert.deepEqual([...c.scrollDeltas], [800, 400]);
  assert.equal(c.continuationAnchorMatched, true);
  assert.equal(c.discoveredKeys, 1);
  assert.equal(c.frontier.scrollY, 2000);
  assert.equal(f.y(), 0);
  assert.equal(c.restored, true);
  const one = await f.run(undefined, { adapterDelivery: { ...f.payload.adapterDelivery, remainingKeys: 1 } });
  assert.deepEqual([...one.coverage.scrollDeltas], [800]);
  assert.equal(one.coverage.scrollStopReason, "adapter_exhausted");
  assert.equal(f.y(), 0);
});

test("X2 keeps the normal step for closer candidates, stale ownership and incomplete layout", async () => {
  const f = xContinuationFixture();
  const { anchor, node, far } = f;
  const ad = node(10003, 1400, { querySelectorAll(selector) {
    const link = { matches: () => true, getClientRects: () => [1], closest: () => this,
      href: "https://x.com/example", innerText: "Ad" };
    return selector.includes("caret") ? [{ closest: () => this, previousElementSibling: link }] : [];
  } });
  for (const nodes of [[anchor], [far], [anchor, far, node(10003, 1170)], [anchor, node(10003, 1600)],
    [anchor, far, node(10003, 901, { status: "conflicting" })], [anchor, { ...far, isConnected: false }],
    [anchor, ad], [anchor, far, far], [anchor, far, node(10004, NaN)],
    [anchor, far, { ...anchor, getBoundingClientRect() { throw Error("stale"); } }],
    [anchor, ...Array(64).fill(far)]]) {
    const run = xContinuationFixture();
    const { coverage } = await run.run(nodes);
    assert.deepEqual([...coverage.scrollDeltas], [400, 400]);
    assert.equal(run.y(), 0);
  }
  for (const override of [{ tabAcquisition: { ownership: "shared" } }, { sourceFreshness: { pendingContentDetected: true } },
    { tabAcquisition: { ...f.payload.tabAcquisition, recoveryCount: 1 } },
    { tabAcquisition: { ...f.payload.tabAcquisition, opened: undefined } },
    ...[{ available: false }, { windowFocused: true }, { tabActive: false }, { tabDiscarded: true },
      { tabStatus: "loading" }].map(change => ({ tabAcquisition: { ...f.payload.tabAcquisition,
        captureSurface: { ...f.payload.tabAcquisition.captureSurface, ...change } } })),
    { foregroundAuthorized: true }, { acquisitionRound: 3, adapterDelivery: { ...f.payload.adapterDelivery, seq: 3 } }]) {
    const { coverage } = await xContinuationFixture().run(undefined, override);
    assert.equal(coverage.xContinuationStep, undefined);
    assert.deepEqual([...coverage.scrollDeltas], [400, 400]);
  }
  const fresh = await f.run(undefined, {}, () => [f.post(10001), f.post(10003)]);
  assert.deepEqual([...fresh.coverage.scrollDeltas], [400, 400]);
  await assert.rejects(f.run(undefined, {}, () => [f.post(10003)]), /frontier/);
  assert.equal(f.y(), 0);
  f.setURL("https://x.com/example/status/10001");
  assert.deepEqual([...(await f.run()).coverage.scrollDeltas], [400, 400]);
});

test("X2 respects the lease deadline even if the live layout check consumes the remaining time", async () => {
  const f = xContinuationFixture();
  const slow = { ...f.far, getBoundingClientRect() {
    f.context.delay(18000);
    return f.far.getBoundingClientRect();
  } };
  const { coverage } = await f.run([f.anchor, slow]);
  assert.equal(coverage.scrollStopReason, "deadline");
  assert.equal(coverage.performedScrolls, 0);
  assert.equal(f.y(), 0);
});

test("X3 keeps the original end position when hydration empties the first snapshot", async () => {
  const f = xContinuationFixture();
  f.context.window.innerHeight = 917;
  f.context.viewportHeight = () => 917;
  f.context.scrollToContext(null, { y: 755 });
  const { coverage } = await f.run(undefined, {
    acquisitionRound: 1, continuation: null, adapterDelivery: { ...f.payload.adapterDelivery, seq: 1, stream: false },
    tabAcquisition: { ...f.payload.tabAcquisition, opened: true },
    sourceReadiness: { candidateScroll: { reserved: true, outcome: "requested",
      targetTopPx: 1213, viewportHeightPx: 917, distancePx: 755, leadInPx: 434 } },
  }, y => y === 755 ? [] : [f.post(10002)]);
  assert.equal(coverage.requestedScrolls, 1);
  assert.deepEqual([...coverage.scrollDeltas], [893]);
  assert.equal(coverage.discoveredKeys, 1);
  assert.equal(f.y(), 755);
});

test("X3 spends the saved distance once and only from the confirmed landing point", async () => {
  const f = xContinuationFixture();
  const candidateScroll = { reserved: true, outcome: "requested", targetTopPx: 1400, viewportHeightPx: 800,
    distancePx: 1000, leadInPx: 376 };
  f.context.scrollToContext(null, { y: 1000 });
  for (const [changes, expected] of [[{}, 776], [{ distancePx: 1001 }, 400], [{ targetTopPx: undefined }, 400],
    [{ leadInPx: 401 }, 400], [{ outcome: "unconfirmed" }, 400], [{ viewportHeightPx: 900 }, 400]]) {
    const { coverage } = await f.run(undefined, {
      acquisitionRound: 1, continuation: null, adapterDelivery: { ...f.payload.adapterDelivery, seq: 1, stream: false },
      tabAcquisition: { ...f.payload.tabAcquisition, opened: true },
      sourceReadiness: { candidateScroll: { ...candidateScroll, ...changes } },
    });
    assert.equal(coverage.requestedScrolls, 1);
    assert.deepEqual([...coverage.scrollDeltas], [expected]);
    assert.equal(coverage.frontier.scrollY, 1000 + expected);
    assert.equal(f.y(), 1000);
  }
});

test("F4: X can continue beyond a repeated card only with a reachable new identity", async () => {
  const f = xFixture();
  const { context, payload } = f;
  vm.runInContext(read("capture-primitives.js"), context);
  context.AkuCapturePrimitives = { ...context.AkuCapturePrimitives,
    xQuotedPostRoot: () => null, xWrappedPostPermalink: n => n.url };
  context.window.innerHeight = 900;
  let adapter;
  context.AkuSourceAdapters = { register(a) { adapter = a; } };
  vm.runInContext(read("adapters/x-adapter.js"), context);
  context.sourceAdapters.get = () => adapter;
  f.setRoot({ contains: () => true, getBoundingClientRect: () => ({ bottom: 600 }) });
  let target = "2", top = 650, ad = false, stale = false;
  let latest;
  context.discoverSourceCandidates = () => ({ candidates: [{
    url: "https://x.com/example/status/" + target, isConnected: true,
    querySelectorAll(selector) {
      if (stale) throw new Error("DOM replaced");
      if (!ad || !selector.includes("caret")) return [];
      const link = { matches: () => true, getClientRects: () => [1], closest: () => this,
        href: "https://x.com/example", innerText: "Ad" };
      return [{ closest: () => this, previousElementSibling: link }];
    },
    getBoundingClientRect: () => ({ top, width: 300, height: 200 }),
  }] });
  async function capture() {
    const obs = await f.follow(() => [{ platformId: "x:status:1" }], { ...payload,
      acquisitionRound: 1, continuation: null });
    assert.equal(f.y(), 0);
    assert.equal(obs.coverage.frontier.newCandidateCount, payload.adapterDelivery.remainingKeys === 1 ? 1 : 0);
    assert.equal(obs.coverage.discoveredKeys, 1);
    latest = obs;
    return adapterDeliveryFrame(payload, obs, 1000, 5000).stop;
  }
  const enabled = context.capturePolicy;
  context.capturePolicy = { ...enabled, xUnseenAhead: false };
  assert.equal(await capture(), "no_gain");
  context.capturePolicy = enabled;
  assert.equal(await capture(), "progress");
  assert.equal(latest.coverage.frontier.unseenAhead, true);
  assert.equal(adapterDeliveryFrame(payload, latest, 18000, 5000).stop, "exhausted");
  assert.equal(adapterDeliveryFrame(payload, latest, 1000, 20000).stop, "exhausted");
  const { scrollY, anchorKeys } = latest.coverage.frontier;
  for (const id of ["2", "3"]) {
    target = id;
    const fresh = await f.follow(y => [{ platformId: y >= scrollY ? "x:status:2" : "x:status:1" }],
      { ...payload, acquisitionRound: 1, continuation: null });
    assert.equal(fresh.coverage.frontier.newCandidateCount, 1);
    assert.equal(fresh.coverage.frontier.unseenAhead, id === "3");
    assert.equal(adapterDeliveryFrame(payload, fresh, 1000, 5000).stop, "progress");
    assert.equal(f.y(), 0);
  }
  target = "2";
  const followUp = { ...payload, acquisitionRound: 2,
    continuation: { startScrollY: scrollY, anchorKeys, settleMs: 900 },
    adapterDelivery: { ...payload.adapterDelivery, seq: 2, stream: true, usedKeys: 1,
      remainingKeys: 7, usedMs: 1000, priorIdentities: ["x:status:1"] } };
  for (const mounted of [true, false]) {
    const next = await f.follow(y => [{ platformId: mounted && y > scrollY ? "x:status:2" : "x:status:1" }], followUp);
    assert.equal(next.coverage.continuationAnchorMatched, true);
    assert.equal(next.coverage.discoveredKeys, mounted ? 1 : 0);
    assert.equal(adapterDeliveryFrame(followUp, next, 1000, 5000).stop, mounted ? "progress" : "no_gain");
    assert.equal(f.y(), 0);
  }
  payload.adapterDelivery.remainingKeys = 1;
  assert.equal(await capture(), "exhausted");
  payload.adapterDelivery.remainingKeys = 8;
  ad = true;
  assert.equal(await capture(), "no_gain");
  assert.equal(latest.coverage.frontier.unseenAhead, false);
  ad = false;
  stale = true;
  assert.equal(await capture(), "no_gain");
  assert.equal(latest.coverage.frontier.unseenAhead, undefined);
  stale = false;
  f.setURL("https://x.com/example/status/1");
  assert.equal(await capture(), "no_gain");
  f.setURL("https://x.com/home");
  target = "1";
  assert.equal(await capture(), "no_gain");
  target = "3";
  top = 2000;
  assert.equal(await capture(), "no_gain");
  top = 650;
  context.qualityPolicy.summarize = () => ({ verdict: "partial" });
  assert.equal(await capture(), "no_gain");
});

test("X stream enforces remaining slots, anchor continuity and deadline", async () => {
  const f = xFixture();
  const payload = { ...f.payload, acquisitionRound: 3,
    continuation: { startScrollY: 0, anchorKeys: ["x:status:1"], settleMs: 900 },
    adapterDelivery: { ...f.payload.adapterDelivery, seq: 3, stream: true,
      priorIdentities: ["https://x.com/a/status/1"], usedKeys: 7, remainingKeys: 1 } };
  const posts = [1, 2, 3].map(id => ({ platformId: "x:status:" + id, text: "post" }));
  const obs = await f.follow(() => posts, payload);
  assert.equal(obs.snapshots[0].blocks.length, 2);
  assert.equal(obs.coverage.discoveredKeys, 1);
  assert.equal(adapterDeliveryFrame(payload, obs, 1000, 5000).stop, "exhausted");
  await assert.rejects(f.follow(() => posts.slice(1), payload), /frontier/);
  await assert.rejects(f.follow(() => posts, { ...payload, continuation: null }), /continuation/);
  payload.adapterDelivery.expiresAtMs = 2000;
  await assert.rejects(f.follow(() => posts, payload), /allowance/);
});

test("strategy decisions cannot extend scroll permission or bypass cancellation", async () => {
  for (const [action, reason] of [["stop", "source_stop"], ["partial", "source_partial"], ["click", "action_denied"],
    ["continue", "budget_exhausted"], ["cancel", "cancelled"]]) {
    const f = fixture();
    const signal = { aborted: false };
    f.context.sourceAdapters.get = () => ({
      nextCaptureStep(facts) {
        assert.ok(Object.isFrozen(facts));
        if (action === "cancel") signal.aborted = true;
        return action;
      },
    });
    const result = await f.context.collectBoundedObservation({ ...f.payload, signal });
    assert.equal(result.coverage.scrollStopReason, reason);
    assert.equal(result.coverage.performedScrolls, action === "continue" ? 1 : 0);
    assert.equal(result.snapshots[0].blocks.length, 1);
    assert.equal(f.y(), 0);
  }
  const f = fixture();
  assert.equal(f.context.captureStepStop({ nextCaptureStep: () => "continue" }, {}, 1000), "deadline");
});
