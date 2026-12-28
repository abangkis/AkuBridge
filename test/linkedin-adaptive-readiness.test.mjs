import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { sourceDefinition, matchPatternsFor, sourceHydrationTimeout } from "../source-catalog.js";
import { chooseSourceTab, expectedFeedUrl, isCanonicalFeedUrl } from "../source-tab-policy.js";
import { planCaptureVisibility } from "../capture-visibility-policy.js";
import { captureRequiresVisualHydration } from "../capture-readiness-policy.js";
import { createTabLease, validateTabLease } from "../bridge-runtime-policy.js";
import { hiddenFeedNeedsRender, linkedInMoveProbe, linkedInStallProbe } from "../managed-load-recovery-policy.js";
import { createCaptureSurfaceReporter } from "../capture-surface-reporting.js";

function suppressedFeed() {
  const end = { complete: true, visibleCandidates: 0, centerColumn: ["media", "div", "div"],
    viewport: { checked: 34, truncated: false, counts: { buttons: 0, links: 0, frames: 0, progress: 0, text: 0, media: 1 } },
    route: "feed_variant", documentNavigation: { route: "feed", httpStatus: 200 } };
  return { state: "feed_not_visible", documentReadyState: "complete", feedRootPresent: true,
    selectorCandidateCount: 3, visibleSelectorCandidateCount: 0, windowVisibleSelectorCandidateCount: 0,
    structuralCandidateCount: 3, visibleStructuralCandidateCount: 0, loadingIndicator: false,
    pageContext: { end }, layout: { complete: true, candidateCount: 3, samples: Array.from({ length: 3 }, () => ({
      visible: false, busy: false, childElementCount: 7, layoutAncestors: { suppressed: { depth: 18, reason: "display_none" } },
    })) } };
}

test("only a loaded but fully suppressed feed redirect qualifies for recovery", () => {
  const hidden = suppressedFeed();
  const { end } = hidden.pageContext;
  assert.equal(hiddenFeedNeedsRender(hidden), true);
  for (const change of [{ state: "feed_ready" }, { state: "challenge_required" }, { state: "login_required" },
    { pageContext: null }, { visibleSelectorCandidateCount: 1 }, { layout: { samples: [] } },
    { layout: { samples: [{}] } }, { pageContext: { end: { ...end, route: "not_found" } } },
    { pageContext: { end: { ...end, documentNavigation: { route: "feed", httpStatus: 404 } } } }]) {
    assert.equal(hiddenFeedNeedsRender({ ...hidden, ...change }), false);
  }
});

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
const helpers = worker.slice(worker.indexOf("async function findOrOpenSourceTab("),
  worker.indexOf("async function deliverStructuredMediaEvidence("));
const feed = { id: 1, windowId: 10, status: "complete", active: true,
  url: "https://www.linkedin.com/feed/foryou/?trk=feed" };
const ready = { runtimeRevision: "test", adapterVersion: "test", state: "feed_ready",
  feedRootPresent: true, visibleSelectorCandidateCount: 2, visualHydrationReady: true };

test("only an eligible isolated feed can end the initial wait early for recovery", async () => {
  for (const [detectHiddenFeed, appears, expected] of [[true, 0, 750], [true, 2000, 2000], [false, 0, 3000]]) {
    let now = 0;
    const { pageContext, ...evidence } = suppressedFeed();
    const context = vm.createContext({
      hiddenFeedNeedsRender, linkedInMoveProbe,
      Date: { now: () => now },
      delay: async ms => { now += ms; },
      probeSourceReadiness: async () => now < appears ? { state: "page_shell" } :
        { ...evidence, pageSample: pageContext.end },
    });
    vm.runInContext(worker.slice(worker.indexOf("async function waitForSourceReady("),
      worker.indexOf("async function recoverSourceReadiness(")), context);
    const result = await context.waitForSourceReady(1, "linkedin", 3000, { detectHiddenFeed });
    assert.equal(result.waitMs, expected);
    assert.equal(hiddenFeedNeedsRender(result), true);
  }
});

