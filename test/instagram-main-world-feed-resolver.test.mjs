import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { AkuBridgeError, createTabLease } from "../bridge-runtime-policy.js";
import { sourceDefinition, sourceHydrationTimeout } from "../source-catalog.js";
import {
  instagramStructuredFeedObservation,
  resolveInstagramStructuredFeedInMainWorld,
  shouldUseInstagramStructuredFeedFallback,
} from "../instagram-main-world-feed-resolver.js";

test("structured feed fallback is isolated to the exact Instagram empty-shell contract", () => {
  const valid = {
    source: "instagram",
    configuredFallback: "instagram_structured_feed_v1",
    readiness: {
      diagnosis: "feed_shell_unhydrated",
      feedRootPresent: true,
      selectorCandidateCount: 0,
      structuralCandidateCount: 0,
    },
  };
  assert.equal(shouldUseInstagramStructuredFeedFallback(valid), true);
  assert.equal(shouldUseInstagramStructuredFeedFallback({
    ...valid,
    readiness: {
      ...valid.readiness,
      diagnosis: "dom_contract_mismatch",
      visualHydrationReady: true,
    },
  }), true);
  assert.equal(shouldUseInstagramStructuredFeedFallback({
    ...valid,
    readiness: {
      ...valid.readiness,
      diagnosis: "dom_contract_mismatch",
      visualHydrationReady: false,
    },
  }), false);
  assert.equal(shouldUseInstagramStructuredFeedFallback({ ...valid, source: "x" }), false);
  assert.equal(shouldUseInstagramStructuredFeedFallback({
    ...valid,
    readiness: { ...valid.readiness, selectorCandidateCount: 1 },
  }), false);
  assert.equal(shouldUseInstagramStructuredFeedFallback({
    ...valid,
    readiness: { ...valid.readiness, diagnosis: "selector_mismatch" },
  }), false);
});

test("shared Instagram assessment reaches structured fallback without declaring an empty feed ready", async () => {
  const readiness = assessInstagramFixture();
  const before = JSON.stringify(readiness);
  assert.equal(readiness.state, "selector_mismatch");
  assert.equal(readiness.diagnosis, "feed_state_unverified");
  assert.equal(readiness.recovery, null);
  assert.equal(fallbackAllowed(readiness), true);
  assert.equal(JSON.stringify(readiness), before);

  const captured = await collectFallbackFixture(readiness, [JSON.stringify({ item: instagramItem({
    code: "ReadinessFallback_123", username: "aku.example",
  }) })]);
  const { observation } = captured.result;
  assert.equal(captured.executions, 1);
  assert.equal(captured.result.diagnostics.candidateCount, 1);
  assert.equal(observation.coverage.captureQuality.verdict, "usable_degraded");
  assert.equal(observation.snapshots[0].blocks[0].platformId, "instagram:reel:ReadinessFallback_123");

  const empty = await collectFallbackFixture(readiness, []);
  assert.equal(empty.executions, 1);
  assert.equal(empty.result.observation, null);
  assert.equal(empty.result.diagnostics.outcome, "no_candidates");
  assert.equal(readiness.state, "selector_mismatch");
});

test("assessment-to-fallback preserves access, loading and candidate blockers", async (t) => {
  const fixtures = [
    { name: "login", input: { loginRequired: true }, state: "login_required" },
    { name: "challenge", input: { availability: { state: "challenge_required" } }, state: "challenge_required" },
    { name: "unavailable", input: { availability: { state: "source_unavailable" } }, state: "source_unavailable" },
    { name: "wrong page", input: { availability: { state: "wrong_page" } }, state: "wrong_page" },
    { name: "loading indicator", input: { loadingIndicator: true }, state: "loading" },
    { name: "incomplete document", input: { documentReadyState: "interactive" }, state: "loading" },
    { name: "missing feed", input: { feedRootPresent: false }, state: "page_shell" },
    { name: "unhydrated post", input: { structuralCandidateCount: 1 }, state: "feed_hydrating" },
    { name: "offscreen post", input: { selectorCandidateCount: 1 }, state: "feed_not_visible" },
    { name: "ready post", input: { selectorCandidateCount: 1, visibleSelectorCandidateCount: 1 }, state: "feed_ready" },
  ];
  for (const fixture of fixtures) await t.test(fixture.name, async () => {
    const readiness = assessInstagramFixture(fixture.input);
    assert.equal(readiness.state, fixture.state);
    assert.equal(fallbackAllowed(readiness), false);
    const captured = await collectFallbackFixture(readiness, [JSON.stringify({ item: instagramItem({
      code: "BlockedEvidence_123", username: "aku.example",
    }) })]);
    assert.equal(captured.executions, 0);
    assert.equal(captured.result, null);
  });
});

test("unverified fallback requires complete passive evidence and cannot override stale blocker states", () => {
  const readiness = assessInstagramFixture();
  for (const patch of [
    { state: undefined }, { loadingIndicator: undefined }, { documentReadyState: undefined },
    { selectorCandidateCount: undefined }, { structuralCandidateCount: undefined },
    { feedRootPresent: false }, { state: "login_required" }, { state: "loading" },
  ]) assert.equal(fallbackAllowed({ ...readiness, ...patch }), false, JSON.stringify(patch));
  assert.equal(fallbackAllowed(readiness, { source: "x" }), false);
  assert.equal(fallbackAllowed(readiness, { configuredFallback: undefined }), false);

  for (const diagnosis of ["feed_state_unverified", "feed_shell_unhydrated", "dom_contract_mismatch"]) {
    for (const patch of [
      { state: "login_required" }, { state: "challenge_required" }, { state: "source_unavailable" },
      { state: "wrong_page" }, { state: "loading" }, { state: "feed_hydrating" },
      { loadingIndicator: true }, { documentReadyState: "loading" },
    ]) assert.equal(fallbackAllowed({ ...readiness, diagnosis, ...patch }), false, `${diagnosis}: ${JSON.stringify(patch)}`);
  }
});

