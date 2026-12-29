import test from "node:test";
import assert from "node:assert/strict";
import { recoverSourceFreshness } from "../source-freshness-recovery.js";

test("an active X tab reveals an already-visible pending-content control", async () => {
  const result = await recoverSourceFreshness({
    source: "x",
    pendingContentPolicy: "reveal_if_present",
    sameTabMutationAllowed: true,
    probe: sequence([probe("x", { pending: true, label: "Show 70 posts" })]),
    activate: async () => false,
    reveal: async () => ({
      evidence: "feed_fingerprint_changed",
      label: "Show 70 posts",
      preActionScrollY: 420,
    }),
  });
  assert.equal(result.outcome, "pending_content_revealed");
  assert.equal(result.pendingContentAction, "activated");
  assert.equal(result.feedMutation, true);
  assert.equal(result.preActionScrollY, 420);
});

test("a stale X tab wakes before revealing content returned by the server", async () => {
  const clock = fakeClock();
  let activated = false;
  const result = await recoverSourceFreshness({
    source: "x",
    backgroundAtDispatch: true,
    pendingContentPolicy: "reveal_if_present",
    sameTabMutationAllowed: true,
    probe: sequence([
      probe("x", { visibility: "hidden", fingerprint: "old" }),
      probe("x", { visibility: "visible", fingerprint: "old", pending: true, label: "Show 12 posts" }),
    ]),
    activate: async () => { activated = true; return true; },
    reveal: async () => ({
      evidence: "feed_fingerprint_changed",
      label: "Show 12 posts",
      preActionScrollY: 0,
    }),
    ...clock,
  });
  assert.equal(activated, true);
  assert.equal(result.wakeAttempted, true);
  assert.equal(result.activated, true);
  assert.equal(result.outcome, "pending_content_revealed");
});

test("a stale LinkedIn tab accepts an automatically changed feed after wake", async () => {
  const clock = fakeClock();
  const result = await recoverSourceFreshness({
    source: "linkedin",
    backgroundAtDispatch: true,
    pendingContentPolicy: "reveal_if_present",
    sameTabMutationAllowed: true,
    probe: sequence([
      probe("linkedin", { visibility: "hidden", fingerprint: "old" }),
      probe("linkedin", { visibility: "visible", fingerprint: "new" }),
    ]),
    activate: async () => true,
    reveal: async () => { throw new Error("reveal should not be used"); },
    ...clock,
  });
  assert.equal(result.outcome, "feed_changed_after_wake");
  assert.equal(result.verification, "feed_change");
  assert.equal(result.feedMutation, false);
});

test("adapter wake contract supplies a bounded no-change terminal outcome", async () => {
  const clock = fakeClock();
  const stable = probe("linkedin", { visibility: "visible", fingerprint: "same" });
  const result = await recoverSourceFreshness({
    source: "linkedin",
    backgroundAtDispatch: true,
    probe: sequence([probe("linkedin", { visibility: "hidden", fingerprint: "same" }), stable]),
    activate: async () => true,
    reveal: async () => null,
    ...clock,
  });
  assert.equal(result.outcome, "adapter_wake_settled");
  assert.equal(result.verification, "adapter_wake_contract");
  assert.ok(result.probeCount > 1);
});

test("an unfocused Chrome window may remain document-hidden after valid tab activation", async () => {
  const clock = fakeClock();
  const hidden = probe("x", { visibility: "hidden", fingerprint: "same" });
  const result = await recoverSourceFreshness({
    source: "x",
    backgroundAtDispatch: true,
    probe: sequence([hidden]),
    activate: async () => true,
    reveal: async () => null,
    ...clock,
  });
  assert.equal(result.outcome, "adapter_wake_settled");
  assert.equal(result.documentVisibleObserved, false);
  assert.equal(result.activated, true);
});

test("pending content without reveal authority fails as freshness unavailable", async () => {
  await assert.rejects(
    recoverSourceFreshness({
      source: "linkedin",
      pendingContentPolicy: "detect_only",
      sameTabMutationAllowed: false,
      probe: sequence([probe("linkedin", { pending: true, label: "New posts" })]),
      activate: async () => false,
      reveal: async () => null,
    }),
    (error) => error.code === "freshness_unavailable" && error.stage === "source_freshness",
  );
});