test("Adaptive cold start rebinds the original tab and uses the retained feed on the next round", async () => {
  const moved = { ...feed, windowId: 31 };
  let attempts = 0;
  const waits = [];
  const context = vm.createContext({
    sourceDefinition, sourceHydrationTimeout, matchPatternsFor, chooseSourceTab, expectedFeedUrl,
    isCanonicalFeedUrl, planCaptureVisibility, captureRequiresVisualHydration, createTabLease,
    hiddenFeedNeedsRender, AkuSourceFeedRoutes: globalThis.AkuSourceFeedRoutes,
    ...createCaptureSurfaceReporter({}),
    readerWindow: { currentWindowId: async () => 20 },
    chrome: { scripting: { executeScript: async ({ target, args }) => {
      assert.equal(target.frameIds[0], 0);
      assert.equal(args[0], moved.url);
      return [{ frameId: 0, result: true, documentId: "pinned" }];
    } }, tabs: {
      query: async opts => opts.active ? [moved] : [],
      get: async () => feed,
    } },
    waitForTabComplete: async () => {},
    assertTabLease: async lease => {
      assert.equal(validateTabLease(lease, moved, "pinned").valid, true);
    },
    bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { linkedin: "test" } }),
    waitForSourceReady: async (id, source, budget) => {
      waits.push(budget);
      return waits.length === 1 ? suppressedFeed() : { ...ready };
    },
    managedCaptureWindow: {
      isObservationWindow: id => id === 40,
      windowIds: async () => [],
      prepare: async (source, options) => {
        assert.equal(options.windowIsolation, "per_source");
        return { tab: feed, opened: true, recoverHiddenFeed: async () => { attempts++; return { ...moved, status: "loading" }; } };
      },
      retainedFeed: async (source, lease) => lease === "cold" ? moved : null,
    },
  });
  vm.runInContext(helpers + worker.slice(worker.indexOf("async function completeFeedDocumentId("),
    worker.indexOf("async function assertTabLease(")), context);
  const run = round => context.findOrOpenSourceTab("linkedin", "catch_up", round === 1,
    "adaptive_fidelity", "cold", null, false, 18000, round);
  const first = await run(1);
  assert.equal(first.readiness.state, "feed_ready");
  assert.equal(validateTabLease(first.lease, feed, "pinned").valid, false);
  assert.equal(validateTabLease(first.lease, moved, "pinned").valid, true);
  assert.equal(validateTabLease(first.lease, first.tab, "pinned").valid, true);
  assert.equal(validateTabLease(first.lease, first.tab, "new").valid, false);
  assert.equal(validateTabLease(first.lease, first.tab).valid, false);
  assert.equal(validateTabLease(first.lease, { ...moved, pendingUrl: moved.url }, "pinned").valid, false);
  assert.equal(validateTabLease(first.lease, { ...moved, url: "https://www.linkedin.com/preload/" }, "pinned").valid, false);
  assert.equal(waits[0], 18000);
  assert.ok(waits[1] > 0 && waits[1] <= 18000);
  const second = await run(2);
  assert.equal(second.tab, moved);
  assert.equal(second.lease.requireStableFeed, true);
  assert.equal(second.opened, false);
  assert.equal(attempts, 1);
});