function assessInstagramFixture(overrides = {}) {
  const context = vm.createContext({ URL });
  for (const file of ["capture-primitives.js", "source-adapter-runtime.js", "adapters/instagram-adapter.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), context, { filename: file });
  }
  const sample = {
    feedRootPresent: true, documentReadyState: "complete", loadingIndicator: false,
    selectorCandidateCount: 0, structuralCandidateCount: 0, visibleSelectorCandidateCount: 0,
    visualHydrationRequired: false, visualHydrationReady: true,
    ...overrides,
  };
  const state = context.AkuCapturePrimitives.sourceReadinessState({
    availability: sample.availability, loginRequired: sample.loginRequired,
    visibleCandidateCount: sample.visibleSelectorCandidateCount,
    candidateCount: sample.selectorCandidateCount, structuralCandidateCount: sample.structuralCandidateCount,
    feedRootPresent: sample.feedRootPresent, loading: sample.loadingIndicator,
    documentReady: sample.documentReadyState === "complete",
  });
  return { ...sample, ...context.AkuSourceAdapters.assessReadiness("instagram", { ...sample, state }) };
}

function fallbackAllowed(readiness, overrides = {}) {
  return shouldUseInstagramStructuredFeedFallback({
    source: "instagram", configuredFallback: sourceDefinition("instagram").captureFallback.emptyShell,
    readiness, ...overrides,
  });
}

function feedWorkerFixture(readiness, scripts, recoverHiddenFeed = null, sendMessage = undefined, matchArticles = null) {
  const worker = fs.readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const start = worker.indexOf("async function prepareLoadedSourceTab(");
  const end = worker.indexOf("\nasync function assertTabLease(", start);
  assert.ok(start >= 0 && end > start);
  let executions = 0;
  let now = 0;
  const context = vm.createContext({
    AkuBridgeError, createTabLease, setTimeout, clearTimeout, sourceLabel: () => "Instagram",
    sourceHydrationTimeout, Date: { now: () => now }, delay: async ms => { now += ms; },
    probeSourceReadiness: async () => typeof readiness === "function" ? readiness(now) : { ...readiness },
    sourceAccessGranted: async () => true, shouldRetrySourceTab: () => false, createReadinessScroll: () => null,
    shouldCloseOpenedSourceTab: () => false, observationEvidenceBlockCount: () => 1,
    assertTabLease: async () => {}, completeFeedDocumentId: async () => "doc",
    pinFeedDocument: async tab => ({ tabId: tab.id, feedDocumentId: "fixture", boundUrl: tab.url }),
    sourceDefinition, shouldUseInstagramStructuredFeedFallback,
    recoverSourceReadiness: async () => ({ attempted: true }),
    resolveInstagramStructuredFeedInMainWorld, instagramStructuredFeedObservation,
    chrome: { tabs: { sendMessage }, scripting: { async executeScript(request) {
      if (request.world === "ISOLATED") {
        assert.deepEqual(Array.from(request.target.documentIds), ["fixture"]);
        return [{ frameId: 0, documentId: "fixture", result: matchArticles(...request.args) }];
      }
      executions += 1;
      assert.equal(request.world, "MAIN");
      assert.equal(request.target.tabId, 42);
      if (matchArticles) assert.deepEqual(Array.from(request.target.documentIds), ["fixture"]);
      const input = { ...request.args[0] };
      if (input.matchArticles) {
        assert.ok(input.deadline > now && input.deadline <= now + 1000);
        input.deadline = Date.now() + (input.deadline - now);
      }
      return [{ frameId: 0, documentId: "fixture", result: withScripts(scripts, () => request.func(input)) }];
    } } },
  });
  vm.runInContext(worker.slice(start, end), context, { filename: "service-worker.js" });
  for (const [from, to] of [
    ["async function waitForSourceReady(", "async function recoverSourceReadiness("],
    ["async function captureWithSourceTabRecovery(", "function windowedNavigationForTab("],
    ["async function capturePreparedSource(", "async function collectXStructuredMediaEvidence("],
  ]) {
    vm.runInContext(worker.slice(worker.indexOf(from), worker.indexOf(to)), context);
  }
  const prepare = (hydrationTimeoutMs, videoLookup, url, layoutDeadline) => context.prepareLoadedSourceTab(
    { id: 42, windowId: 1, active: true, url }, "instagram", Boolean(recoverHiddenFeed),
    { hydrationTimeoutMs, videoLookup, layoutDeadline, requireVisualHydration: false, restoreFocus: async () => ({ restored: true }),
      ownership: recoverHiddenFeed ? "managed" : "shared", recoverHiddenFeed }, {},
  );
  context.findOrOpenSourceTab = (...args) => prepare(args[7], args[10], args[5] || home, args[11]);
  return {
    get executions() { return executions; },
    async lookup(request, lease, guard = {}) {
      Object.assign(context, guard);
      const result = await context.collectStructuredFeedFallback(42, "instagram", readiness, request, lease);
      return { result, executions };
    },
    async collect() {
      const result = await context.collectStructuredFeedFallback(42, "instagram", readiness);
      return { result, executions };
    },
    prepare,
    capture(payload = {}, guard = {}) {
      Object.assign(context, guard);
      return context.captureWithSourceTabRecovery({ type: "collect_visible", payload: {
        source: "instagram", mode: "catch_up", ...payload,
      } });
    },
  };
}

function collectFallbackFixture(readiness, scripts) {
  return feedWorkerFixture(readiness, scripts).collect();
}

function stalledInstagram() {
  return {
    ...assessInstagramFixture({ structuralCandidateCount: 2, visibleStructuralCandidateCount: 2 }),
    instagramDOM: { articles: 2, permalinkLinks: 0, visibility: "hidden", focused: false },
    pageSample: { complete: true, route: "feed", notice: null,
      documentNavigation: { route: "feed", matchesCurrent: true, httpStatus: 200 } },
    layout: { complete: true, candidateCount: 2, samples: [1, 2].map(() =>
      ({ tag: "article", visible: true, busy: false, hasMedia: true })) },
  };
}

const home = "https://www.instagram.com/";
async function moveInstagram(pin) {
  const tab = { id: 42, windowId: 2, active: true, url: home };
  await pin(tab);
  return tab;
}

test("a persistent missing permalink gets one pinned, article-matched fallback after a move", async () => {
  const scripts = [sizedFeed(9000), secondFeed()];
  const worker = feedWorkerFixture(stalledInstagram(), scripts, moveInstagram, null, (posts, count) => {
    assert.equal(count, 2);
    assert.equal(posts.length, 2);
    return [1];
  });
  const result = await worker.prepare(15000, null, home, 21000);
  assert.equal(worker.executions, 1);
  assert.equal(result.lease.feedDocumentId, "fixture");
  assert.equal(result.readiness.state, "feed_hydrating");
  assert.equal(result.readiness.waitMs, 3000);
  assert.equal(result.readiness.instagramDOMReadiness.recovery.outcome, "moved");
  const { snapshots, coverage } = result.structuredFeedFallback;
  assert.deepEqual(snapshots[0].blocks.map(b => b.platformId), ["instagram:reel:LargeFeed_234"]);
  assert.equal(coverage.captureQuality.verdict, "usable_degraded");
  assert.equal(coverage.frontier.hasMoreCandidateSignal, false);
  assert.equal(coverage.structuredFeedEvidence.candidateCount, 1);
  assert.equal(coverage.structuredFeedEvidence.articleMatches, 1);
  assert.doesNotMatch(JSON.stringify(result.structuredFeedDiagnostics), /https?:|LargeFeed|aku\.example/);
});

test("a partial Instagram feed respects the initial delivery, pinned document and remaining key limit", async () => {
  const scripts = [sizedFeed(9000), secondFeed()];
  const worker = () => feedWorkerFixture(stalledInstagram(), scripts, moveInstagram, null, () => [1, 0]);
  const grant = { version: 2, source: "instagram", maxKeys: 5, deadlineMs: 30000, browserMs: 21000 };
  const delivery = { seq: 1, remainingKeys: 1, expiresAtMs: 21000, usedMs: 0 };
  const payload = { adapterGrant: grant, adapterDelivery: delivery };
  const stages = [];
  const obs = await worker().capture(payload, { assertTabLease: async (lease, stage) => {
    assert.equal(lease.feedDocumentId, "fixture");
    stages.push(stage);
  } });
  assert.deepEqual(stages, ["before_article_lookup", "readiness", "before_capture", "after_capture"]);
  assert.equal(obs.coverage.discoveredKeys, 1);
  assert.equal(obs.snapshots[0].qualityReports.length, 1);
  assert.equal(obs.snapshots[0].blocks[0].platformId, "instagram:reel:LargeFeed_234");
  await assert.rejects(worker().capture(payload, { assertTabLease: async (_, stage) => {
    if (stage === "readiness") throw new AkuBridgeError("wrong_page", stage, "Lost the document.");
  } }), error => error.code === "wrong_page");
  for (const invalid of [
    { acquisitionRound: 2 }, { mode: "capture_single_post" }, { targetUrl: home + "p/Other/" },
    { adapterGrant: { ...grant, version: 1 } }, { adapterGrant: { ...grant, source: "x" } },
    { adapterDelivery: { ...delivery, seq: 2 } }, { adapterDelivery: { ...delivery, remainingKeys: 0 } },
    { adapterDelivery: { ...delivery, usedMs: 18000 } },
  ]) {
    const f = worker();
    await assert.rejects(f.capture({ ...payload, ...invalid }), error => error.code === "source_readiness_failed");
    assert.equal(f.executions, 0);
  }
});

test("matching a partial feed rejects inconsistent identities, promotions and inferred routes", () => {
  const item = instagramItem({ code: "Mounted_123", username: "aku.example" });
  for (const patch of [{ shortcode: "Foreign_123" }, { is_ad: true }, { ad_id: "abc" }, { ad_metadata: {} },
    { product_type: "story" }, { product_type: undefined }, { sponsor_tags: [{}] }]) {
    const result = withScripts([JSON.stringify({ ...item, ...patch })],
      () => resolveInstagramStructuredFeedInMainWorld({ matchArticles: true }));
    assert.equal(result.candidates.length, 0);
  }
});

test("article matches reject conflicting records even after the output limit in either order", () => {
  const item = instagramItem({ code: "Mounted_123", username: "aku.example" });
  const unrelated = instagramItem({ code: "Unrelated_321", username: "other.example" });
  unrelated.image_versions2.candidates[0].url = "https://instagram.example.fbcdn.net/other.jpg";
  unrelated.video_versions[0].url = "https://instagram.example.fbcdn.net/other.mp4";
  const resolve = (rows, options = { matchArticles: true }) =>
    withScripts(rows.map(row => JSON.stringify(row)), () =>
      resolveInstagramStructuredFeedInMainWorld({ maxCandidates: 2, ...options }));
  for (const patch of [
    { user: { username: "other.example" } }, { product_type: "feed" },
    { link: "/p/Mounted_123/" }, { shortcode: "Different_321" },
    { is_paid_partnership: true }, { product_type: "ad" }, { sponsor_tags: [{}] },
    { is_ad: true }, { ad_id: "advert" }, { ad_metadata: {} },
    { code: "SamePhoto_456" },
  ]) {
    const conflict = { ...item, ...patch };
    for (const rows of [[item, unrelated, conflict], [conflict, unrelated, item]]) {
      const result = resolve(rows);
      assert.deepEqual(result.candidates.map(c => c.author), ["other.example"], JSON.stringify(patch));
      assert.equal(result.diagnostics.candidateCount, 1);
      assert.doesNotMatch(JSON.stringify(result.diagnostics), /Mounted|Unrelated|aku\.example|https:/);
    }
  }
  const repeat = { ...item, user: { ...item.user, username: "AKU.example" } };
  assert.equal(resolve([item, unrelated, repeat]).candidates.length, 2);
  assert.equal(resolve([item, unrelated, { ...item, product_type: "feed" }], {}).candidates.length, 2);
  const others = Array.from({ length: 4 }, (_, i) => instagramItem({ code: "Other_" + i, username: "other." + i }));
  const full = [item, ...others, { ...item, is_ad: true }];
  const afterLimit = resolve(full, { matchArticles: true, maxCandidates: 5 });
  assert.deepEqual(afterLimit.candidates.map(c => c.author), others.map(row => row.user.username));
  const mixed = resolve([[item, { code: item.code, is_paid_partnership: true }]]);
  assert.equal(mixed.candidates.length, 0);
});

test("a stalled Instagram script cannot hold the worker past its one-second article scan", async () => {
  const worker = feedWorkerFixture(stalledInstagram(), [sizedFeed(9000)], moveInstagram, null, () => [0]);
  let bounded = 0;
  await assert.rejects(worker.capture({
    adapterGrant: { version: 2, source: "instagram", maxKeys: 5, deadlineMs: 30000, browserMs: 21000 },
    adapterDelivery: { seq: 1, remainingKeys: 1, expiresAtMs: 21000, usedMs: 0 },
  }, {
    chrome: { scripting: { executeScript: () => new Promise(() => {}) } },
    setTimeout: (fn, delay) => { bounded++; assert.equal(delay, 1000); return setTimeout(fn, 0); },
  }), error => {
    assert.equal(error.code, "source_readiness_failed");
    assert.equal(error.details.structuredFeedFallback.outcome, "unverified_article");
    assert.equal(error.details.readiness.waitMs, 15000);
    return true;
  });
  assert.equal(bounded, 1);
});

test("a late native Instagram link wins and an unverified fallback preserves the ordinary deadline", async () => {
  const ready = { state: "feed_ready", visualHydrationReady: true };
  const stalled = stalledInstagram();
  for (const [readyAt, scans] of [[1500, 0], [2500, 0], [7500, 1]]) {
    const worker = feedWorkerFixture(ms => ms < readyAt ? stalled : ready,
      [sizedFeed(9000)], moveInstagram, null, () => []);
    const result = await worker.prepare(15000, null, home, 21000);
    assert.equal(result.structuredFeedFallback, null);
    assert.equal(result.readiness.waitMs, readyAt);
    assert.equal(worker.executions, scans);
  }
  const worker = feedWorkerFixture(stalled, [sizedFeed(9000)], moveInstagram, null, () => []);
  await assert.rejects(worker.prepare(15000, null, home, 21000), error => {
    assert.equal(error.code, "source_readiness_failed");
    assert.equal(error.details.readiness.waitMs, 15000);
    assert.equal(error.details.structuredFeedFallback.articleMatches, 0);
    return true;
  });
  assert.equal(worker.executions, 1);
});

test("the unlinked article path needs an isolated first delivery, a safe feed and capture time", async () => {
  const stalled = stalledInstagram();
  for (const [patch, deadline = 21000, recover = moveInstagram] of [
    [{}, null], [{}, 2000], [{}, 21000, null], [{}, 21000, async () => null],
    [{ loadingIndicator: true }], [{ state: "login_required" }], [{ state: "challenge_required" }],
    [{ state: "wrong_page" }], [{ state: "source_unavailable" }],
    [{ pageSample: { ...stalled.pageSample, notice: "login" } }],
    [{ instagramDOM: { ...stalled.instagramDOM, permalinkLinks: 1 } }],
    [{ instagramDOM: { ...stalled.instagramDOM, focused: true } }],
    [{ instagramDOM: { ...stalled.instagramDOM, visibility: "visible" } }],
    [{ selectorCandidateCount: 1 }], [{ layout: { complete: false } }],
  ]) {
    const worker = feedWorkerFixture({ ...stalled, ...patch }, [sizedFeed(9000)], recover, null, () => [0]);
    await assert.rejects(worker.prepare(15000, null, home, deadline));
    assert.equal(worker.executions, 0);
  }
});

function secondFeed() {
  return sizedFeed(9000).replaceAll("LargeFeed_123", "LargeFeed_234")
    .replace("poster.jpg", "second.jpg").replace("video.mp4", "second.mp4");
}

function sizedFeed(length) {
  const item = instagramItem({ code: "LargeFeed_123", username: "aku.example" });
  const padding = "x".repeat(length - JSON.stringify({ item, padding: "" }).length);
  return JSON.stringify({ item, padding });
}

test("Instagram bootstrap respects the grant and cannot replace a continuation", async () => {
  const scripts = [sizedFeed(9000), sizedFeed(9000).replaceAll("LargeFeed_123", "LargeFeed_234")];
  const worker = () => feedWorkerFixture(assessInstagramFixture(), scripts);
  assert.equal((await worker().capture()).coverage.candidateCount, 2);
  const payload = { adapterGrant: { source: "instagram", maxKeys: 1 },
    adapterDelivery: { seq: 1, remainingKeys: 1, expiresAtMs: 50000 } };
  const obs = await worker().capture(payload);
  assert.equal(obs.coverage.discoveredKeys, 1);
  assert.equal(obs.snapshots[0].blocks.length, 1);
  assert.equal(obs.snapshots[0].qualityReports.length, 1);
  payload.adapterDelivery.seq = 2;
  await assert.rejects(worker().capture(payload), /cannot resume/);
});

test("Instagram waits for late DOM readiness, exits early and honors a shorter budget", async () => {
  const shell = assessInstagramFixture();
  const ready = assessInstagramFixture({ structuralCandidateCount: 1, selectorCandidateCount: 1,
    visibleSelectorCandidateCount: 1 });
  const probe = ms => ({
    ...(ms >= 10_500 ? ready : shell),
    instagramDOM: { articles: Number(ms >= 10_250), permalinkLinks: Number(ms >= 10_500),
      visibility: ms < 1000 ? "hidden" : "visible", focused: false },
  });
  const result = await feedWorkerFixture(probe, []).prepare();
  assert.equal(result.structuredFeedFallback, null);
  const summary = result.readiness.instagramDOMReadiness;
  assert.equal(summary.timeoutMs, 15_000);
  assert.equal(summary.waitMs, 10_500);
  assert.equal(summary.firstSeenMs.main, 0);
  assert.equal(summary.firstSeenMs.visibleDocument, 1000);
  assert.equal(summary.firstSeenMs.articles, 10_250);
  assert.equal(summary.firstSeenMs.permalinkLinks, 10_500);
  assert.equal(summary.firstSeenMs.visibleCandidates, 10_500);
  assert.equal(summary.hiddenSamples, 4);
  const shorter = await feedWorkerFixture(probe, [sizedFeed(9000)]).prepare(10_000);
  assert.equal(shorter.readiness.waitMs, 10_000);
  assert.equal(shorter.structuredFeedDiagnostics.outcome, "candidates_found");
});

test("Instagram JSON coverage and failures retain bounded DOM diagnostics without raw page data", async () => {
  const shell = { ...assessInstagramFixture(), instagramDOM: {
    articles: 0, permalinkLinks: 2, visibility: "hidden", focused: false, url: "private-marker",
  } };
  const { coverage } = await feedWorkerFixture(shell, [sizedFeed(9000)]).capture();
  assert.equal(coverage.structuredFeedFallback.outcome, "candidates_found");
  const summary = coverage.instagramDOMReadiness;
  assert.equal(summary.waitMs, 15_000);
  assert.equal(summary.hiddenSamples, summary.samples);
  assert.equal(summary.last.permalinkLinks, 2);
  assert.equal(summary.last.candidates, 0);
  assert.equal(summary.firstSeenMs.articles, undefined);
  assert.equal(summary.firstSeenMs.permalinkLinks, 0);
  assert.equal(JSON.stringify(summary).includes("private-marker"), false);
  await assert.rejects(feedWorkerFixture(shell, []).prepare(), error => {
    assert.equal(error.details.readiness.instagramDOMReadiness.waitMs, 15_000);
    assert.equal(JSON.stringify(error.details).includes("private-marker"), false);
    return true;
  });
});

test("Instagram keeps JSON fallback and separate diagnostics before, during and after recovery", async () => {
  const shell = {
    ...assessInstagramFixture(),
    instagramDOM: { articles: 0, permalinkLinks: 0, visibility: "hidden", focused: false },
    pageSample: { complete: true, route: "feed", notice: null,
      documentNavigation: { route: "feed", matchesCurrent: true, httpStatus: 200 } },
  };
  for (const moved of [true, false]) {
    let attempts = 0;
    const recover = async (pin, observePaint) => {
      attempts++;
      if (!moved) return null;
      const tab = { id: 42, windowId: 2, active: true, url: "https://www.instagram.com/" };
      await pin(tab);
      await observePaint(1500, 1800, () => true);
      return tab;
    };
    const sendMessage = async (id, message, target) => {
      assert.equal(id, 42);
      assert.equal(target.documentId, "fixture");
      assert.equal(message.deadline, 1800);
      return { ok: true, sampledAt: 1600, readiness: {
        ...shell, instagramDOM: { ...shell.instagramDOM, visibility: "visible", articles: 1 },
      } };
    };
    const { coverage } = await feedWorkerFixture(shell, [sizedFeed(610_066)], recover, sendMessage).capture();
    const summary = coverage.instagramDOMReadiness;
    assert.equal(attempts, 1);
    assert.equal(summary.recovery.before.waitMs, 1500);
    assert.equal(summary.recovery.outcome, moved ? "moved" : "declined");
    assert.equal(summary.recovery.during.attempts, moved ? 1 : 0);
    assert.equal(summary.recovery.during.samples.length, moved ? 1 : 0);
    if (moved) {
      const sample = summary.recovery.during.samples[0];
      assert.equal(sample.elapsedMs, 100);
      assert.equal(sample.articles, 1);
      assert.equal(sample.visibility, "visible");
      assert.equal(summary.last.visibility, "hidden");
    }
    assert.equal(summary.recovery.totalWaitMs, moved ? 8_500 : 15_000);
    assert.equal(summary.waitMs, moved ? 7000 : 13_500);
    assert.equal(coverage.structuredFeedFallback.outcome, "candidates_found");
    assert.equal(coverage.captureQuality.verdict, "usable_degraded");
  }
});

test("Instagram worker accepts observed feed lengths through the new inclusive limit", async () => {
  const lengths = [512001, 610066, 621285, 550884, 577069, 547709, 543486, 542822, 583746, 548605, 534537, 1024000];
  for (const length of lengths) {
    const prepared = await feedWorkerFixture(assessInstagramFixture(), [sizedFeed(length)]).prepare();
    assert.equal(prepared.structuredFeedDiagnostics.outcome, "candidates_found");
    assert.equal(prepared.structuredFeedDiagnostics.inspectedBytes, length);
    assert.equal(prepared.structuredFeedFallback.snapshots[0].blocks.length, 1);
  }
});

test("Instagram reports a size failure separately while retaining the DOM assessment", async () => {
  const oversized = sizedFeed(1_024_001);
  const evidence = withScripts([oversized], () =>
    resolveInstagramStructuredFeedInMainWorld({ maxScriptBytes: 2_000_000 }));
  assert.equal(evidence.diagnostics.inspectedScriptCount, 0);
  await assert.rejects(feedWorkerFixture(assessInstagramFixture(), [oversized]).prepare(), error => {
    assert.equal(error.code, "instagram_feed_script_too_large");
    assert.equal(error.details.readiness.state, "selector_mismatch");
    const diagnostic = error.details.structuredFeedFallback;
    assert.equal(diagnostic.outcome, "script_too_large");
    assert.equal(diagnostic.parsedScriptCount, 0);
    assert.equal(diagnostic.maxScriptBytes, 1_024_000);
    assert.equal(diagnostic.lengthUnit, "utf16_code_units");
    assert.deepEqual(diagnostic.boundedReasons, ["max_script_bytes"]);
    return true;
  });
});

test("Instagram keeps mixed, empty and total-budget cases distinct from per-script failure", async () => {
  const oversized = sizedFeed(1_024_001);
  const prepare = scripts => feedWorkerFixture(assessInstagramFixture(), scripts).prepare();
  for (const scripts of [[], [oversized, sizedFeed(9000).slice(0, -1)]]) {
    await assert.rejects(prepare(scripts), error => {
      assert.equal(error.code, "source_readiness_failed");
      assert.equal(error.details.structuredFeedFallback.outcome, "no_candidates");
      return true;
    });
  }
  const mixed = await prepare([oversized, sizedFeed(9000)]);
  assert.equal(mixed.structuredFeedDiagnostics.outcome, "candidates_found");
  assert.equal(mixed.structuredFeedDiagnostics.oversizedScriptCount, 1);
  const limited = await prepare([sizedFeed(1_024_000), sizedFeed(976_001)]);
  assert.equal(limited.structuredFeedDiagnostics.inspectedScriptCount, 1);
  assert.deepEqual(limited.structuredFeedDiagnostics.boundedReasons, ["max_total_bytes"]);
});

test("route provenance distinguishes provider links from inferred routes and rejects conflicts", () => {
  function resolve(overrides) {
    const item = { ...instagramItem({ code: "Route_123", username: "aku.example" }), ...overrides };
    return withScripts([JSON.stringify(item)], () => resolveInstagramStructuredFeedInMainWorld());
  }
  for (const [fields, source, route] of [
    [{ link: "/reel/Route_123/" }, "structured_link", "reel"],
    [{}, "product_type", "reel"],
    [{ product_type: "feed" }, "product_type", "p"],
    [{ product_type: undefined }, "default_p", "p"],
  ]) {
    const block = instagramStructuredFeedObservation(resolve(fields)).snapshots[0].blocks[0];
    assert.equal(block.presentation.instagramRouteSource, source);
    assert.equal(block.platformId, "instagram:" + route + ":Route_123");
    assert.equal(block.permalink, "https://www.instagram.com/" + route + "/Route_123/");
  }
  for (const link of ["/p/Route_123/", "/reel/route_123/", "https://evil.invalid/reel/Route_123/", "https://www.instagram.com:444/reel/Route_123/"]) {
    assert.equal(resolve({ link }).candidates.length, 0);
  }
});

test("targeted Instagram lookup finds the requested post after five other owners just once", async () => {
  const readiness = { state: "feed_ready", documentReadyState: "complete", loadingIndicator: false };
  const scripts = Array.from({ length: 6 }, (_, i) => JSON.stringify(instagramItem({ code: "Post_" + i, username: "aku.example" })));
  const fixture = feedWorkerFixture(readiness, scripts);
  const lookup = { url: "https://www.instagram.com/p/Post_5/", deadline: Date.now() + 30000 };
  const lease = { tabId: 42, boundUrl: lookup.url };
  const { result } = await fixture.lookup(lookup, lease);
  assert.equal(result.diagnostics.otherOwnerCount, 5);
  assert.equal(result.diagnostics.videoLookup.shortcodeMatch, true);
  assert.equal(result.diagnostics.outcome, "candidates_found");
  assert.equal(result.observation.snapshots[0].blocks.length, 1);
  assert.match(result.observation.snapshots[0].blocks[0].platformId, /:Post_5$/);
  assert.equal((await fixture.lookup(lookup, lease)).executions, 1);
});

test("targeted lookup stops on unsafe readiness, changed owner, deadline and lost lease", async () => {
  const url = "https://www.instagram.com/p/Post_5/";
  const lease = { tabId: 42, boundUrl: url };
  const ready = { state: "feed_ready", documentReadyState: "complete", loadingIndicator: false };
  for (const change of [{ state: "login_required" }, { state: "challenge_required" }, { state: "wrong_page" },
    { documentReadyState: "loading" }, { loadingIndicator: true }]) {
    const f = feedWorkerFixture({ ...ready, ...change }, []);
    assert.equal((await f.lookup({ url, deadline: 500 }, lease)).executions, 0);
  }
  const f = feedWorkerFixture(ready, []);
  assert.equal((await f.lookup({ url, deadline: 0 }, lease)).executions, 0);
  assert.equal((await f.lookup({ url: url.replace("Post_5", "Post_6"), deadline: 100 }, lease)).executions, 0);
  await assert.rejects(f.lookup({ url, deadline: 500 }, lease, { assertTabLease: async () => { throw Error("lost"); } }), /lost/);
});

test("Instagram structured feed resolver returns bounded native post evidence", () => {
  const organic = instagramItem({ code: "ColdStart_123", username: "aku.example" });
  const promoted = instagramItem({ code: "Ad_123", username: "sponsor", productType: "ad" });
  const result = withScripts([JSON.stringify({ items: [organic, promoted] })], () =>
    resolveInstagramStructuredFeedInMainWorld({ maxCandidates: 5 }));

  assert.equal(result.resolverVersion, "instagram-structured-feed-v1");
  assert.equal(result.candidates.length, 1);
  assert.equal(result.diagnostics.rejectedPromotedCount, 1);
  assert.deepEqual(result.candidates[0], {
    candidateId: "instagram:post:ColdStart_123",
    platformId: "instagram:reel:ColdStart_123",
    routeSource: "product_type",
    permalink: "https://www.instagram.com/reel/ColdStart_123/",
    author: "aku.example",
    avatarUrl: "https://instagram.example.fbcdn.net/avatar.jpg?token=avatar",
    text: "Bounded caption from the signed-in Instagram home feed.",
    publishedAt: "2026-08-13T04:00:00.000Z",
    contentKind: "video",
    engagement: { like: "120", comment: "7" },
    media: [{
      kind: "video",
      url: "https://instagram.example.fbcdn.net/poster.jpg?token=poster",
      posterUrl: "https://instagram.example.fbcdn.net/poster.jpg?token=poster",
      playbackUrl: "https://instagram.example.fbcdn.net/video.mp4?token=video",
      playbackMode: "inline",
      width: 720,
      height: 1280,
      provenance: "instagram_structured_feed_json",
    }],
  });
});

test("Instagram structured feed resolver keeps image carousel source order through slide seven", () => {
  const item = instagramItem({ code: "CarouselFeed_123", username: "aku.example", productType: "carousel_container" });
  item.video_versions = [];
  item.carousel_media = Array.from({ length: 7 }, (_, index) => ({
    image_versions2: { candidates: [{
      width: 1080,
      height: 1350,
      url: `https://instagram.example.fbcdn.net/v/feed-slide-${index + 1}.heic?token=${index + 1}`,
    }] },
  }));

  const result = withScripts([JSON.stringify({ item })], () =>
    resolveInstagramStructuredFeedInMainWorld({ maxMediaPerCandidate: 20 }));

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].media.length, 7);
  assert.deepEqual(
    result.candidates[0].media.map((value) => value.url),
    item.carousel_media.map((_, index) => `https://instagram.example.fbcdn.net/v/feed-slide-${index + 1}.heic?token=${index + 1}`),
  );
});

