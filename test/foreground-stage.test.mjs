import test from "node:test";
import assert from "node:assert/strict";
import { requestedStage, runForegroundStage } from "../diagnostics/foreground-stage.js";
import { sourceDefinition } from "../source-catalog.js";
import { observeCapture } from "../diagnostics/passive-capture.js";

test("foreground stages require a single explicit development marker", () => {
  for (const name of ["freshness", "permalinks", "combined", "expansion", "both", "passive"]) {
    const action = { type: "open_source", requestId: name + "_capture_" + "a".repeat(32) };
    assert.equal(requestedStage(action, { mode: "development" }),
      ["freshness", "permalinks", "combined", "expansion"].includes(name) ? name : null);
    assert.equal(requestedStage(action, { mode: "production" }), null);
  }
});

async function exercise(name, focus = true, interrupt = false) {
  let ms = 0, listener, onRoute;
  const calls = [];
  let batch;
  const tab = { id: 1, windowId: 2, active: true, url: "https://www.linkedin.com/feed/", status: "complete" };
  const browser = {
    runtime: { id: "test", onMessage: {
      addListener(fn) { listener = fn; }, removeListener() { listener = null; },
    } },
    windows: { get: async () => ({ focused: true, state: "normal" }) },
    tabs: {
      onUpdated: { addListener(fn) { onRoute = fn; }, removeListener() { onRoute = null; } },
      get: async () => tab,
      sendMessage: async (id, msg, options) => {
        assert.equal(id, 1);
        assert.equal(options.frameId, 0);
        if (msg.type === "AKU_BROWSER_PASSIVE_SAMPLE") return {
          ok: true, adapterVersion: sourceDefinition("linkedin").adapterVersion,
          sample: { visible: true, documentFocused: focus && ms >= 500, state: "feed_ready" },
        };
        calls.push(msg.step);
        if (name === "combined") {
          batch ??= msg.batch;
          assert.ok(batch);
          assert.equal(batch, msg.batch);
        }
        if (msg.step === "expand" || msg.step === "expansion") return { ok: true, value: {
          controlWait: msg.step === "expansion" ? { initial: 0, firstControlMs: 250, final: 1, elapsedMs: 4000 } : null,
          cards: [{ state: "expanded", expanded: true, restore: "expanded_restored" }],
        } };
        if (msg.step === "probe") return { ok: true, value: {
          source: "linkedin", feedFingerprint: "private", pendingContentDetected: true,
          strategy: { wakeWhenBackground: true, probeIntervalMs: 100 },
        } };
        for (const tabId of [9, 1]) listener({ type: "AKU_BROWSER_STAGE_CLICK", kind: "button", focused: true },
          { id: "test", tab: { id: tabId }, frameId: 0 });
        if (interrupt === true || interrupt === msg.step) {
          tab.url = "https://www.linkedin.com/preload/";
          onRoute(id, { url: tab.url });
          throw new Error("lost");
        }
        if (msg.step === "reveal") return { ok: true, value: { evidence: "feed_fingerprint_changed" } };
        return { ok: true, value: { candidates: 2, direct: 0, recovered: 1, attempted: 2, blocked: 0 } };
      },
    },
  };
  const result = await observeCapture(browser, tab, "linkedin",
    (elapsed, exited) => runForegroundStage(browser, tab, "linkedin", name, elapsed, exited),
    { now: () => ms, delay: async dt => { ms += dt; } });
  assert.ok(!listener && !onRoute);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  return { result, calls };
}

test("foreground gate requires document focus", async () => {
  const { result, calls } = await exercise("freshness", false);
  assert.deepEqual(calls, []);
  assert.equal(result.failure, "foreground_feed_not_ready");
});

test("freshness observes and reveals once without recovery", async () => {
  const { result, calls } = await exercise("freshness");
  assert.deepEqual(calls, ["probe", "probe", "reveal"]);
  assert.equal(result.execution.startedMs, 500);
  assert.equal(result.execution.outcome, "pending_content_revealed");
  assert.equal(result.execution.clicks.length, 1);
});

test("permalink recovery runs once without freshness", async () => {
  const { result, calls } = await exercise("permalinks");
  assert.deepEqual(calls, ["permalinks"]);
  assert.equal(result.execution.counts.recovered, 1);
});

test("stage interruption preserves prior clicks and route without retrying", async () => {
  const { result, calls } = await exercise("permalinks", true, true);
  assert.deepEqual(calls, ["permalinks"]);
  assert.equal(result.execution.clicks.length, 1);
  assert.equal(result.execution.outcome, "interrupted");
  assert.equal(result.routes.at(-1).route, "preload");
});

test("isolated expansion requires focus and dispatches no freshness or permalink requests", async () => {
  assert.deepEqual((await exercise("expansion", false)).calls, []);
  const { calls, result } = await exercise("expansion");
  assert.deepEqual(calls, ["expansion"]);
  assert.equal(result.execution.cards[0].expanded, true);
  assert.equal(result.execution.controlWait.firstControlMs, 250);
});

test("combined uses a single batch and runs expansion last", async () => {
  const { result, calls } = await exercise("combined");
  assert.deepEqual(calls, ["probe", "probe", "reveal", "permalinks", "expand"]);
  assert.deepEqual(result.execution.stages.map(s => s.name), ["freshness", "permalinks", "expand"]);
  assert.equal(result.execution.stages[2].cards[0].restore, "expanded_restored");
  assert.equal(result.execution.outcome, "completed");
});

test("combined never expands after navigation during permalink recovery", async () => {
  const { result, calls } = await exercise("combined", true, "permalinks");
  assert.deepEqual(calls, ["probe", "probe", "reveal", "permalinks"]);
  assert.equal(result.execution.outcome, "interrupted");
  assert.equal(result.routes.at(-1).route, "preload");
});