async function exerciseColdFeed({ hiddenAt, visibleAt = Infinity, terminal, renderOnMove = true, decline = false, paint = true, paintSamples = 1, update = () => ({}), layoutDeadline, layout = "hidden" }) {
  const requests = [];
  let now = 0, moves = 0, pins = 0, activations = 0;
  const { pageContext, ...hidden } = suppressedFeed();
  const context = vm.createContext({
    sourceDefinition, sourceHydrationTimeout, createTabLease, hiddenFeedNeedsRender, linkedInMoveProbe, linkedInStallProbe,
    Date: { now: () => now }, delay: async ms => { now += ms; }, setTimeout, clearTimeout,
    chrome: { tabs: {
      query: async () => [feed],
      update: async () => { activations++; },
      sendMessage: async (id, message, options) => {
        assert.equal(id, feed.id);
        assert.equal(options.documentId, "pinned");
        assert.equal(message.feedUrl, feed.url);
        if (message.type === "AKU_BROWSER_LINKEDIN_LAYOUT_RETRY") {
          requests.push(message.requestLayout);
          if (layout === "failed") throw new Error("port closed");
          if (layout === "rejected") return { ok: false };
          if (layout === "timeout") { now += 751; return undefined; }
          if (layout === "missing") return undefined;
          if (layout === "progress") return { ok: true, resizeDispatched: true,
            sample: { ...hidden, loadingIndicator: true } };
          if (layout === "suppressed" || layout === "changed_counts") {
            const sample = { ...hidden, pageSample: pageContext.end };
            if (layout === "changed_counts" && requests.length > 1) sample.structuralCandidateCount++;
            return { ok: true, resizeDispatched: message.requestLayout, sample };
          }
          return { ok: true, sample: layout === "recover" && requests.length === 2
            ? ready : { ...hidden, pageSample: pageContext.end } };
        }
        return { ok: true, visible: paint };
      },
    } },
    probeSourceReadiness: async () => {
      if (terminal) return { state: terminal };
      if (now >= visibleAt || (moves && renderOnMove)) return { ...ready };
      if (now < hiddenAt) return { state: "page_shell" };
      return { ...hidden, pageSample: pageContext.end, ...update(now) };
    },
    pinFeedDocument: async tab => {
      pins++;
      return { tabId: tab.id, boundUrl: tab.url, feedDocumentId: "pinned" };
    },
    assertTabLease: async () => {
      if (layout === "changed" && requests.length) throw Object.assign(new Error("document changed"), { code: "wrong_page" });
    },
    accessChallengeCategory: () => "unknown", accessChallengeMessage: () => "Challenge",
    sourceLabel: () => "LinkedIn", shouldUseInstagramStructuredFeedFallback: () => false,
    AkuBridgeError: class extends Error {
      constructor(code, stage, message, details) { super(message); this.code = code; this.details = details; }
    },
  });
  vm.runInContext(worker.slice(worker.indexOf("async function prepareLoadedSourceTab("),
    worker.indexOf("async function assertTabLease(")) + worker.slice(worker.indexOf("async function waitForSourceReady("),
    worker.indexOf("async function recoverSourceReadiness(")), context);
  let result, failure;
  try {
    result = await context.prepareLoadedSourceTab(feed, "linkedin", true, { layoutDeadline,
      ownership: "managed", hydrationTimeoutMs: 18000, requireVisualHydration: false,
      restoreFocus: async () => {},
      recoverHiddenFeed: async (pin, sample) => {
        moves++;
        if (decline) return null;
        await pin(feed);
        for (let i = 0; sample && i < paintSamples; i++) await sample(now, now + 300, () => true);
        now += 300;
        return { ...feed, windowId: 31 };
      },
    }, {});
  } catch (error) {
    if (!error.code || error.code.startsWith("ERR_")) throw error;
    failure = error;
  }
  return { now, moves, pins, activations, result, failure, requests };
}

test("F7a distinguishes missing acknowledgments, transport errors and progress", async () => {
  for (const [layout, reason] of Object.entries({
    failed: "message_failed", rejected: "rejected", timeout: "timeout", missing: "no_reply",
    progress: "suppression_unconfirmed", hidden: "resize_unconfirmed",
  })) {
    const { failure } = await exerciseColdFeed({
      hiddenAt: 0, renderOnMove: false, paint: false, layoutDeadline: 18000, layout,
    });
    const proof = failure.details.readiness.linkedInPaint.layoutEvidence;
    assert.equal(proof.reason, reason);
    assert.equal(proof.attempts, layout === "hidden" ? 3 : 1);
    assert.equal(proof.resizeDispatched, layout === "progress");
    assert.equal("sample" in proof, false);
  }
});

test("F7: request layout only in the exact inactive managed feed, never on not_found", () => {
  const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
  const content = read("content-script.js");
  const handler = content.slice(content.indexOf('    if (message?.type === "AKU_BROWSER_LINKEDIN_LAYOUT_RETRY")'),
    content.indexOf('    if (message?.type === "AKU_BROWSER_LINKEDIN_PAINT_SAMPLE")'));
  const events = [];
  const window = { dispatchEvent: event => events.push(event.type) };
  window.top = window;
  const context = vm.createContext({ window, URL, Event, chrome: { runtime: { id: "bridge" } },
    document: { readyState: "complete", hasFocus: () => false }, location: new URL(feed.url),
    Date: { now: () => 100 }, probeSourceReadiness: suppressedFeed });
  vm.runInContext(read("source-feed-routes.js"), context);
  const send = vm.runInContext("(message, _sender, sendResponse) => {" + handler + "}", context);
  const message = { type: "AKU_BROWSER_LINKEDIN_LAYOUT_RETRY", requestLayout: true, feedUrl: feed.url, deadline: 200 };
  const invoke = (change = {}, sender = { id: "bridge" }) => {
    let result;
    send({ ...message, ...change }, sender, r => { result = r; });
    if (result.ok) assert.equal(result.resizeDispatched, change.requestLayout !== false);
    return result.ok;
  };
  assert.equal(invoke(), true);
  assert.equal(invoke({ requestLayout: false }), true);
  assert.equal(invoke({ deadline: 100 }), false);
  assert.equal(invoke({}, { id: "bridge", tab: {} }), false);
  context.document.hasFocus = () => true;
  assert.equal(invoke(), false);
  context.document.hasFocus = () => false;
  context.location = new URL("https://www.linkedin.com/404/");
  assert.equal(invoke(), false);
  assert.equal(invoke({ feedUrl: context.location.href }), false);
  assert.deepEqual(events, ["resize"]);
});