test("structured feed observation is admissible but explicitly degraded", () => {
  const evidence = withScripts([JSON.stringify({ item: instagramItem({
    code: "ColdStart_456",
    username: "aku.example",
  }) })], () => resolveInstagramStructuredFeedInMainWorld());
  const observation = instagramStructuredFeedObservation(evidence, {
    capturedAt: "2026-08-13T05:00:00.000Z",
  });

  assert.equal(observation.snapshots.length, 1);
  assert.equal(observation.snapshots[0].blocks.length, 1);
  assert.equal(observation.snapshots[0].blocks[0].feedPosition, 1);
  assert.equal(observation.coverage.captureMethod, "instagram_structured_feed_json");
  assert.equal(observation.coverage.captureQuality.verdict, "usable_degraded");
  assert.equal(observation.coverage.observedBlockCount, 1);
});

test("Instagram structured feed resolver rejects hostile and oversized evidence", () => {
  const hostile = instagramItem({ code: "Unsafe_123", username: "aku.example" });
  hostile.image_versions2.candidates[0].url = "https://attacker.example/poster.jpg";
  hostile.video_versions[0].url = "https://attacker.example/video.mp4";
  hostile.user.profile_pic_url = "https://attacker.example/avatar.jpg";
  const oversized = `${"x".repeat(10_000)}\"image_versions2\"\"code\"`;
  const result = withScripts([JSON.stringify({ item: hostile }), oversized], () =>
    resolveInstagramStructuredFeedInMainWorld({ maxScriptBytes: 8_192 }));

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].avatarUrl, null);
  assert.deepEqual(result.candidates[0].media, []);
  assert.equal(result.diagnostics.rejectedScriptCount, 1);
  assert.equal(JSON.stringify(result).includes("attacker.example"), false);
});

