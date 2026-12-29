import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { createReadinessScroll } from "../managed-readiness-scroll.js";
import { sourceDefinition } from "../source-catalog.js";
import { isCanonicalFeedUrl } from "../source-tab-policy.js";
import { createTabLease, validateTabLease, AkuBridgeError } from "../bridge-runtime-policy.js";

const config = sourceDefinition("x").readiness;
const payload = { source: "x", mode: "catch_up", scrolls: 2, captureLeaseId: "session" };
const sample = {
  state: "feed_hydrating", documentReadyState: "complete", loadingIndicator: false,
  feedRootPresent: true, selectorCandidateCount: 3, visibleStructuralCandidateCount: 2,
  visibleSelectorCandidateCount: 0, windowVisibleSelectorCandidateCount: 0,
  candidateRejections: { visibleRejected: 2 },
};
const { normalizeCapturePlan, readinessScrollDistance } = globalThis.AkuBoundedCapturePolicy;

test("readiness scroll is opt-in and unavailable for targets, follow-ups or a zero budget", () => {
  for (const changes of [{ targetUrl: "https://x.com/fixture/status/123" }, { mode: "capture_single_post" },
    { acquisitionRound: 2 }, { scrolls: 0 }, { foregroundAuthorized: true }, { captureLeaseId: null }]) {
    assert.equal(createReadinessScroll({ ...payload, ...changes }, config), null);
  }
  for (const source of ["linkedin", "instagram", "facebook"]) {
    assert.equal(createReadinessScroll({ ...payload, source }, sourceDefinition(source).readiness), null);
  }
});

test("readiness scroll respects hydration, rejected candidates and the existing deadline", async () => {
  const scroll = createReadinessScroll(payload, config);
  const later = Date.now() + 10000;
  await scroll.attempt(sample, 1499, later, assert.fail);
  await scroll.attempt(sample, 2000, Date.now() + 100, assert.fail);
  for (const change of [{ state: "feed_ready" }, { state: "challenge_required" }, { state: "login_required" },
    { state: "wrong_page" }, { loadingIndicator: true }, { availability: { state: "unavailable" } },
    { feedRootPresent: false }, { visibleSelectorCandidateCount: 1 }, { windowVisibleSelectorCandidateCount: 1 },
    { candidateRejections: null }, { selectorCandidateCount: 0 }]) {
    await scroll.attempt({ ...sample, ...change }, 2000, later, assert.fail);
  }
  assert.equal(scroll.evidence, null);
  const viewport = { top: 100, bottom: 500, left: 20, right: 650 };
  const rect = { top: 525, width: 100, height: 85, left: 30, right: 130 };
  assert.equal(readinessScrollDistance(rect, viewport), 401);
  for (const change of [{ height: 0 }, { left: 900 }, { top: 499 }, { top: 2000 }]) {
    assert.equal(readinessScrollDistance({ ...rect, ...change }, viewport), 0);
  }
});

test("readiness scroll never repeats, including after a dropped response or a tab retry", async () => {
  for (const [outcome, remaining] of [["not_authorized", 2], ["no_target", 2], ["unconfirmed", 1], ["requested", 1]]) {
    const scroll = createReadinessScroll(payload, config);
    let calls = 0;
    for (let i = 0; i < 3; i++) {
      await scroll.attempt(sample, 2000, Date.now() + 5000, async (_, reserve) => {
        calls++;
        if (outcome === "not_authorized") return null;
        reserve();
        if (outcome === "unconfirmed") throw Error("lost response");
        return { ok: true, moved: outcome === "requested" };
      });
    }
    assert.equal(calls, 1);
    assert.equal(scroll.evidence.outcome, outcome);
    assert.equal(scroll.evidence.operation, "readiness_scroll");
    const sourceReadiness = { candidateScroll: scroll.evidence };
    assert.equal(normalizeCapturePlan({ ...payload, sourceReadiness }).scrolls, remaining);
    assert.equal(normalizeCapturePlan({ ...payload, sourceReadiness, scrolls: 0 }).scrolls, 0);
  }
});

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
function simulate({ ownership = "managed", replacement = false, settle = true } = {}) {
  const tab = { id: 12, windowId: 8, active: true, url: "https://x.com/home", status: "complete" };
  const calls = [];
  const start = Date.now();
  let elapsed = 0;
  const context = vm.createContext({
    sourceDefinition, createTabLease, isCanonicalFeedUrl, validateTabLease, AkuBridgeError,
    sourceHydrationTimeout: () => 3000, sourceLabel: () => "X",
    Date: { now: () => start + elapsed }, delay: async ms => { elapsed += ms; },
    probeSourceReadiness: async () => settle && calls.length
      ? { state: "feed_ready", visualHydrationReady: elapsed >= 2250 }
      : { ...sample },
    collectStructuredFeedFallback: async () => null,
    windowedNavigationForTab: () => ({}), restoreTabFocus: async () => {},
    managedCaptureWindow: { withManagedFeed: async (src, lease, id, fn) =>
      src === "x" && lease === "session" && id === tab.id ? fn(tab) : null },
    chrome: {
      scripting: { executeScript: async () => [{ frameId: 0, result: true,
        documentId: replacement && calls.length ? "new" : "pinned" }] },
      tabs: { get: async () => tab, sendMessage: async (id, message, target) => {
        calls.push({ id, message, target, elapsed });
        return { ok: true, moved: true };
      } },
    },
  });
  vm.runInContext(worker.slice(worker.indexOf("async function completeFeedDocumentId("),
    worker.indexOf("async function collectStructuredFeedFallback(")) +
    worker.slice(worker.indexOf("function isSourceCaptureReady("),
      worker.indexOf("async function recoverSourceReadiness(")), context);
  const result = context.prepareSourceTab(tab, "x", true, {
    ownership, requireVisualHydration: true, readinessScroll: createReadinessScroll(payload, config),
  });
  return { result, calls };
}