test("F7: a single pinned layout request may recover a persistent hidden feed within budget", async () => {
  const options = { hiddenAt: 0, renderOnMove: false, paint: false, layoutDeadline: 18000 };
  const baseline = await exerciseColdFeed({ ...options, layoutDeadline: null });
  const success = await exerciseColdFeed({ ...options, layout: "recover" });
  assert.deepEqual(success.requests, [true, false]);
  assert.equal(success.result.readiness.linkedInReadiness.layoutRetry, "recovered");
  assert.equal(success.now - baseline.now, 250);
  assert.equal(success.activations, 0);
  const stuck = await exerciseColdFeed(options);
  assert.deepEqual(stuck.requests, [true, false, false]);
  assert.equal(stuck.failure.details.readiness.linkedInReadiness.layoutRetry, "unresolved");
  assert.equal(stuck.now - baseline.now, 500);
  const changed = await exerciseColdFeed({ ...options, layout: "changed" });
  assert.equal(changed.failure.code, "wrong_page");
  const short = await exerciseColdFeed({ ...options, layoutDeadline: baseline.now + 2749 });
  assert.equal(short.failure.details.readiness.linkedInReadiness.layoutRetry, "budget");
  assert.equal(short.now, baseline.now);
  for (const overrides of [{ visibleAt: 0 }, { renderOnMove: true }, { terminal: "wrong_page" },
    { terminal: "challenge_required" }, { terminal: "login_required" }]) {
    const run = await exerciseColdFeed({ ...options, ...overrides });
    assert.deepEqual(run.requests, []);
  }
});

test("late hidden LinkedIn feed can use the original recovery budget once", async () => {
  const run = await exerciseColdFeed({ hiddenAt: 4250 });
  assert.equal(run.result?.readiness.state, "feed_ready");
  assert.equal(run.result.readiness.linkedInPaint.visible, true);
  assert.equal(run.moves, 1);
  assert.equal(run.activations, 0);
  assert.equal(run.pins, 2);
  assert.ok(run.now <= 5000);
});

test("paint alone cannot authorize capture and late readiness keeps its remaining time", async () => {
  const stuck = await exerciseColdFeed({ hiddenAt: 0, renderOnMove: false });
  assert.equal(stuck.failure?.code, "source_readiness_failed");
  assert.equal(stuck.moves, 1);
  assert.equal(stuck.failure.details.readiness.linkedInPaint.visible, true);
  assert.ok(stuck.now <= 18000);
  const late = await exerciseColdFeed({ hiddenAt: 17250, visibleAt: 17750 });
  assert.equal(late.moves, 0);
  assert.equal(late.result?.readiness.state, "feed_ready");
});

test("a persistently suppressed feed returns early only after both time floors", async () => {
  for (const [hiddenAt, earliest] of [[0, 7000], [4250, 7550], [13000, 16300]]) {
    const run = await exerciseColdFeed({ hiddenAt, renderOnMove: false, paint: false });
    assert.equal(run.failure?.code, "source_readiness_failed");
    const r = run.failure.details.readiness;
    assert.equal(r.state, "feed_not_visible");
    assert.equal(r.earlyReturn.reason, "persistent_hidden_feed");
    assert.ok(r.earlyReturn.stableMs >= 3000 && r.earlyReturn.samples >= 3);
    assert.ok(run.now >= earliest && run.now < earliest + 250);
    assert.equal(r.waitMs, run.now);
    assert.equal(run.moves, 1);
    assert.equal(run.pins, 2);
    assert.equal(run.activations, 0);
  }
});