test("Instagram structured feed resolver reports candidate rejection causes", () => {
  const incomplete = instagramItem({ code: "MissingImage_123", username: "aku.example" });
  incomplete.image_versions2.candidates = [];
  const result = withScripts([JSON.stringify({ item: incomplete })], () =>
    resolveInstagramStructuredFeedInMainWorld());

  assert.equal(result.candidates.length, 0);
  assert.equal(result.diagnostics.candidateRejectionCounts.missing_image_versions, 1);
});

test("Instagram structured feed fallback accepts the observed 300 KB bootstrap payload safely", () => {
  const payload = JSON.stringify({
    padding: "x".repeat(310_000),
    item: instagramItem({ code: "LargeBootstrap_123", username: "aku.example" }),
  });
  const accepted = withScripts([payload], () => resolveInstagramStructuredFeedInMainWorld({
    maxScriptBytes: 512_000,
  }));

  assert.equal(payload.length > 300_000, true);
  assert.equal(accepted.candidates.length, 1);
  assert.equal(accepted.diagnostics.largestMatchedScriptBytes, payload.length);
  assert.equal(accepted.diagnostics.oversizedScriptCount, 0);
  assert.deepEqual(accepted.diagnostics.boundedReasons, []);

  const rejected = withScripts([payload], () => resolveInstagramStructuredFeedInMainWorld({
    maxScriptBytes: 300_000,
  }));
  assert.equal(rejected.candidates.length, 0);
  assert.equal(rejected.diagnostics.oversizedScriptCount, 1);
  assert.equal(rejected.diagnostics.bounded, true);
  assert.deepEqual(rejected.diagnostics.boundedReasons, ["max_script_bytes"]);
});

