import test from "node:test";
import assert from "node:assert/strict";
import { isPassiveCaptureRequest, observePassiveCapture } from "../diagnostics/passive-capture.js";
import { sourceDefinition } from "../source-catalog.js";

test("only the explicit development Open Source marker enables passive capture", () => {
  const action = { type: "open_source", requestId: "passive_capture_" + "a".repeat(32) };
  const dev = { mode: "development" };
  assert.equal(isPassiveCaptureRequest(action, dev), true);
  assert.equal(isPassiveCaptureRequest(action, { mode: "release" }), false);
  assert.equal(isPassiveCaptureRequest({ ...action, type: "capture" }, dev), false);
  assert.equal(isPassiveCaptureRequest({ ...action, requestId: "normal" }, dev), false);
});

async function observe(source, step, version = sourceDefinition(source).adapterVersion) {
  let listener, ms = 0;
  const tab = { id: 7, windowId: 8, active: true, status: "complete",
    url: sourceDefinition(source).feedUrl + "?private=value" };
  const calls = [];
  const browser = {
    windows: { get: async () => ({ state: "normal", focused: true }) },
    tabs: {
      onUpdated: {
        addListener(fn) { listener = fn; },
        removeListener(fn) { assert.equal(fn, listener); listener = null; },
      },
      get: async () => ({ ...tab }),
      sendMessage: async (...args) => {
        calls.push(args);
        return { ok: true, adapterVersion: version, sample: { state: "feed_ready" } };
      },
    },
  };
  const result = await observePassiveCapture(browser, { ...tab }, source, {
    now: () => ms,
    delay: async dt => { ms += dt; step?.(tab, ms, listener); },
  });
  assert.equal(listener, null);
  assert.doesNotMatch(JSON.stringify(result), /private|https:/);
  return { calls, result };
}

test("passive capture reads only the tracked feed and observes subsequent top-level routes", async () => {
  const { calls, result } = await observe("linkedin", (tab, ms, emit) => {
    emit(12, { url: "https://www.linkedin.com/login/" });
    if (ms === 500) tab.url = "https://www.linkedin.com/feed/foryou/";
    if (ms === 1000) {
      emit(7, { url: "https://www.linkedin.com/preload/?private=value" });
      tab.url = "https://www.linkedin.com/404/";
    }
  });
  assert.deepEqual(calls, Array(2).fill([7, { type: "AKU_BROWSER_PASSIVE_SAMPLE", source: "linkedin" }, { frameId: 0 }]));
  assert.deepEqual(result.routes.map(r => r.route), ["feed", "feed_variant", "preload", "not_found"]);
  assert.equal(result.failure, "feed_exited");
  assert.equal(result.samples[0].focused, true);
});

test("stable observations are bounded and work with another catalog source", async () => {
  const { result } = await observe("x");
  assert.equal(result.samples.length, 70);
  assert.equal(result.elapsedMs, 35000);
  assert.equal(result.failure, null);
  assert.equal(result.complete, true);
});

test("stale adapter responses do not count as evidence", async () => {
  const { result } = await observe("linkedin", null, "stale");
  assert.equal(result.complete, false);
  assert.equal(result.failure, "no_samples");
});