test("follow-up acquisition preserves its prior frontier without wake or reveal", async () => {
  let activated = false;
  const result = await recoverSourceFreshness({
    source: "x",
    acquisitionRound: 2,
    backgroundAtDispatch: true,
    probe: sequence([probe("x", { visibility: "hidden" })]),
    activate: async () => { activated = true; return true; },
    reveal: async () => null,
  });
  assert.equal(activated, false);
  assert.equal(result.outcome, "follow_up_preserved");
  assert.equal(result.wakeAttempted, false);
});

function newFeed(overrides = {}) {
  const sample = probe("instagram", { visibility: "hidden" });
  return {
    ...sample,
    visibleCandidateCount: 2,
    strategy: { ...sample.strategy, stableNewFeedMs: 1250, wakeObservationMs: 3500, probeIntervalMs: 250 },
    ...overrides,
  };
}

function checkNewFeed(samples, options = {}) {
  return recoverSourceFreshness({
    source: "instagram", opened: true, managedFeedReady: true,
    probe: sequence(samples), activate: async () => false,
    ...fakeClock(), ...options,
  });
}

test("new managed feed settles only after repeated stable evidence", async () => {
  const result = await checkNewFeed([newFeed()]);
  assert.equal(result.waitMs, 1250);
  assert.equal(result.probeCount, 6);
  assert.equal(result.evidence, "stable_new_feed");
  assert.equal(result.outcome, "new_tab_ready");
  assert.equal(result.feedMutation, false);
});

test("missing or unstable evidence keeps the full wake window", async () => {
  for (const change of [
    { feedFingerprint: "" }, { visibleCandidateCount: 0 }, { visibleCandidateCount: 1 },
    { documentVisibility: "visible" }, { scrollY: 150 }, { pendingContentDetected: undefined },
  ]) {
    const result = await checkNewFeed([newFeed(), newFeed(change), newFeed()]);
    assert.equal(result.waitMs, 3500);
  }
  for (const sample of [
    newFeed({ feedFingerprint: "" }), newFeed({ visibleCandidateCount: 0 }),
    newFeed({ strategy: { ...newFeed().strategy, stableNewFeedMs: undefined } }),
  ]) assert.equal((await checkNewFeed([sample])).waitMs, 3500);
  assert.equal((await checkNewFeed([newFeed()], { managedFeedReady: false })).waitMs, 3500);
  assert.equal((await checkNewFeed([newFeed()], { opened: false, backgroundAtDispatch: true })).waitMs, 3500);
  assert.equal((await checkNewFeed([newFeed()], { acquisitionRound: 2 })).waitMs, 0);
});

test("feed changes and pending controls take precedence at the early boundary", async () => {
  const stable = Array(5).fill(newFeed());
  const changed = await checkNewFeed([...stable, newFeed({ feedFingerprint: "new" })]);
  assert.equal(changed.outcome, "feed_changed_after_wake");
  await assert.rejects(checkNewFeed([...stable, newFeed({ pendingContentDetected: true })]),
    { code: "freshness_unavailable" });
});

function probe(source, {
  visibility = "visible",
  fingerprint = "feed-a",
  pending = false,
  label = "",
} = {}) {
  return {
    source,
    strategy: {
      version: `${source}-freshness-v1`,
      wakeWhenBackground: true,
      settledWakeIsCurrent: true,
      wakeObservationMs: 500,
      probeIntervalMs: 100,
    },
    documentVisibility: visibility,
    pendingContentDetected: pending,
    pendingContentLabel: label,
    feedFingerprint: fingerprint,
    scrollY: 0,
  };
}

function sequence(values) {
  let index = 0;
  return async () => values[Math.min(index++, values.length - 1)];
}

function fakeClock() {
  let value = 0;
  return {
    now: () => value,
    delay: async (milliseconds) => { value += milliseconds; },
  };
}

function checkXFeed(changes, options = {}) {
  const sample = probe("x", { visibility: "hidden", fingerprint: "12345|67890" });
  const feed = { ...sample, visibleCandidateCount: 2, fingerprintByID: true,
    strategy: { ...sample.strategy, version: "x-freshness-v2", stableNewFeedMs: 2750,
      wakeObservationMs: 3500, probeIntervalMs: 250 } };
  return checkNewFeed(changes.map(change => ({ ...feed, ...change })), { source: "x", ...options });
}

