import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { planFeedReload, reloadStalledFeed, xFeedStallProbe } from "../managed-feed-reload.js";
import { hiddenFeedNeedsRender, linkedInMoveProbe, linkedInStallProbe } from "../managed-load-recovery-policy.js";
import { AkuBridgeError, createTabLease, validateTabLease } from "../bridge-runtime-policy.js";
import { sourceDefinition, sourceHydrationTimeout, matchPatternsFor } from "../source-catalog.js";
import { sourceAccessGranted } from "../source-access-policy.js";
import { chooseSourceTab, expectedFeedUrl, isCanonicalFeedUrl } from "../source-tab-policy.js";
import { planCaptureVisibility } from "../capture-visibility-policy.js";
import { captureRequiresVisualHydration } from "../capture-readiness-policy.js";
import { createCaptureSurfaceReporter } from "../capture-surface-reporting.js";
import { shouldRetrySourceTab } from "../tab-recovery-policy.js";

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
const section = (start, end) => worker.slice(worker.indexOf(start), worker.indexOf(end, worker.indexOf(start)));
function payload(source, now) {
  return { source, mode: "catch_up", captureLeaseId: "fixture", acquisitionRound: 1, sameTabMutationAllowed: true,
    captureVisibilityPolicy: "adaptive_fidelity", adapterGrant: { version: 2, source, browserMs: 23512,
      deadlineMs: now + 65000, maxKeys: 8 }, adapterDelivery: { seq: 1, usedMs: 0, usedKeys: 0,
      remainingKeys: 8, final: false, expiresAtMs: now + 24000 } };
}

function sample(source) {
  const li = source === "linkedin";
  const pageSample = { complete: true, visibleCandidates: 0, route: li ? "feed_variant" : "feed",
    documentNavigation: { matchesCurrent: !li, route: "feed", httpStatus: 200 },
    viewport: { truncated: false, checked: 32, counts: { buttons: 0, links: 0, frames: 0, progress: 0, text: 0, media: 1 } } };
  const base = { source, pageSample, runtimeRevision: "test", adapterVersion: sourceDefinition(source).adapterVersion,
    state: li ? "feed_not_visible" : "feed_hydrating", documentReadyState: "complete", loadingIndicator: false,
    feedRootPresent: true, selectorCandidateCount: li ? 3 : 0, visibleSelectorCandidateCount: 0,
    windowVisibleSelectorCandidateCount: 0, structuralCandidateCount: li ? 3 : 9, visibleStructuralCandidateCount: li ? 0 : 2 };
  if (li) return { ...base, layout: { complete: true, candidateCount: 3, samples: Array.from({ length: 3 }, () =>
    ({ busy: false, visible: false, childElementCount: 6, layoutAncestors: { suppressed: { reason: "display_none", depth: 18 } } })) } };
  return { ...base, diagnosis: "post_evidence_unhydrated", visualHydrationReady: false,
    candidateRejections: { visibleRejected: 2, missingAuthor: 2, missingText: 2, missingPermalink: 2, missingMediaOrQuote: 1 },
    sharedDOMShadow: { code: "no_valid_candidates", rejections: { missing_identity: 2 } },
    layout: { complete: false, candidateCount: 9, samples: [2, 0].map(n => ({
      tag: "article", busy: false, hasTime: false, visible: true, articleLinks: { complete: true, distinctArticleStatusIDs: n },
    })) } };
}

test("reload requires unspent first Adaptive grant, explicit mutation permission and capture reserve", () => {
  const p = payload("x", 0);
  assert.equal(planFeedReload(p, 0).until, 21512);
  for (const patch of [{ mode: "detail" }, { captureVisibilityPolicy: "quiet" }, { captureLeaseId: null },
    { acquisitionRound: 2 }, { foregroundAuthorized: true }, { targetUrl: "https://x.com/user/status/1" },
    { sameTabMutationAllowed: false }, { adapterGrant: null }, { adapterDelivery: null },
    ...[{ version: 1 }, { source: "linkedin" }, { deadlineMs: 6900 }, { browserMs: undefined }]
      .map(v => ({ adapterGrant: { ...p.adapterGrant, ...v } })),
    ...[{ seq: 2 }, { usedMs: 1 }, { usedKeys: 1 }, { final: true }, { remainingKeys: 0 }, { expiresAtMs: 5000 }]
      .map(v => ({ adapterDelivery: { ...p.adapterDelivery, ...v } }))]) {
    assert.equal(planFeedReload({ ...p, ...patch }, 0), null);
  }
  assert.equal(planFeedReload(payload("instagram", 0), 0), null);
});

