import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { linkedInCommandTiming, linkedInDeliveryFrame } from "../capture-observation-policy.js";

const context = vm.createContext({ URL });
vm.runInContext(readFileSync(new URL("../bounded-capture-policy.js", import.meta.url), "utf8"), context);
const policy = context.AkuBoundedCapturePolicy;
const payload = {
  source: "linkedin",
  adapterGrant: { version: 2, grantId: "pilot", source: "linkedin", maxKeys: 4, browserMs: 18000, deadlineMs: 20000 },
  adapterDelivery: { seq: 1, usedMs: 0, usedKeys: 0, remainingKeys: 4, expiresAtMs: 18000 },
};
const plain = { author: "Writer", text: "A substantial LinkedIn update with sufficient exact text for reliable identity reconciliation." };
const post = { ...plain, platformId: "linkedin:share:1", permalink: "https://www.linkedin.com/feed/update/urn:li:share:1/" };
const other = { ...post, platformId: "linkedin:share:2", permalink: "https://www.linkedin.com/feed/update/urn:li:share:2/" };

function replay(blocks) {
  const ledger = policy.deliveryWindow(payload);
  const snapshots = blocks.map(block => {
    const before = ledger.discovered;
    const accepted = ledger.take([block]);
    return { blocks: accepted, newCandidateCount: ledger.discovered - before };
  });
  const frontier = { anchorKeys: ["anchor"], hasMoreCandidateSignal: snapshots.at(-1).newCandidateCount > 0 };
  const coverage = { performedScrolls: 2, discoveredKeys: ledger.discovered, frontier };
  return { counts: snapshots.map(s => s.newCandidateCount), slots: ledger.discovered,
    stop: linkedInDeliveryFrame(payload, { snapshots, coverage }, 100, 100).stop };
}

test("D4: losing or recovering the native ID does not spend another slot or signal progress", () => {
  for (const blocks of [[post, plain], [plain, post]]) {
    assert.deepEqual(replay(blocks), { counts: [1, 0], slots: 1, stop: "no_gain" });
  }
  assert.deepEqual(replay([plain, post, other]), { counts: [1, 0, 1], slots: 2, stop: "progress" });
});

test("D4: conflicting native IDs, ambiguous text and metadata stay separate", () => {
  assert.deepEqual(replay([post, other, plain]).counts, [1, 1, 1]);
  assert.deepEqual(replay([post, { ...plain, author: "Other" }]).counts, [1, 1]);
  assert.deepEqual(replay([{ ...post, text: "short" }, { ...plain, text: "short" }]).counts, [1, 1]);
  assert.deepEqual(replay([{ ...post, contentKind: "text" }, { ...plain, contentKind: "video" }]).counts, [1, 1]);
  assert.deepEqual(replay([{ ...post, publishedAt: "t1" }, { ...plain, publishedAt: "t2" }]).counts, [1, 1]);
});

test("D4: a duplicate leaves the last slot available for new evidence", () => {
  const ledger = policy.deliveryWindow({ ...payload, adapterDelivery: { ...payload.adapterDelivery, remainingKeys: 2 } });
  assert.deepEqual(ledger.take([post, plain, other, { platformId: "third" }]), [post, plain, other]);
  assert.equal(ledger.discovered, 2);
  assert.equal(ledger.full(), true);
});

test("P5: worker timing uses command-local spans and leaves unknown residuals unset", () => {
  const coverage = { sourceReadinessWaitMs: 2400, sourceFreshness: { waitMs: 1550 }, elapsedMs: 6500,
    adapterFrame: { browserMs: 26100 }, linkedInTiming: { settleMs: 2800 } };
  assert.deepEqual(linkedInCommandTiming(coverage, 12000), { commandMs: 12000, otherWorkerMs: 1550 });
  assert.equal(linkedInCommandTiming(coverage, 10000).otherWorkerMs, null);
  assert.equal(linkedInCommandTiming({ ...coverage, sourceFreshness: {} }, 12000).otherWorkerMs, null);
});