test("a late move cannot extend the deadline or shorten the minimum post-move wait", async () => {
  const run = await exerciseColdFeed({ hiddenAt: 16000, renderOnMove: false, paint: false });
  assert.equal(run.now, 18000);
  assert.equal(run.failure.details.readiness.earlyReturn, undefined);
  const slow = await exerciseColdFeed({ hiddenAt: 0, visibleAt: 6000, renderOnMove: false, paint: false });
  assert.equal(slow.result.readiness.state, "feed_ready");
});

const persistent = { hiddenAt: 0, renderOnMove: false, paint: false, paintSamples: 3,
  layoutDeadline: 18000, layout: "suppressed" };

test("repeated negative paint and pinned resize confirm an unchanged hidden feed sooner", async () => {
  const stuck = await exerciseColdFeed(persistent);
  const r = stuck.failure.details.readiness;
  assert.equal(stuck.failure.code, "source_readiness_failed");
  assert.equal(r.earlyReturn.reason, "persistent_hidden_feed");
  assert.equal(r.earlyReturn.stableMs, 1500);
  assert.equal(r.linkedInPaint.layoutEvidence.reason, "still_hidden");
  assert.equal(r.linkedInReadiness.afterMs, 2000);
  assert.equal(r.waitMs, stuck.now);
  assert.deepEqual(stuck.requests, [true, false, false]);
  assert.equal(stuck.moves, 1);
  assert.equal(stuck.activations, 0);
  for (const patch of [{ paintSamples: 1 }, { layoutDeadline: null }]) {
    assert.ok((await exerciseColdFeed({ ...persistent, ...patch })).now >= 7000);
  }
});

test("early layout accepts real readiness but never turns inconclusive replies into a fast failure", async () => {
  const success = await exerciseColdFeed({ ...persistent, layout: "recover" });
  assert.equal(success.result.readiness.state, "feed_ready");
  assert.equal(success.result.readiness.linkedInReadiness.afterMs, 1750);
  for (const layout of ["progress", "changed_counts", "missing", "hidden", "rejected", "timeout", "failed"]) {
    const run = await exerciseColdFeed({ ...persistent, layout, visibleAt: 6500 });
    assert.equal(run.result?.readiness.state, "feed_ready", layout);
    assert.equal(run.result.readiness.earlyReturn, undefined);
    assert.equal(run.requests.filter(Boolean).length, 1, layout);
    assert.ok(run.now >= 6500 && run.now < 7000);
    assert.equal(run.moves, 1);
  }
  const late = await exerciseColdFeed({ ...persistent, hiddenAt: 15000, visibleAt: 17750 });
  assert.equal(late.result.readiness.state, "feed_ready");
  assert.deepEqual(late.requests, []);
});

test("a changing feed, missing layout samples or a late paint never shortens the recovery window", async () => {
  const layout = suppressedFeed().layout;
  layout.samples.pop();
  for (const patch of [
    { update: () => ({ layout }) }, { paint: true },
    { update: now => now === 2050 ? { loadingIndicator: true } : {} },
  ]) {
    const run = await exerciseColdFeed({ ...persistent, ...patch, visibleAt: 6000 });
    assert.equal(run.result.readiness.state, "feed_ready");
    assert.deepEqual(run.requests, []);
  }
});

test("transient progress or missing evidence keeps the normal LinkedIn window", async () => {
  for (const change of [
    { loadingIndicator: true }, { pageSample: null }, { state: "page_shell" },
    { visibleStructuralCandidateCount: 1 }, { structuralCandidateCount: 5 },
    { layout: { complete: false } }, { recoveryHint: { action: "pending" } },
  ]) {
    const run = await exerciseColdFeed({ hiddenAt: 0, renderOnMove: false, paint: false,
      visibleAt: 10000, update: now => now === 3050 ? change : {} });
    assert.equal(run.result?.readiness.state, "feed_ready");
    assert.ok(run.now >= 10000);
  }
  for (const paint of [true, null]) {
    const run = await exerciseColdFeed({ hiddenAt: 0, renderOnMove: false, paint });
    assert.equal(run.now, 18000);
    assert.equal(run.failure.details.readiness.earlyReturn, undefined);
  }
});