test("X4 shortens a stable managed Home only, without persisting primary IDs", async () => {
  const result = await checkXFeed([{}]);
  assert.equal(result.evidence, "stable_new_feed");
  assert.equal(result.waitMs, 2750);
  assert.equal(result.probeCount, 12);
  assert.equal(result.feedMutation, false);
  assert.equal(JSON.stringify(result).includes("12345"), false);
  for (const options of [{ managedFeedReady: false }, { opened: false, backgroundAtDispatch: true }]) {
    assert.equal((await checkXFeed([{}], options)).waitMs, 3500);
  }
  const followUp = await checkXFeed([{ pendingContentDetected: true }], {
    acquisitionRound: 2, activate: () => assert.fail("wake"), reveal: () => assert.fail("reveal"),
  });
  assert.equal(followUp.outcome, "follow_up_preserved");
  assert.equal(followUp.waitMs, 0);
});

test("X4 does not count reordering, disappearance or incomplete identities as new posts", async () => {
  for (const change of [
    { feedFingerprint: "67890|12345" }, { feedFingerprint: "67890", visibleCandidateCount: 1 },
    { feedFingerprint: "" }, { fingerprintByID: undefined, feedFingerprint: "new text" },
    { scrollY: 40 }, { documentVisibility: "visible" },
  ]) {
    const result = await checkXFeed([{}, change, {}]);
    assert.equal(result.waitMs, 3500);
    assert.equal(result.feedChanged, false);
  }
  assert.equal((await checkXFeed([{ feedFingerprint: "" }, {}])).waitMs, 3500);
});

test("X4 handles changes and pending controls at 2750ms and later when evidence was uncertain", async () => {
  const boundary = Array(11).fill({});
  const changed = { feedFingerprint: "11111|12345" };
  assert.equal((await checkXFeed([...boundary, changed])).outcome, "feed_changed_after_wake");
  const late = await checkXFeed([{}, { feedFingerprint: "" }, ...boundary, changed]);
  assert.equal(late.waitMs, 3250);
  assert.equal(late.outcome, "feed_changed_after_wake");
  const pending = { pendingContentDetected: true, pendingContentLabel: "Show 3 posts" };
  await assert.rejects(checkXFeed([...boundary, pending]), { code: "freshness_unavailable" });
  let reveals = 0;
  const result = await checkXFeed([...boundary, pending], {
    sameTabMutationAllowed: true, pendingContentPolicy: "reveal_if_present",
    reveal: async () => { reveals++; return { evidence: "feed_fingerprint_changed" }; },
  });
  assert.equal(reveals, 1);
  assert.equal(result.outcome, "pending_content_revealed");
});

test("LinkedIn shortens only a stable newly opened managed feed", async () => {
  const sample = probe("linkedin", { visibility: "hidden" });
  const feed = { ...sample, visibleCandidateCount: 2, strategy: { ...sample.strategy,
    version: "linkedin-freshness-v3", stableNewFeedMs: 1500, wakeObservationMs: 4000, probeIntervalMs: 250 } };
  const check = (samples, options) => checkNewFeed(samples, { source: "linkedin", ...options });
  const result = await check([feed]);
  assert.equal(result.evidence, "stable_new_feed");
  assert.equal(result.waitMs, 1500);
  assert.equal(result.probeCount, 7);
  assert.equal(result.feedMutation, false);
  for (const change of [{ visibleCandidateCount: 1 }, { documentVisibility: "visible" },
    { scrollY: 20 }, { feedFingerprint: "" }, { pendingContentDetected: undefined }]) {
    assert.equal((await check([feed, { ...feed, ...change }, feed])).waitMs, 4000);
  }
  assert.equal((await check([feed], { managedFeedReady: false })).waitMs, 4000);
  assert.equal((await check([feed], { opened: false, backgroundAtDispatch: true })).waitMs, 4000);
  assert.equal((await check([feed], { acquisitionRound: 2 })).outcome, "follow_up_preserved");
  const before = Array(6).fill(feed);
  assert.equal((await check([...before, { ...feed, feedFingerprint: "feed-b" }])).outcome,
    "feed_changed_after_wake");
  await assert.rejects(check([...before, { ...feed, pendingContentDetected: true }]),
    { code: "freshness_unavailable" });
});
