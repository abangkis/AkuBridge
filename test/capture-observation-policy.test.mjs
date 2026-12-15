import test from "node:test";
import assert from "node:assert/strict";
import {
  linkedInDeliveryFrame,
  emptyCaptureDiagnostics,
  observationEvidenceBlockCount,
} from "../capture-observation-policy.js";

test("observation evidence count is summed across bounded snapshots", () => {
  assert.equal(observationEvidenceBlockCount({
    snapshots: [{ blocks: [{ evidenceKey: "one" }] }, { blocks: [] }, { blocks: [{ evidenceKey: "two" }] }],
  }), 2);
  assert.equal(observationEvidenceBlockCount({ snapshots: [{ blocks: [] }] }), 0);
});

test("empty capture diagnostics preserve selector and readiness evidence without post content", () => {
  const details = emptyCaptureDiagnostics({
    source: "facebook",
    snapshots: [{
      adapterVersion: "facebook-dom-v12",
      selectorStrategy: "div[aria-posinset]",
      selectorCounts: { "div[aria-posinset]": 2 },
      selectorCandidateCount: 2,
      visibleContainerCount: 0,
      blocks: [],
    }],
    coverage: {
      adapterHealth: { state: "degraded", selectorCounts: { "div[aria-posinset]": 2 } },
      sourceReadinessState: "feed_not_visible",
      sourceReadinessWaitMs: 25000,
      captureVisibilityMode: "managed_window",
      snapshotCount: 1,
      observedBlockCount: 0,
    },
  });
  assert.deepEqual(details, {
    source: "facebook",
    adapterVersion: "facebook-dom-v12",
    adapterState: "degraded",
    selectorStrategy: "div[aria-posinset]",
    selectorCounts: { "div[aria-posinset]": 2 },
    selectorCandidateCount: 2,
    visibleSelectorCandidateCount: 0,
    readinessState: "feed_not_visible",
    readinessWaitMs: 25000,
    captureVisibilityMode: "managed_window",
    captureSurfaceReason: null,
    snapshotCount: 1,
    observedBlockCount: 0,
    captureFailureReason: "candidates_not_visible_or_not_observed",
    candidateDiagnostics: null,
    captureQuality: null,
    structuredFeedFallback: null,
  });
});

test("LinkedIn offers progress only for a usable frontier under the current grant", () => {
  const payload = {
    source: "linkedin",
    adapterGrant: { version: 2, source: "linkedin", grantId: "g", deadlineMs: 9000, browserMs: 5000, maxKeys: 3 },
    adapterDelivery: { seq: 1, usedMs: 0, usedKeys: 0, final: false },
  };
  const frontier = { hasMoreCandidateSignal: true, anchorKeys: ["key"] };
  const observation = {
    snapshots: [{ blocks: [{ permalink: "key" }, { permalink: "key" }] }],
    coverage: { performedScrolls: 1, frontier },
  };
  const frame = (ms = 100, now = 500) => linkedInDeliveryFrame(payload, observation, ms, now);
  assert.equal(linkedInDeliveryFrame({}, observation, 1, 1), null);
  assert.equal(linkedInDeliveryFrame({ ...payload, source: "x" }, observation, 1, 1), null);
  assert.deepEqual(frame(), { version: 2, grantId: "g", seq: 1, browserMs: 100, stop: "progress" });
  assert.equal(frame(5000).stop, "exhausted");
  assert.equal(frame(1, 9000).stop, "exhausted");
  frontier.hasMoreCandidateSignal = false;
  assert.equal(frame().stop, "no_gain");
  frontier.hasMoreCandidateSignal = true;
  frontier.anchorKeys = [];
  assert.equal(frame().stop, "no_gain");
  payload.adapterDelivery = { seq: 2, usedMs: 100, usedKeys: 1, final: true };
  assert.deepEqual(frame(), { version: 2, grantId: "g", seq: 2, browserMs: 200, stop: "complete" });
});

test("a prior anchor costs no extra slot, and the claim deadline wins over batch time", () => {
  const payload = {
    source: "linkedin",
    adapterGrant: { version: 2, source: "linkedin", grantId: "g", deadlineMs: 95000, browserMs: 25000, maxKeys: 3 },
    adapterDelivery: { seq: 2, usedMs: 15000, usedKeys: 1, final: true, expiresAtMs: 24000, priorIdentities: ["old"] },
  };
  const observation = {
    snapshots: [{ blocks: [{ platformId: "old" }, { platformId: "new" }] }],
    coverage: {},
  };
  const frame = now => linkedInDeliveryFrame(payload, observation, 100, now);
  assert.equal(frame(23999).stop, "complete");
  assert.equal(frame(24000).stop, "exhausted");
  observation.coverage.scrollStopReason = "adapter_exhausted";
  assert.equal(frame(23000).stop, "exhausted");
});