test("a long polling gap is not proof of a persistently hidden feed", () => {
  const before = suppressedFeed();
  const sample = { ...before, pageSample: before.pageContext.end };
  const check = linkedInStallProbe(before, 0);
  for (const now of [3000, 3250, 3500, 7500, 8500, 9500]) assert.equal(check(sample, now), null);
  assert.equal(check(sample, 10500).stableMs, 3000);
});

test("access and navigation failures never trigger LinkedIn activation or a move", async () => {
  for (const terminal of ["challenge_required", "login_required", "wrong_page", "source_unavailable"]) {
    const run = await exerciseColdFeed({ terminal });
    assert.ok(run.failure);
    assert.equal(run.now + run.activations + run.moves, 0);
  }
});

function scenario({ tabs = [feed], probe = () => ready, read = () => feed } = {}) {
  const probes = [];
  const context = vm.createContext({
    sourceDefinition, matchPatternsFor, chooseSourceTab, expectedFeedUrl, isCanonicalFeedUrl,
    planCaptureVisibility, captureRequiresVisualHydration, AkuSourceFeedRoutes: globalThis.AkuSourceFeedRoutes,
    chrome: { tabs: { query: async () => tabs, get: async id => read(id) } },
    readerWindow: { currentWindowId: async () => 20 },
    managedCaptureWindow: {
      isObservationWindow: id => id === 40,
      windowIds: async () => [30], isTrackedTab: async () => false,
      prepare: async () => { throw new Error("managed fallback"); },
    },
    bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { linkedin: "test" } }),
    probeRegisteredSourceReadiness: async id => { probes.push(id); return probe(id); },
    prepareSourceTab: async (tab, source, opened, options) => ({ tab, opened, options }),
    captureSurfaceEvent: (event, source, detail) => ({event, source, detail}),
  });
  vm.runInContext(helpers, context);
  return { probes, run: (open = true) =>
    context.findOrOpenSourceTab("linkedin", "catch_up", open, "adaptive_fidelity", "lease") };
}

test("Adaptive LinkedIn reuses a rendered For You feed without claiming or opening a window", async () => {
  const { run, probes } = scenario();
  const result = await run(false);
  assert.deepEqual(probes, [1]);
  assert.equal(result.tab.id, 1);
  assert.equal(result.opened, false);
  assert.equal(result.options.ownership, "shared");
  assert.equal(result.options.openedTabDisposition, "preserve");
  assert.equal(result.options.prevalidatedReadiness.state, "feed_ready");
  assert.equal(result.options.passiveReadyReuse, true);
  const lease = createTabLease(result.tab, "linkedin", false, result.options.requireStableFeed);
  assert.equal(validateTabLease(lease, feed).valid, true);
  assert.equal(validateTabLease(lease, { ...feed, url: "https://www.linkedin.com/in/example/" }).valid, false);
  assert.equal(validateTabLease(lease, { ...feed, pendingUrl: "https://www.linkedin.com/in/example/" }).valid, false);
});

test("Adaptive LinkedIn keeps canonical precedence and excludes reader, managed and non-feed tabs", async () => {
  const canonical = { ...feed, id: 2, url: "https://www.linkedin.com/feed/" };
  const primary = scenario({ tabs: [feed, canonical] });
  assert.equal((await primary.run()).tab.id, 2);
  assert.deepEqual(primary.probes, []);
  const excluded = scenario({ tabs: [
    { ...canonical, windowId: 40 }, { ...feed, windowId: 20 }, { ...feed, windowId: 30 }, { ...feed, discarded: true },
    { ...feed, pendingUrl: "https://www.linkedin.com/in/example/" },
    { ...feed, url: "https://www.linkedin.com/feed/update/urn:li:activity:123" },
    { ...feed, url: "https://www.linkedin.com/in/example/" },
    { ...feed, url: "https://www.linkedin.com/feed/foryou/extra/" },
  ] });
  await assert.rejects(excluded.run(), /managed fallback/);
  assert.deepEqual(excluded.probes, []);
});

test("Hidden, stale or navigated LinkedIn feeds cannot pass the reuse gate", async () => {
  for (const override of [{ state: "feed_not_visible" }, { visibleSelectorCandidateCount: 0 },
    { runtimeRevision: "old" }, { adapterVersion: "old" }, { feedRootPresent: false }]) {
    const check = scenario({ probe: () => ({ ...ready, ...override }) });
    await assert.rejects(check.run(), /managed fallback/);
    assert.deepEqual(check.probes, [1]);
  }
  for (const change of [{ windowId: 11 }, { url: "https://www.linkedin.com/in/example/" },
    { status: "loading" }, { pendingUrl: "https://www.linkedin.com/feed/" }]) {
    await assert.rejects(scenario({ read: () => ({ ...feed, ...change }) }).run(), /managed fallback/);
  }
});