function instagramItem({ code, username, productType = "clips" }) {
  return {
    code,
    user: {
      username,
      profile_pic_url: "https://instagram.example.fbcdn.net/avatar.jpg?token=avatar",
    },
    caption: { text: "Bounded caption from the signed-in Instagram home feed." },
    product_type: productType,
    media_type: 2,
    taken_at: Date.parse("2026-08-13T04:00:00.000Z") / 1_000,
    like_count: 120,
    comment_count: 7,
    sponsor_tags: [],
    image_versions2: { candidates: [{
      width: 640,
      height: 1136,
      url: "https://instagram.example.fbcdn.net/poster.jpg?token=poster",
    }] },
    video_versions: [{
      width: 720,
      height: 1280,
      url: "https://instagram.example.fbcdn.net/video.mp4?token=video",
    }],
  };
}

function withScripts(texts, callback) {
  const previous = globalThis.document;
  const nodes = texts.map((textContent) => ({ textContent }));
  globalThis.document = {
    querySelectorAll(selector) {
      return selector === 'script[type="application/json"]' || selector === "script:not([src])"
        ? nodes
        : [];
    },
  };
  try { return callback(); }
  finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

test("a coded Reels redirect admits only the requested post and preserves the native binding", async () => {
  const item = instagramItem({ code: "Secret_123", username: "aku.example" });
  item.user.pk = "123";
  item.pk = "456";
  const foreign = instagramItem({ code: "secret_123", username: "other" });
  const original = "https://www.instagram.com/reel/Secret_123/";
  for (const [path, link] of [
    ["reels/Secret_123/?source=private", undefined],
    ["reels/Secret_123#private", "/reels/Secret_123/"],
    ["p/Secret_123/", "/reel/Secret_123/"],
  ]) {
    const worker = feedWorkerFixture(assessInstagramFixture(), [foreign, { ...item, link }].map(x => JSON.stringify(x)));
    const prepared = await worker.prepare(15000, { url: original, deadline: Date.now() + 30000 }, "https://www.instagram.com/" + path);
    const d = prepared.structuredFeedDiagnostics;
    assert.equal(d.videoLookup.boundRoute, path.split("/")[0]);
    assert.equal(d.videoLookup.shortcodeMatch, true);
    assert.equal(d.otherOwnerCount, 1);
    assert.doesNotMatch(JSON.stringify(d), /secret_123|private|instagram\.com/i);
    const blocks = prepared.structuredFeedFallback.snapshots[0].blocks;
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].permalink, original);
    assert.equal(blocks[0].media[0].videoBinding, "ig1:Secret_123:123:456:456");
  }
});

