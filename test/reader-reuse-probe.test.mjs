import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createReuseProbe, sampleReaderFrame } from "../reader-reuse-probe.js";


test("isolated frame sample distinguishes a pending callback from a tick and never mixes clicks", () => {
  const callbacks = new Map();
  let id = 0;
  const context = {
    document: { visibilityState: "hidden", hasFocus: () => false },
    requestAnimationFrame(fn) { callbacks.set(++id, fn); return id; },
    cancelAnimationFrame(n) { callbacks.delete(n); },
  };
  const sample = vm.runInNewContext("(" + sampleReaderFrame.toString() + ")", context);
  assert.equal(sample("first", true).frame, "unknown");
  assert.equal(sample("first", true).frame, "pending");
  assert.equal(callbacks.size, 1);
  callbacks.get(2)();
  const info = sample("first", false);
  assert.equal(info.frame, "tick");
  assert.equal(info.visible, false);
  assert.equal(info.focused, false);
  assert.equal(sample("next", true).frame, "unknown");
  assert.equal(sample("first", false).frame, "unknown");
  assert.equal(sample("next", false).frame, "pending");
});

test("verified reuse samples focus and frame state without reselecting a tab", async () => {
  const marks = [];
  let now = 0;
  const api = { scripting: { async executeScript({ target, func }) {
    assert.deepEqual(target, { tabId: 7, documentIds: ["post"] });
    assert.equal(func, sampleReaderFrame);
    return [{ documentId: "post", result: { visible: now >= 600, focused: false,
      frame: now === 300 ? "pending" : "tick" } }];
  } } };
  const sample = createReuseProbe(api, { tabId: 7, readerMode: "reuse", observeReuse: true },
    { mark: phase => marks.push(phase) }, () => true, () => now);
  for (now of [0, 300, 600, 900]) {
    await sample({ documentId: "post", result: now < 600 ? "hidden" : "ready" },
      { focused: now !== 0 }, p => p, 10000);
  }
  assert.deepEqual(marks, [
    "focus_window_no_document_no", "document_hidden",
    "focus_window_yes_document_no", "document_hidden", "frame_pending",
    "focus_window_yes_document_no", "document_visible", "frame_tick",
  ]);
});

test("only verified reuse permits sampling and a changed document is never probed", async () => {
  for (const binding of [{ readerMode: "window", observeReuse: true }, { readerMode: "reuse" }]) {
    assert.equal(createReuseProbe({}, binding, {}), null);
  }
  const marks = [];
  const sample = createReuseProbe({}, { readerMode: "reuse", observeReuse: true },
    { mark: phase => marks.push(phase) }, () => true, () => 1);
  await sample({ documentId: "first" }, {}, p => p, 10);
  await sample({ documentId: "other" }, {}, p => p, 10);
  assert.deepEqual(marks, ["reuse_probe_failed"]);
});