test("X needs stable identity rejection, no usable offscreen post and room for a reload", () => {
  const x = sample("x");
  const probe = xFeedStallProbe(0, 12000);
  for (let now = 0; now < 4000; now += 250) assert.equal(probe(x, now), null);
  assert.equal(probe(x, 4000).reason, "persistent_missing_identity");
  assert.equal(probe(x, 5000), null);
  assert.equal(probe(x, 5250), null);
  assert.equal(probe({ ...x, loadingIndicator: true }, 5500), null);
  assert.equal(probe(x, 5750), null);
  for (const patch of [{ selectorCandidateCount: 1 }, { state: "challenge_required" }, { state: "login_required" },
    { feedRootPresent: false }, { layout: null }, { layout: { samples: [] } },
    { candidateRejections: { ...x.candidateRejections, missingPermalink: 1 } },
    { pageSample: { ...x.pageSample, notice: "blocking" } }, { recoveryHint: {} }]) {
    const guard = xFeedStallProbe(0, 12000);
    for (let now = 0; now <= 6000; now += 250) assert.equal(guard({ ...x, ...patch }, now), null);
  }
  const late = xFeedStallProbe(0, 8500);
  for (let now = 0; now <= 5000; now += 250) assert.equal(late(x, now), null);
});

test("the shadow report cannot enable or suppress X recovery", () => {
  for (const shadow of [null, { code: "ready" }]) {
    const x = { ...sample("x"), sharedDOMShadow: shadow };
    const probe = xFeedStallProbe(0, 12000);
    for (let t = 0; t < 4000; t += 250) probe(x, t);
    assert.equal(probe(x, 4000).reason, "persistent_missing_identity");
    x.layout.samples[0].articleLinks.distinctArticleStatusIDs = 1;
    for (let t = 4250; t < 7000; t += 250) assert.equal(probe(x, t), null);
  }
});