test("plural Reels links never broaden unbound feed evidence or match an unrelated video", async () => {
  const code = "Video_X";
  const url = "https://www.instagram.com/reel/" + code + "/";
  const item = instagramItem({ code, username: "aku.example" });
  const ordinary = JSON.stringify({ ...item, link: "/reels/Video_X/" });
  assert.equal(withScripts([ordinary], () => resolveInstagramStructuredFeedInMainWorld()).candidates.length, 0);
  const scripts = ["/reels/", "/reels/video_X/", "/reels/Video_X/extra", "https://example.org/reels/Video_X/"]
    .map(link => JSON.stringify({ ...item, link }));
  scripts.push(JSON.stringify(instagramItem({ code: "Other", username: "other" })));
  const { result, executions } = await feedWorkerFixture(assessInstagramFixture(), scripts)
    .lookup({ url, deadline: Date.now() + 30000 }, { tabId: 42, boundUrl: url.replace("/reel/", "/reels/") });
  assert.equal(executions, 1);
  assert.equal(result.observation, null);
  assert.equal(result.diagnostics.otherOwnerCount, 1);
  assert.equal(result.diagnostics.candidateRejectionCounts.invalid_post_link, 4);
  assert.equal(result.diagnostics.outcome, "no_candidates");
});

test("targeted diagnostics distinguish an unrecognized route, a changed code and an unsafe tab without scanning", async () => {
  const url = "https://www.instagram.com/reel/SecretCode/?token=private";
  const lease = { tabId: 42, boundUrl: url };
  for (const [reason, request, tab, route, match] of [
    ["invalid_target", { url: "https://example.org/reel/SecretCode/" }, lease, "reel", null],
    ["unrecognized_tab_route", {}, { ...lease, boundUrl: "https://www.instagram.com/reels/?code=SecretCode" }, "reels", null],
    ["unrecognized_tab_route", {}, { ...lease, boundUrl: "https://www.instagram.com/reels/SecretCode/more" }, "reels", null],
    ["unrecognized_tab_route", {}, { ...lease, boundUrl: "https://www.instagram.com/reels/Secret%43ode/" }, "reels", null],
    ["unrecognized_tab_route", {}, { ...lease, boundUrl: "https://instagram.com.evil.invalid/reels/SecretCode/" }, "other", null],
    ["unrecognized_tab_route", {}, { ...lease, boundUrl: "https://instagram.com@evil.invalid/reels/SecretCode/" }, "other", null],
    ["shortcode_mismatch", {}, { ...lease, boundUrl: "https://instagram.com/reels/secretCode/" }, "reels", false],
    ["invalid_target", { url: url.replace("/reel/", "/reels/") }, lease, "reel", null],
    ["unrecognized_tab_route", {}, { ...lease, boundUrl: url.replace("instagram.com", "example.org") }, "other", null],
    ["shortcode_mismatch", {}, { ...lease, boundUrl: url.replace("SecretCode", "secretCode") }, "reel", false],
    ["lease_missing", {}, null, "missing", null],
    ["tab_mismatch", {}, { ...lease, tabId: 43 }, "reel", true],
    ["already_used", { used: true }, lease, "reel", true],
    ["deadline_before_lookup", { deadline: 0 }, lease, "reel", true],
  ]) {
    const { result, executions } = await feedWorkerFixture(assessInstagramFixture(), [])
      .lookup({ url, deadline: 200, ...request }, tab);
    const d = result.diagnostics;
    assert.equal(executions, 0);
    assert.equal(result.observation, null);
    assert.equal(d.attempted, false);
    assert.equal(d.reason, reason);
    assert.equal(d.videoLookup.boundRoute, route);
    assert.equal(d.videoLookup.shortcodeMatch, match);
    assert.equal(d.videoLookup.remainingMs, request.deadline ?? 200);
    assert.doesNotMatch(JSON.stringify(d), /secretcode|private|instagram\.com/i);
  }
});

