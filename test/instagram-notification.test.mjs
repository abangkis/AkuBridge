import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { recoverSourceFreshness } from "../source-freshness-recovery.js";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const script = read("diagnostics/instagram-notification.js");
const privateText = "private @example https://example.invalid/";
class Animation {}
class CSSAnimation extends Animation {}
class CSSTransition extends Animation {}

function fixture() {
  let time = 0;
  const timeline = { currentTime: 12345 };
  const context = vm.createContext({
    Animation, CSSAnimation, CSSTransition,
    document: { timeline },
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
    target, outer, inner, effect, wrap, sampler, timeline,
    obstruction: () => api.obstruction(target.text, dialog),
    sample() { sampler.observe({ start: 1, index: ++index }); time += 250; },
    finish() {
      const json = JSON.stringify(sampler.finish(1, index, true));
      assert.doesNotMatch(json, /private|example|https|currentTime|parentElement|target/);
      const result = JSON.parse(json);
      const legacy = JSON.parse(json);
      if (legacy.rendering?.profile) {
        assert.ok(JSON.stringify(legacy.rendering.profile).length <= 320);
        delete legacy.rendering.profile;
      }
      assert.ok(JSON.stringify(legacy).length < 430);
      return result;
    },
  };
}

function transparent() {
  const f = fixture();
  f.outer.style.opacity = "0";
  f.effect.timeline = f.timeline;
  f.effect.playbackRate = 1;
  f.effect.effect.getKeyframes = () => [{ opacity: "0", transform: privateText }, { opacity: "1" }];
  return f;
}

function reveal() {
  const f = transparent();
  const timing = { duration: 240, delay: 0, endDelay: 0, direction: "normal", fill: "both",
    iterations: 1, iterationStart: 0, easing: privateText };
  const frames = ["0", "0", "1"].map((opacity, i) => ({
    opacity, computedOffset: [0, 0.25, 1][i], offset: null, easing: privateText, composite: "auto",
  }));
  const controls = [{ localName: "button" }, { localName: "button" }];
  f.target.controls = controls;
  f.outer.contains = b => controls.includes(b);
  Object.setPrototypeOf(f.effect, CSSAnimation.prototype);
  f.effect.animationName = privateText;
  const reads = { animations: 0, frames: 0, timing: 0 };
  f.outer.getAnimations = () => { reads.animations++; return [f.effect]; };
  f.effect.effect.getKeyframes = () => { reads.frames++; return frames; };
  f.effect.effect.getComputedTiming = () => { reads.timing++; return timing; };
  return Object.assign(f, { frames, timing, controls, reads });
}

function inspectReveal(f) {
  for (let n = 0; n < 6; n++) f.sample();
  const { rendering, probes, samples } = f.finish();
  assert.deepEqual([probes, samples], [6, 7]);
  assert.deepEqual([rendering.documentClock, rendering.opacityAnimation, rendering.animationClock],
    ["unchanged", "running", "unchanged"]);
  return rendering.profile;
}

test("IG8 reuses the same animation reads and never mutates the popup", () => {
  const f = reveal();
  let writes = 0;
  for (const key of ["finish", "play", "pause", "cancel", "reverse"]) f.effect[key] = () => { writes++; };
  for (const b of f.controls) {
    b.click = b.focus = () => { writes++; };
    Object.defineProperty(b, "innerText", { get() { writes++; return privateText; } });
    Object.freeze(b);
  }
  f.frames.forEach(Object.freeze);
  Object.freeze(f.frames);
  Object.freeze(f.timing);
  Object.freeze(f.effect.effect);
  Object.freeze(f.effect);
  assert.deepEqual(inspectReveal(f), {
    shape: "match", kind: "css_animation", properties: "opacity_only", path: "rise", effects: "single",
    duration: "up_to_500ms", delay: "none", direction: "normal", fill: "both",
    iterations: "single", rate: "unit", controls: "inside",
  });
  assert.deepEqual(f.reads, { animations: 7, frames: 7, timing: 7 });
  assert.equal(writes, 0);
});

for (const [name, change, field, expected] of [
  ["transition", f => Object.setPrototypeOf(f.effect, CSSTransition.prototype), "kind", "css_transition"],
  ["Web Animation", f => Object.setPrototypeOf(f.effect, Animation.prototype), "kind", "other_animation"],
  ["mixed properties", f => { f.frames[1].transform = privateText; }, "properties", "mixed"],
  ["implicit endpoint", f => { f.frames[0].computedOffset = 0.1; }, "path", "implicit"],
  ["implicit opacity", f => { delete f.frames[1].opacity; }, "path", "implicit"],
  ["partial fade", f => { f.frames[2].opacity = "0.8"; }, "path", "other_endpoints"],
  ["non-monotonic fade", f => { f.frames.splice(1, 0, { opacity: "0.8" }); }, "path", "non_monotonic"],
  ["too many frames", f => { f.frames.push(...Array(6).fill(f.frames.at(-1))); }, "path", "over_limit"],
  ["reverse playback", f => { f.effect.playbackRate = -1; }, "rate", "reverse"],
  ["faster playback", f => { f.effect.playbackRate = 2; }, "rate", "other"],
  ["long duration", f => { f.timing.duration = 501; }, "duration", "longer"],
  ["zero duration", f => { f.timing.duration = 0; }, "duration", "zero"],
  ["reverse direction", f => { f.timing.direction = "reverse"; }, "direction", "reverse"],
  ["delay", f => { f.timing.delay = 90; }, "delay", "present"],
  ["end delay", f => { f.timing.endDelay = -1; }, "delay", "present"],
  ["no fill", f => { f.timing.fill = "none"; }, "fill", "none"],
  ["repetition", f => { f.timing.iterations = 2; }, "iterations", "other"],
  ["infinite", f => { f.timing.iterations = Infinity; }, "iterations", "infinite"],
  ["iteration offset", f => { f.timing.iterationStart = 0.5; }, "iterations", "other"],
  ["second effect", f => {
    f.outer.getAnimations = () => [f.effect, { effect: { target: f.outer, getKeyframes: () => [{ color: privateText }] } }];
  }, "effects", "multiple"],
]) {
  test("IG8 distinguishes " + name + " despite identical stalled clocks", () => {
    const f = reveal();
    change(f);
    const profile = inspectReveal(f);
    assert.equal(profile.shape, "different");
    assert.equal(profile[field], expected);
  });
}

test("IG8 unknown animation data cannot escape the category allowlist or break IG7", () => {
  for (const change of [
    f => Object.setPrototypeOf(f.effect, { constructor: { name: "CSSAnimation" } }),
    f => { f.frames[1].opacity = privateText; },
    f => { f.timing.direction = privateText; },
    f => { f.timing.fill = privateText; },
    f => { f.timing.duration = NaN; },
    f => { f.effect.effect.getComputedTiming = () => { throw Error(privateText); }; },
    f => { Object.defineProperty(f.timing, "duration", { get() { throw Error(privateText); } }); },
  ]) {
    const f = reveal();
    change(f);
    assert.equal(inspectReveal(f).shape, "unknown");
  }
});

test("IG8 compares the same pair in order without reading labels or treating it as click evidence", () => {
  for (const [state, change] of [
    ["not_native_pair", f => { f.controls.push({ localName: "button" }); }],
    ["not_native_pair", f => { f.controls[0].localName = "div"; }],
    ["outside", f => { f.outer.contains = b => b === f.controls[0]; }],
    ["unknown", f => { f.outer.contains = () => { throw Error(privateText); }; }],
    ["unknown", f => { delete f.target.controls; }],
  ]) {
    const f = reveal();
    f.timing.duration = 500;
    change(f);
    const profile = inspectReveal(f);
    assert.equal(profile.shape, "match");
    assert.equal(profile.controls, state);
  }
});

test("IG8 transient changes survive a return to the initial pair and animation properties", () => {
  const f = reveal();
  f.sample();
  f.target.controls = [f.controls[0], { ...f.controls[1] }];
  f.timing.delay = 5;
  f.sample();
  f.timing.delay = 0;
  f.target.controls = f.controls;
  assert.deepEqual(f.finish().rendering.profile, { shape: "changed", controls: "changed" });
  const swapped = reveal();
  swapped.sample();
  swapped.controls.reverse();
  assert.equal(swapped.finish().rendering.profile.controls, "changed");
});

test("IG8 does not publish a stalled profile after movement, replacement or a gap", () => {
  for (const change of [
    f => { f.timeline.currentTime++; }, f => { f.effect.currentTime++; },
    f => { f.effect.effect = { ...f.effect.effect }; },
    f => { f.target.missing = true; f.sample(); f.target.missing = false; },
  ]) {
    const f = reveal();
    f.sample();
    change(f);
    assert.equal(f.finish().rendering?.profile, undefined);
  }
});

test("IG7 separates a stalled opacity effect from moving animations on the path", () => {
  const f = transparent();
  let reads = 0;
  const spinner = { effect: { target: f.outer, getKeyframes: () => [{ transform: privateText }] },
    currentTime: 0, playState: "running" };
  f.outer.getAnimations = () => { reads++; return [spinner, f.effect]; };
  for (let i = 0; i < 6; i++) {
    spinner.currentTime += 250;
    f.sample();
  }
  const report = f.finish();
  assert.equal(reads, 7);
  assert.equal(report.clock, "moved");
  const { profile, ...clocks } = report.rendering;
  assert.deepEqual(clocks, {
    depth: 1, documentClock: "unchanged", opacityAnimation: "running", animationClock: "unchanged",
  });
  assert.equal(profile.effects, "multiple");
  assert.equal(profile.properties, "mixed");
  assert.equal(profile.shape, "unknown");
});

test("IG7 compares every interval and never converts a missing document clock to unchanged", () => {
  for (const [doc, animation, docClock, animationClock] of [
    [12346, 0, "moved", "unchanged"], [12345, 9, "unchanged", "moved"], [null, 0, "unknown", "unchanged"],
  ]) {
    const f = transparent();
    f.sample();
    f.timeline.currentTime = doc;
    f.effect.currentTime = animation;
    f.sample();
    f.timeline.currentTime = 12345;
    f.effect.currentTime = 0;
    assert.deepEqual(f.finish().rendering, {
      depth: 1, documentClock: docClock, opacityAnimation: "running", animationClock,
    });
  }
});

for (const [name, configure, status] of [
  ["other property", f => { f.effect.effect.getKeyframes = () => [{ transform: privateText }]; }, "none"],
  ["another wrapper", f => {
    f.outer.getAnimations = () => [];
    f.effect.effect.target = f.inner;
    f.inner.getAnimations = () => [f.effect];
  }, "none"],
  ["pseudo element", f => { f.effect.effect.pseudoElement = "::before"; }, "none"],
  ["ambiguous", f => { f.outer.getAnimations = () => [f.effect, { ...f.effect }]; }, "multiple"],
  ["constant opacity", f => { f.effect.effect.getKeyframes = () => [{ opacity: "0" }, { opacity: "0" }]; }, "indeterminate"],
  ["zero playback", f => { f.effect.playbackRate = 0; }, "zero_rate"],
  ["unresolved time", f => { f.effect.currentTime = null; }, "unavailable"],
  ["pending", f => { f.effect.pending = true; }, "pending"],
  ["paused", f => { f.effect.playState = "paused"; }, "paused"],
  ["finished", f => { f.effect.playState = "finished"; }, "inactive"],
  ["different timeline", f => { f.effect.timeline = {}; }, "other_timeline"],
  ["keyframe error", f => { f.effect.effect.getKeyframes = () => { throw Error(privateText); }; }, "unavailable"],
  ["over limit", f => { f.effect.effect.getKeyframes = () => Array(65).fill({}); }, "unavailable"],
]) {
  test("IG7 avoids a false stall for " + name, () => {
    const f = transparent();
    configure(f);
    f.sample();
    const report = f.finish();
    assert.equal(report.comparison, "unchanged");
    assert.deepEqual(report.rendering, {
      depth: 1, documentClock: "unchanged", opacityAnimation: status, animationClock: "unknown",
    });
  });
}

test("IG7 rejects replacement, temporary pauses and changes of the transparent ancestor", () => {
  for (const change of [
    f => { f.outer.getAnimations = () => [{ ...f.effect }]; },
    f => { f.effect.effect = { ...f.effect.effect }; },
    f => { f.effect.playbackRate = 0; f.sample(); f.effect.playbackRate = 1; },
  ]) {
    const f = transparent();
    f.sample();
    change(f);
    assert.deepEqual(f.finish().rendering, {
      depth: 1, documentClock: "unchanged", opacityAnimation: "changed", animationClock: "unknown",
    });
  }
  const f = transparent();
  f.sample();
  f.inner.style.opacity = "0";
  f.sample();
  f.inner.style.opacity = "1";
  assert.equal(f.finish().rendering, undefined);
});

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
  assert.equal(report.rendering, undefined);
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
async function recovery({ request = {}, tab = {}, surface = {}, retry = false, recoveryCount = 0, pilot = false } = {}) {
  let timing, claims = 0, checked = 0, readOnly;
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
    sourceAccessRevision: 1, managedCaptureWindow: {}, pinFeedDocument() {},
    instagramPilot: { take() { claims++; return { valid: () => true }; } },
    checkInstagramRendering() { checked++; },
    inspectCaptureSurface: () => ({ available: true, windowState: "minimized", windowFocused: false, ...surface }),
    sourceDefinition: () => ({}),
    collectFromTabWithDeadline: (id, payload, prepared) => {
      timing = [payload.tabAcquisition.notificationTiming, !!prepared];
      readOnly = payload.tabAcquisition.renderPilot;
      return { ok: true, observation: payload.sourceFreshness };
    },
    recoverSourceFreshness: options => recoverSourceFreshness({
      ...options, now: () => now, delay: async ms => { waits.push(ms); now += ms; },
    }),
  });
  vm.runInContext(read("content-script.js"), context);
  for (const [start, end] of [
    ["async function capturePreparedSource(", "async function collectXStructuredMediaEvidence("],
    ["async function probeSourceFreshness(", "async function revealPendingSourceContent("],
  ]) vm.runInContext(worker.slice(worker.indexOf(start), worker.indexOf(end)), context);
  const result = await context.capturePreparedSource({ id: "private", type: "collect_visible",
    instagramOwner: pilot ? "owner" : undefined, payload: {
    adapterGrant: { version: 2, source: "instagram" },
    source: "instagram", mode: "catch_up", adapterDelivery: { seq: 1 }, acquisitionRound: 1,
    captureLeaseId: "private", instagramCommandStartMs: 100, sameTabMutationAllowed: true, ...request,
  } }, {
    tab: { id: 7 }, ownership: "managed", opened: true, openedTabDisposition: "close_after_session",
    captureVisibilityMode: "managed_window_adaptive", readiness: { state: "feed_ready" },
    recoverInstagramPrompt: pilot ? () => {} : null,
    activateForRetry: () => false, ...tab,
  }, recoveryCount);
  return { result, waits, attempts, timing, claims, checked, readOnly, cursors: JSON.parse(JSON.stringify(cursors)) };
}