// Drive the production command, managed-tab selection, readiness polls and
// document binding. Only browser APIs and the final extraction are simulated.
function fixture(t, source, changes = {}) {
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  const p = { ...payload(source, now), openIfMissing: true, sourceHydrationTimeoutMs: source === "x" ? 12000 : 18000 };
  const state = { opens: 0, moves: 0, reloads: 0, probes: 0, layoutReplies: 0, extractions: 0, doc: "old" };
  const url = source === "x" ? "https://x.com/home" : "https://www.linkedin.com/feed/foryou/";
  const tab = { id: 11, windowId: 20, active: true, url, status: "complete" };
  const ready = { state: "feed_ready", source, feedRootPresent: true, visibleSelectorCandidateCount: 2,
    visualHydrationReady: true, runtimeRevision: "test", adapterVersion: sourceDefinition(source).adapterVersion };
  const chrome = {
    permissions: { contains: async () => !(changes.revoked && state.probes) },
    tabs: {
      query: async () => [], get: async () => ({ ...tab }),
      sendMessage: async (id, msg, target) => {
        assert.equal(id, tab.id);
        assert.equal(target.documentId, state.doc);
        if (msg.type === "AKU_BROWSER_LINKEDIN_PAINT_SAMPLE") return { ok: true, visible: false };
        if (msg.type === "AKU_BROWSER_LINKEDIN_LAYOUT_RETRY") {
          state.layoutReplies++;
          return { ok: true, resizeDispatched: msg.requestLayout, sample: sample(source) };
        }
        assert.equal(msg.type, "AKU_BROWSER_PROBE_SOURCE_READY");
        return { ok: true, readiness: changes.before ?? sample(source) };
      },
    },
    scripting: { executeScript: async ({ target, func, args }) => {
      assert.equal(target.tabId, tab.id);
      const frame = { frameId: 0, documentId: state.doc, result: true };
      if (target.documentIds) {
        assert.deepEqual(target.documentIds, ["old"]);
        const location = { href: url, reload: () => {
          state.reloads++;
          if (!changes.sameDoc) state.doc = "new";
          if (changes.drift) tab.url = "https://example.org/other";
        } };
        const window = {}; window.top = window;
        const document = { visibilityState: changes.visible ? "visible" : "hidden", readyState: "complete",
          hasFocus: () => Boolean(changes.focus), querySelectorAll: () => changes.modal ? [{ checkVisibility: () => true }] : [] };
        frame.result = vm.runInNewContext("(" + func.toString() + ")(...args)", { location, window, document, args, Date });
        if (changes.lostAck) throw new Error("document closed");
      } else if (func.name === "reloadedDocument") {
        const window = {}; window.top = window;
        frame.result = vm.runInNewContext("(" + func.toString() + ")(...args)", {
          location: { href: tab.url }, args, window, document: { readyState: "complete", visibilityState: "hidden", hasFocus: () => false },
          performance: { getEntriesByType: () => [{ type: changes.navType ?? "reload" }] },
        });
      }
      return [frame];
    } },
  };
  const managedCaptureWindow = {
    windowIds: async () => [],
    prepare: async () => {
      state.opens++;
      return { opened: !changes.reused, tab: { ...tab }, lifecycleEvents: [], verifyFocus: async () => ({ restored: true }),
        recoverHiddenFeed: async (pin, paint) => {
          state.moves++;
          await pin(tab);
          for (let i = 0; i < 3; i++) { await paint(now, now + 300, () => true); now += 100; }
          tab.windowId = 31;
          return { ...tab };
        } };
    },
    withManagedFeed: async (s, id, tabId, operation, options) => {
      assert.deepEqual([s, id, tabId, options.minimizedOnly], [source, p.captureLeaseId, tab.id, true]);
      if (changes.unowned || changes.lostOwner && state.reloads || changes.userOpened && state.userOpened) return null;
      return operation({ ...tab });
    },
  };
  const context = vm.createContext({
    chrome, managedCaptureWindow, Date, setTimeout, clearTimeout, delay: async ms => { now += ms; },
    sourceDefinition, sourceHydrationTimeout, sourceAccessGranted, matchPatternsFor, planCaptureVisibility,
    chooseSourceTab, expectedFeedUrl, isCanonicalFeedUrl, captureRequiresVisualHydration, createTabLease,
    AkuBridgeError, validateTabLease, hiddenFeedNeedsRender, linkedInMoveProbe, linkedInStallProbe,
    xFeedStallProbe, planFeedReload, reloadStalledFeed, shouldRetrySourceTab,
    ...createCaptureSurfaceReporter({}), readerWindow: { currentWindowId: async () => 80 },
    bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { [source]: sourceDefinition(source).adapterVersion } }),
    waitForTabComplete: async () => {}, createReadinessScroll: () => null, shouldCloseOpenedSourceTab: () => false,
    sourceLabel: () => source, shouldUseInstagramStructuredFeedFallback: () => false, observationEvidenceBlockCount: () => 1,
    probeSourceReadiness: async () => {
      state.probes++;
      if (state.doc === "new" && changes.userOpened) state.userOpened = true;
      if (changes.readyAt && now - 100000 >= changes.readyAt) return { ...ready };
      return state.doc === "new" && !changes.stalled ? { ...ready, ...changes.after } : sample(source);
    },
    capturePreparedSource: async (_, prepared) => {
      state.extractions++;
      state.prepared = prepared;
      return { coverage: {} };
    },
  });
  vm.runInContext(section("async function captureWithSourceTabRecovery(", "async function observeXRecaptureRoute(") +
    section("async function findOrOpenSourceTab(", "async function deliverStructuredMediaEvidence(") +
    section("async function completeFeedDocumentId(", "async function recoverSourceReadiness("), context);
  return { state, run: () => context.captureWithSourceTabRecovery({ type: "collect_visible", payload: p }) };
}

