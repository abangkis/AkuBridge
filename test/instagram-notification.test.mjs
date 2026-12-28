import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { recoverSourceFreshness } from "../source-freshness-recovery.js";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const script = read("diagnostics/instagram-notification.js");
const privateText = "private @example https://example.invalid/";

function fixture() {
  let time = 0;
  const context = vm.createContext({
    performance: { now: () => time },
    getComputedStyle(el) {
      if (el.fail) throw Error(privateText);
      return { visibility: "visible", display: "block", opacity: "1", ...el.style };
    },
  });
  vm.runInContext(script, context);
  const api = context.AkuInstagramNotification;
  const wrap = parentElement => ({ parentElement, style: {}, getAnimations: () => [], checkVisibility: () => true });
  const dialog = wrap(null), outer = wrap(dialog), inner = wrap(outer);
  const target = { dialog, text: { data: privateText, parentElement: inner } };
  const effect = { effect: { target: outer }, playState: "running", currentTime: 0, id: privateText };
  outer.getAnimations = () => [effect];
  const sampler = api.createSampler(() => target.missing ? null : target, () => null);
  let index = 0;
  return {
    target, outer, inner, effect, wrap, sampler,
    obstruction: () => api.obstruction(target.text, dialog),
    sample() { sampler.observe({ start: 1, index: ++index }); time += 250; },
    finish() {
      const json = JSON.stringify(sampler.finish(1, index, true));
      assert.doesNotMatch(json, /private|example|https|currentTime|parentElement|target/);
      assert.ok(json.length < 300);
      return JSON.parse(json);
    },
  };
}

test("diagnosis stays between prompt and dialog and stops at a bounded depth", () => {
  const f = fixture();
  f.target.dialog.parentElement = { fail: true };
  assert.equal(f.obstruction().reason, "unexplained");
  f.outer.style.display = "none";
  assert.equal(f.obstruction().reason, "display_none");
  f.inner.style.visibility = "hidden";
  assert.equal(f.obstruction().reason, "visibility_hidden");
  f.inner.fail = true;
  assert.equal(f.obstruction().reason, "unavailable");
  for (let i = 0; i < 16; i++) f.target.text.parentElement = f.wrap(f.target.text.parentElement);
  assert.equal(f.obstruction().reason, "path_incomplete");
});

test("the same animation can move while opacity rises and falls", () => {
  const f = fixture();
  for (const opacity of ["0", "0.2", "0.8", "0.4"]) {
    f.outer.style.opacity = opacity;
    f.effect.currentTime += 120;
    f.sample();
  }
  const report = f.finish();
  assert.equal(report.comparison, "changed");
  assert.equal(report.first, "transparent");
  assert.equal(report.last, "rendered");
  assert.equal(report.opacity, "varied");
  assert.equal(report.clock, "moved");
});

for (const [name, configure, state, clock] of [
  ["paused", f => { f.effect.playState = "paused"; }, "paused", "unchanged"],
  ["running at the same time", () => {}, "running", "unchanged"],
  ["pending without a clock", f => { f.effect.pending = true; f.effect.currentTime = null; }, "pending", "unknown"],
  ["unrelated", f => { f.effect.effect.target = f.inner; }, "none", "unknown"],
  ["replaced", f => { f.outer.getAnimations = () => [{ ...f.effect }]; }, "running", "unknown"],
  ["unsupported", f => { f.outer.getAnimations = undefined; }, "unavailable", "unknown"],
  ["throwing", f => { f.outer.getAnimations = () => { throw Error(privateText); }; }, "unavailable", "unknown"],
  ["over limit", f => { f.outer.getAnimations = () => Array(9).fill(f.effect); }, "unavailable", "unknown"],
]) {
  test("animation evidence: " + name, () => {
    const f = fixture();
    configure(f);
    f.sample();
    f.outer.style.opacity = "0";
    const report = f.finish();
    assert.equal(report.lastAnimation, state);
    assert.equal(report.clock, clock);
    assert.equal(report.opacity, "decreased");
  });
}

for (const [name, change, expected] of [
  ["new dialog", f => { f.target.dialog = f.outer.parentElement = f.wrap(null); }, "interrupted"],
  ["new wrapper", f => { f.inner.parentElement = f.wrap(f.target.dialog); }, "interrupted"],
  ["new text node", f => { f.target.text = { ...f.target.text }; }, "interrupted"],
  ["missing then back", f => { f.target.missing = true; f.sample(); f.target.missing = false; }, "interrupted"],
  ["unreadable", f => { f.inner.fail = true; }, "incomplete"],
  ["too many probes", f => { for (let i = 0; i < 8; i++) f.sample(); }, "incomplete"],
]) {
  test("never infer changes across " + name, () => {
    const f = fixture();
    f.sample();
    change(f);
    const report = f.finish();
    assert.equal(report.comparison, expected);
    assert.equal(report.opacity, undefined);
    assert.equal(report.clock, undefined);
  });
}

test("an animation retargeted to another ancestor has no comparable clock", () => {
  const f = fixture();
  f.sample();
  f.effect.currentTime = 100;
  f.effect.effect.target = f.inner;
  f.inner.getAnimations = () => [f.effect];
  assert.equal(f.finish().clock, "unknown");
});