test("P6a: require three consistent probes across 500 ms and a 750 ms minimum", () => {
  const before = suppressedFeed();
  const sample = { ...before, pageSample: before.pageContext.end };
  const check = linkedInMoveProbe();
  assert.equal(check(sample, 250), null);
  assert.equal(check(sample, 500), null);
  assert.deepEqual(check(sample, 750), { trigger: "stable_hidden", samples: 3, stableMs: 500 });
  for (const change of [
    { loadingIndicator: true }, { pageSample: null }, { visibleStructuralCandidateCount: 1 },
    { structuralCandidateCount: 6 }, { layout: { ...before.layout, complete: false } },
    { layout: { ...before.layout, samples: before.layout.samples.slice(1) } },
    { layout: { ...before.layout, samples: before.layout.samples.map(s => ({ ...s, busy: true })) } },
  ]) {
    const testProbe = linkedInMoveProbe();
    for (const at of [0, 250, 500, 750, 1000]) {
      assert.equal(testProbe(at === 750 ? { ...sample, ...change } : sample, at), null);
    }
  }
  const gap = linkedInMoveProbe();
  for (const at of [0, 250, 900, 1150]) assert.equal(gap(sample, at), null);
  assert.equal(gap(sample, 1400).trigger, "stable_hidden");
});

test("P6a: a busy candidate keeps the ordinary threshold and visible content wins", async () => {
  const layout = suppressedFeed().layout;
  layout.samples[0].busy = true;
  const busy = await exerciseColdFeed({ hiddenAt: 0, update: () => ({ layout }) });
  assert.equal(busy.result.readiness.linkedInReadiness.beforeMs, 1500);
  assert.equal(busy.result.readiness.linkedInReadiness.trigger, "standard");
  const visible = await exerciseColdFeed({ hiddenAt: 0, visibleAt: 750 });
  assert.equal(visible.moves, 0);
  assert.equal(visible.result.readiness.linkedInReadiness.path, "direct");
});

test("P6c: readiness spans reconcile on direct, moved, delayed and failed feeds", async () => {
  for (const [options, path, before, move, after] of [
    [{ visibleAt: 250 }, "direct", 250, 0, 0],
    [{}, "moved", 750, 300, 0],
    [{ renderOnMove: false, visibleAt: 2050 }, "moved", 750, 300, 1000],
    [{ renderOnMove: false, paint: false }, "moved", 750, 300, 6000],
  ]) {
    const run = await exerciseColdFeed({ hiddenAt: 0, ...options });
    const readiness = run.result?.readiness ?? run.failure.details.readiness;
    const t = readiness.linkedInReadiness;
    assert.deepEqual([t.path, t.beforeMs, t.moveMs, t.afterMs], [path, before, move, after]);
    assert.equal(t.beforeMs + t.moveMs + t.activationMs + t.afterMs, readiness.waitMs);
    assert.equal(t.outcome, run.failure ? "persistent_hidden_feed" : "feed_ready");
    if (path === "moved") {
      assert.equal(t.trigger, "stable_hidden");
      assert.equal(readiness.linkedInPaint.lastSampleMs, 0);
      assert.equal(readiness.linkedInPaint.firstVisibleMs, options.paint === false ? undefined : 0);
    }
  }
});

test("P6c: a declined move keeps the original deadline without claiming a render", async () => {
  const run = await exerciseColdFeed({ hiddenAt: 0, decline: true, renderOnMove: false });
  const r = run.failure.details.readiness;
  assert.equal(run.moves, 1);
  assert.equal(run.now, 18000);
  assert.equal(r.linkedInReadiness.path, "declined");
  assert.equal(r.linkedInReadiness.beforeMs, 750);
  assert.equal(r.linkedInReadiness.afterMs, 17250);
  assert.equal(r.linkedInPaint.samples, 0);
  assert.equal(r.linkedInPaint.firstVisibleMs, undefined);
  assert.equal(r.earlyReturn, undefined);
});