for (const source of ["x", "linkedin"]) {
  test(source + " reuses one managed tab and binds extraction to a new document", async t => {
    const { state, run } = fixture(t, source);
    await run();
    assert.equal(state.opens, 1);
    assert.equal(state.reloads, 1);
    assert.equal(state.moves, source === "linkedin" ? 1 : 0);
    assert.equal(state.layoutReplies, source === "linkedin" ? 3 : 0);
    assert.equal(state.extractions, 1);
    const { lease, tab, readiness } = state.prepared;
    assert.equal(readiness.managedFeedReload.outcome, "ready");
    assert.equal(validateTabLease(lease, tab, "old").valid, false);
    assert.equal(validateTabLease(lease, tab, "new").valid, true);
    assert.doesNotMatch(JSON.stringify(readiness.managedFeedReload), /https:|fixture|documentId/);
    assert.ok(readiness.waitMs < (source === "x" ? 12000 : 18000));
  });

  test(source + " never treats a successful reload as post evidence or repeats recovery", async t => {
    const { state, run } = fixture(t, source, { stalled: true });
    await assert.rejects(run(), error => {
      assert.equal(error.code, "source_readiness_failed");
      assert.equal(error.details.readiness.managedFeedReload.outcome, "unresolved");
      assert.equal(error.details.readiness.waitMs, source === "x" ? 12000 : 18000);
      return true;
    });
    assert.deepEqual([state.reloads, state.opens, state.extractions], [1, 1, 0]);
  });
}

for (const key of ["focus", "visible", "modal", "unowned", "revoked", "reused"]) {
  test("X refuses reload on " + key, async t => {
    const { state, run } = fixture(t, "x", { [key]: true });
    await assert.rejects(run(), { code: "source_readiness_failed" });
    assert.equal(state.reloads, 0);
    assert.equal(state.extractions, 0);
  });
}
for (const options of [{ drift: true }, { sameDoc: true }, { lostOwner: true }, { navType: "navigate" }, { userOpened: true }]) {
  test("LinkedIn stops on " + Object.keys(options)[0], async t => {
    const { state, run } = fixture(t, "linkedin", options);
    await assert.rejects(run(), error => {
      assert.equal(error.details.managedFeedReload.outcome, "failed");
      return true;
    });
    assert.deepEqual([state.reloads, state.opens, state.extractions], [1, 1, 0]);
  });
}
test("a dropped reload reply is reconciled from the new document without a second request", async t => {
  const { state, run } = fixture(t, "x", { lostAck: true });
  await run();
  assert.equal(state.reloads, 1);
  assert.equal(state.prepared.lease.feedDocumentId, "new");
});

test("progress during the pinned recheck returns to ordinary readiness without reloading", async t => {
  const { state, run } = fixture(t, "x", { before: { ...sample("x"), loadingIndicator: true }, readyAt: 4500 });
  await run();
  assert.equal(state.reloads, 0);
  assert.equal(state.prepared.readiness.managedFeedReload.reason, "state_changed");
});

for (const after of [{ state: "feed_empty" }, { visibleSelectorCandidateCount: 0 }, { visualHydrationReady: false }]) {
  test("X rejects an incomplete refreshed feed: " + JSON.stringify(after), async t => {
    const { state, run } = fixture(t, "x", { after });
    await assert.rejects(run(), error => {
      assert.equal(error.code, "source_readiness_failed");
      assert.equal(error.details.readiness.managedFeedReload.outcome, "unresolved");
      return true;
    });
    assert.equal(state.extractions, 0);
  });
}

test("a normally hydrating X feed never pays for reload or document rebind", async t => {
  const { state, run } = fixture(t, "x", { readyAt: 3250 });
  await run();
  assert.equal(state.reloads, 0);
  assert.equal(state.prepared.readiness.managedFeedReload, undefined);
  assert.equal(state.prepared.lease.feedDocumentId, undefined);
});

test("the original LinkedIn route must still be a suppressed feed redirect at recheck", async t => {
  const before = sample("linkedin");
  before.pageSample.documentNavigation.matchesCurrent = true;
  const { state, run } = fixture(t, "linkedin", { before, readyAt: 4500 });
  await run();
  assert.equal(state.reloads, 0);
  assert.equal(state.prepared.readiness.managedFeedReload.reason, "state_changed");
});