test("IG10 worker reserves only a fresh managed first delivery and marks it read-only", async () => {
  const run = await recovery({ pilot: true });
  assert.deepEqual([run.claims, run.checked, run.readOnly], [1, 1, true]);
  for (const config of [
    { pilot: false }, { recoveryCount: 1 }, { request: { source: "x" } }, { request: { targetUrl: privateText } },
    { request: { acquisitionRound: 2 } }, { tab: { recoverInstagramPrompt: null } },
    { request: { adapterGrant: null } }, { request: { sameTabMutationAllowed: false } },
    { surface: { windowState: "normal" } }, { surface: { windowFocused: true } },
    { tab: { opened: false } }, { tab: { ownership: "shared" } },
  ]) {
    const other = await recovery({ pilot: true, ...config });
    assert.deepEqual([other.claims, other.checked, other.readOnly], [0, 0, undefined]);
  }
});

test("IG9 includes normal background Home without enabling the minimized sampler or adding a wait", async () => {
  const base = await recovery();
  const normal = await recovery({ surface: { windowState: "normal" } });
  assert.deepEqual(base.timing, ["unavailable", true]);
  assert.deepEqual(normal.timing, base.timing);
  assert.deepEqual(normal.cursors, []);
  assert.deepEqual(normal.waits, base.waits);
  assert.deepEqual(normal.result, base.result);
  assert.deepEqual((await recovery({ recoveryCount: 1 })).timing, [undefined, false]);
});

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
  ]) {
    const run = await recovery(config);
    assert.deepEqual(run.cursors, [], JSON.stringify(config));
    if (config.surface?.windowState !== "normal") assert.deepEqual(run.timing, [undefined, false]);
  }
});