test("targeted lookup records both route directions and distinguishes a completed empty scan", async () => {
  for (const [from, to] of [["reel", "p"], ["p", "reel"]]) {
    const url = "https://www.instagram.com/" + from + "/SecretCode/";
    const tab = { tabId: 42, boundUrl: url.replace("/" + from + "/", "/" + to + "/") };
    const { result, executions } = await feedWorkerFixture(assessInstagramFixture(), [])
      .lookup({ url, deadline: 200 }, tab);
    assert.equal(executions, 1);
    assert.equal(result.diagnostics.outcome, "no_candidates");
    assert.deepEqual({ ...result.diagnostics.videoLookup }, {
      targetRoute: from, boundRoute: to, shortcodeMatch: true, startRemainingMs: 200, remainingMs: 200,
    });
    assert.doesNotMatch(JSON.stringify(result.diagnostics), /secretcode/i);
  }
});

test("deadline and document checks discard the result and retain the lookup stage", async () => {
  const url = "https://www.instagram.com/reel/SecretCode/";
  const tab = { tabId: 42, boundUrl: url.replace("/reel/", "/reels/") };
  for (const reason of ["deadline_before_scan", "deadline_after_scan", "document_changed"]) {
    let now = 10, checks = 0;
    const { result, executions } = await feedWorkerFixture(assessInstagramFixture(), [])
      .lookup({ url, deadline: 120 }, tab, {
        Date: { now: () => now },
        assertTabLease: async (_, stage) => {
          if (stage === "after_video_lookup" && reason === "deadline_after_scan") now = 121;
        },
        completeFeedDocumentId: async () => {
          if (reason === "deadline_before_scan") now = 120;
          return String(++checks);
        },
      });
    assert.equal(executions, Number(reason !== "deadline_before_scan"));
    assert.equal(result.observation, null);
    assert.equal(result.diagnostics.reason, reason);
    assert.equal(result.diagnostics.videoLookup.startRemainingMs, 110);
    assert.equal(result.diagnostics.videoLookup.remainingMs, reason === "document_changed" ? 110 : 0);
  }
});