test("readiness scroll pins delivery, waits for hydration and revalidates the document", async () => {
  const { calls, result } = simulate();
  const prepared = await result;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].elapsed, 1500);
  assert.equal(calls[0].target.documentId, "pinned");
  assert.equal(calls[0].message.type, "AKU_BROWSER_REVEAL_READY_CANDIDATE");
  assert.equal(prepared.readiness.waitMs, 2250);
  assert.equal(prepared.lease.feedDocumentId, "pinned");
  assert.equal(prepared.readiness.candidateScroll.outcome, "requested");
  await assert.rejects(simulate({ replacement: true }).result, { code: "wrong_page" });
});

test("readiness scroll cannot force admission or touch shared tabs", async () => {
  for (const ownership of ["managed", "shared"]) {
    const { calls, result } = simulate({ ownership, settle: false });
    await assert.rejects(result, error => {
      assert.equal(error.code, "source_readiness_failed");
      assert.equal(error.details.readiness.waitMs, 3000);
      assert.equal(error.details.readiness.candidateScroll?.reserved, ownership === "managed" ? true : undefined);
      return true;
    });
    assert.equal(calls.length, ownership === "managed" ? 1 : 0);
  }
});

test("readiness evidence only retains allowlisted reasons and bounded geometry", async () => {
  for (const moved of [false, true]) {
    const scroll = createReadinessScroll(payload, config);
    await scroll.attempt(sample, 2000, Date.now() + 5000, async (_, reserve) => {
      reserve();
      return { ok: true, moved, reason: moved ? "requested" : "too_far", targetTopPx: 3709, viewportHeightPx: 917,
        distancePx: moved ? 3668 : -1, url: "private" };
    });
    assert.equal(scroll.evidence.reason, moved ? "requested" : "too_far");
    assert.equal(scroll.evidence.targetTopPx, 3709);
    assert.equal(scroll.evidence.viewportHeightPx, 917);
    assert.equal(scroll.evidence.distancePx, moved ? 3668 : undefined);
    assert.equal(scroll.evidence.reserved, moved);
    assert.equal(scroll.evidence.url, undefined);
  }
  const scroll = createReadinessScroll(payload, config);
  await scroll.attempt(sample, 2000, Date.now() + 5000, async (_, reserve) => {
    reserve();
    return { ok: true, moved: false, reason: "private", targetTopPx: 999999, distancePx: "private" };
  });
  assert.equal(scroll.evidence.reason, undefined);
  assert.equal(scroll.evidence.targetTopPx, undefined);
  assert.equal(scroll.evidence.distancePx, undefined);
});

test("X3 keeps one readiness reservation and requires a remaining half-screen step", async () => {
  const input = { ...payload, scrollFraction: 0.5, adapterGrant: { version: 2, source: "x" }, adapterDelivery: { seq: 1 } };
  for (const change of [{ scrolls: 1 }, { scrollFraction: 0.8 }, { source: "linkedin" }, { adapterGrant: null }]) {
    assert.equal(createReadinessScroll({ ...input, ...change }, config).preserveLeadIn, false);
  }
  const scroll = createReadinessScroll(input, config);
  assert.equal(scroll.preserveLeadIn, true);
  await scroll.attempt(sample, 2000, Date.now() + 5000, async (_, reserve) => {
    reserve();
    return { ok: true, moved: true, reason: "requested", leadInPx: 434, private: "ignored" };
  });
  assert.equal(scroll.evidence.leadInPx, 434);
  assert.equal(scroll.evidence.private, undefined);
  assert.equal(normalizeCapturePlan({ ...input, sourceReadiness: { candidateScroll: scroll.evidence } }).scrolls, 1);
});

test("extended reach is opt-in and bounded even with an invalid adapter limit", () => {
  const viewport = { top: 0, bottom: 917, left: 0, right: 929 };
  const rect = { top: 3709, height: 96, width: 566, left: 210, right: 776 };
  assert.equal(readinessScrollDistance(rect, viewport), 0);
  assert.equal(readinessScrollDistance(rect, viewport, Infinity), 0);
  assert.equal(readinessScrollDistance(rect, viewport, 4), 3668);
  assert.equal(readinessScrollDistance({ ...rect, top: 5000 }, viewport, 4), 0);
});