test("late or missing popup, stale commands and gaps do not produce a comparison", () => {
  const f = fixture();
  f.target.missing = true;
  f.sample();
  f.target.missing = false;
  assert.equal(f.finish().comparison, "insufficient");
  f.sampler.observe({ start: 8, index: 1 });
  assert.equal(f.sampler.finish(7, 1, true), undefined);
  f.sampler.observe({ start: 8, index: 3 });
  assert.equal(f.sampler.finish(8, 3, true).comparison, "incomplete");
  f.sampler.observe({ start: 9, index: 1 });
  assert.equal(f.sampler.finish(9, 1, false).comparison, "interrupted");
  f.target.missing = true;
  f.sampler.observe({ start: 10, index: 1 });
  assert.equal(f.sampler.finish(10, 1, false), undefined);
});

// Use the real worker -> content message route and recovery clock. Only the
// browser surface and feed are synthetic. No extra probe or wait is allowed.
async function recovery({ request = {}, tab = {}, surface = {}, retry = false } = {}) {
  const worker = read("service-worker.js");
  let now = 0, handler, attempts = 0;
  const waits = [], cursors = [];
  const context = vm.createContext({
    document: {}, window: { location: {} },
    chrome: {
      runtime: { onMessage: { addListener(fn) { handler = fn; } } },
      scripting: { executeScript() {} },
      tabs: { async sendMessage(id, message) {
        assert.equal(id, 7);
        attempts++;
        if (retry && attempts === 1) throw Error("content not ready");
        let reply;
        handler(message, {}, value => { reply = value; });
        return reply;
      } },
    },
    AkuSourceAdapters: { get: () => ({ observeNotification(cursor) { cursors.push(cursor); } }) },
    AkuSourceFreshnessRuntime: { probe: source => ({
      source, runtimeRevision: "source-freshness-runtime-v1", documentVisibility: "hidden",
      pendingContentDetected: false, feedFingerprint: "stable", visibleCandidateCount: 1, scrollY: 0,
      strategy: { wakeWhenBackground: true, settledWakeIsCurrent: true, stableNewFeedMs: 1250,
        wakeObservationMs: 3500, probeIntervalMs: 250 },
    }) },
    AkuCapturePrimitives: { detectXAccessChallenge: () => null }, AkuBoundedCapturePolicy: {},
    AkuMediaAcquisitionEngine: {}, AkuCaptureQualityPolicy: {},
    AkuMediaPostProcessor: { createDeferredInbox: () => ({}) },
    SOURCE_SCRIPT_FILES: [], throwAccessChallenge() {}, assertTabLease() {},
    normalizeSourceTabLifecycle: () => ({}), structuredMediaCollectors: new Map(),
    inspectCaptureSurface: () => ({ available: true, windowState: "minimized", windowFocused: false, ...surface }),
    sourceDefinition: () => ({}),
    collectFromTabWithDeadline: (id, payload) => ({ ok: true, observation: payload.sourceFreshness }),
    recoverSourceFreshness: options => recoverSourceFreshness({
      ...options, now: () => now, delay: async ms => { waits.push(ms); now += ms; },
    }),
  });
  vm.runInContext(read("content-script.js"), context);
  for (const [start, end] of [
    ["async function capturePreparedSource(", "async function collectXStructuredMediaEvidence("],
    ["async function probeSourceFreshness(", "async function revealPendingSourceContent("],
  ]) vm.runInContext(worker.slice(worker.indexOf(start), worker.indexOf(end)), context);
  const result = await context.capturePreparedSource({ id: "private", payload: {
    source: "instagram", mode: "catch_up", adapterDelivery: { seq: 1 }, acquisitionRound: 1,
    captureLeaseId: "private", instagramCommandStartMs: 100, sameTabMutationAllowed: true, ...request,
  } }, {
    tab: { id: 7 }, ownership: "managed", opened: true, openedTabDisposition: "close_after_session",
    captureVisibilityMode: "managed_window_adaptive", readiness: { state: "feed_ready" },
    activateForRetry: () => false, ...tab,
  }, 0);
  return { result, waits, attempts, cursors: JSON.parse(JSON.stringify(cursors)) };
}

test("sampling rides existing freshness messages and preserves the recovery result and deadline", async () => {
  const base = await recovery({ request: { sameTabMutationAllowed: false } });
  const run = await recovery();
  assert.deepEqual(run.result, base.result);
  assert.equal(run.result.probeCount, 6);
  assert.equal(run.attempts, 6);
  assert.deepEqual(run.waits, [250, 250, 250, 250, 250]);
  assert.deepEqual(run.waits, base.waits);
  assert.deepEqual(run.cursors, Array.from({ length: 6 }, (_, n) => ({ start: 100, index: n + 1 })));
  assert.deepEqual((await recovery({ retry: true })).cursors, run.cursors);
});

test("freshness diagnostics skip readers, other sources, continuations and unsafe captures", async () => {
  for (const config of [
    { request: { source: "x" } }, { request: { source: "linkedin" } },
    { request: { targetUrl: privateText } }, { request: { captureLeaseId: null } },
    { request: { acquisitionRound: 2 } }, { request: { adapterDelivery: { seq: 2 } } },
    { request: { sameTabMutationAllowed: false } }, { request: { foregroundAuthorized: true } },
    { tab: { ownership: "shared" } }, { tab: { opened: false } }, { tab: { openedTabDisposition: "preserve" } },
    { surface: { windowFocused: true } }, { surface: { windowState: "normal" } },
  ]) assert.deepEqual((await recovery(config)).cursors, [], JSON.stringify(config));
});