test("targeted readiness failure preserves the rejection and reports the lookup gate", async () => {
  const url = "https://www.instagram.com/reel/SecretCode/";
  const worker = feedWorkerFixture(assessInstagramFixture(), []);
  await assert.rejects(worker.prepare(15000, { url, deadline: 30000 }, "https://www.instagram.com/reels/"), error => {
    assert.equal(error.code, "source_readiness_failed");
    const d = error.details.structuredFeedFallback;
    assert.equal(d.reason, "unrecognized_tab_route");
    assert.equal(d.videoLookup.targetRoute, "reel");
    assert.equal(d.videoLookup.boundRoute, "reels");
    assert.ok(d.videoLookup.remainingMs > 0 && d.videoLookup.remainingMs <= 15000);
    return true;
  });
  const lost = new AkuBridgeError("tab_stale", "readiness", "Lost tab", { previous: true });
  await assert.rejects(worker.lookup({ url, deadline: 30000 }, { tabId: 42, boundUrl: url },
    { assertTabLease: async () => { throw lost; } }), error => {
    assert.equal(error, lost);
    assert.equal(error.details.previous, true);
    assert.equal(error.details.structuredFeedFallback.reason, "lease_before_scan");
    return true;
  });
});

test("both Instagram resolvers preserve bound poster twins and reject a foreign carousel child", async () => {
  const { resolveInstagramStructuredMediaInMainWorld } = await import("../instagram-main-world-media-resolver.js");
  const post = instagramItem({ code: "Mixed_123", username: "fixture" });
  post.pk = "500";
  post.user.pk = "100";
  post.media_type = 8;
  post.product_type = "carousel_container";
  const child = pk => ({ pk, media_type: 2, image_versions2: post.image_versions2 });
  const foreign = { ...child("503"), user: { pk: "101" }, video_versions: post.video_versions };
  for (const resolve of [resolveInstagramStructuredMediaInMainWorld, resolveInstagramStructuredFeedInMainWorld]) {
    const run = children => withScripts([JSON.stringify({ items: [{ ...post, carousel_media: children }] })],
      () => resolve().candidates[0]?.media ?? []);
    const twins = run([child("501"), child("502")]);
    assert.deepEqual(twins.map(m => m.videoBinding), ["ig1:Mixed_123:100:500:501", "ig1:Mixed_123:100:500:502"]);
    assert.ok(twins.every(m => m.kind === "video" && m.playbackMode === "native"));
    for (const bad of [foreign, { ...foreign, user: undefined, id: "503_101" }]) {
      assert.deepEqual(run([child("501"), bad]), twins.slice(0, 1));
      assert.deepEqual(run([bad]), []);
    }
  }
});

test("feed and media resolvers prefer a non-elapsed video in the same child", async t => {
  const { resolveInstagramStructuredMediaInMainWorld } = await import("../instagram-main-world-media-resolver.js");
  t.mock.method(Date, "now", () => 0x70000000 * 1000);
  const item = instagramItem({code:"Fresh_123", username:"example"});
  const video = (query,width) => ({width,height:720,url:"https://s.cdninstagram.com/"+width+".mp4"+query});
  const small = video("?oe=70000001",640), large = video("?oe=70000000",1080);
  for (const resolve of [resolveInstagramStructuredMediaInMainWorld, resolveInstagramStructuredFeedInMainWorld]) {
    const run = videos => withScripts([JSON.stringify({items:[{...item,video_versions:videos}]})],()=>resolve().candidates[0].media);
    for (const list of [[small,large],[large,small]]) assert.equal(run(list)[0].playbackUrl,small.url);
    assert.equal(run([large,video("?oe=60000000",640)])[0].playbackUrl,large.url);
    for (const q of ["","?oe=na","?oe=60000000&oe=60000000","?oe=00000000"]) {
      const unknown=video(q,1080);
      assert.equal(run([small,unknown])[0].playbackUrl,unknown.url);
    }
    const children=[large,small].map((v,i)=>({media_type:2,video_versions:[v],image_versions2:{candidates:[{width:720,height:720,url:"https://s.cdninstagram.com/"+i+".jpg"}]}}));
    const result=withScripts([JSON.stringify({items:[{...item,media_type:8,carousel_media:children}]})],()=>resolve().candidates[0].media);
    assert.deepEqual(result.map(v=>v.playbackUrl),[large.url,small.url]);
  }
});
