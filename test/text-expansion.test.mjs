import test from "node:test";
import assert from "node:assert/strict";
import "../capture-primitives.js";
import "../diagnostics/state-core.js";
import "../diagnostics/recorder.js";
import "../diagnostics/text-expansion.js";

function fixture() {
  let height = 10;
  const node = { data: "private!" };
  const view = { innerWidth: 100, innerHeight: 10, getComputedStyle: () =>
    ({ overflowY: "hidden", overflowX: "visible", visibility: "visible" }) };
  const doc = {
    defaultView: view, hasFocus: () => true,
    createTreeWalker() {
      let visited = false;
      return { nextNode() { if (visited) return null; visited = true; return node; } };
    },
    createRange() {
      let index;
      return { setStart(_, i) { index = i; }, setEnd() {}, getBoundingClientRect() {
        return { left: 0, top: index < 4 ? 0 : 10, width: 5, height: 10 };
      } };
    },
  };
  const button = { innerText: "More", getAttribute: () => null, contains: () => false };
  const root = { ownerDocument: doc, textContent: node.data, innerText: node.data, scrollHeight: 20,
    getBoundingClientRect: () => ({ height, top: 0, bottom: height }) };
  node.parentElement = root;
  const card = { isConnected: true, getBoundingClientRect: root.getBoundingClientRect,
    querySelectorAll: selector => selector === ".body" ? [root] : [button] };
  const adapter = { contentRootSelector: ".body", contentExpansion: { buttonSelector: ".control" } };
  const trace = globalThis.AkuExpansionDiagnostics.create(card, adapter, r => r.textContent, () => 0);
  return { card, doc, node, trace, expand() { height = 20; button.innerText = "Less"; } };
}

test("shared expansion observations distinguish layout changes from text changes without copying content", () => {
  const { trace, expand } = fixture();
  trace.sample("before");
  expand();
  trace.sample("after");
  const report = trace.snapshot();
  assert.equal(report.complete, true);
  assert.equal(report.operation, "text_expansion");
  assert.deepEqual(report.samples.map(s => [s.control, s.height, s.adapter, s.sameText,
    s.geometry.unclipped, s.geometry.inViewport]), [["more",10,8,true,4,4],["less",20,8,true,8,4]]);
  assert.doesNotMatch(JSON.stringify(report), /private|\.body|\.control/);
});

test("unavailable geometry and detached nodes are incomplete, never read as zero", () => {
  const { trace, doc, card } = fixture();
  doc.createRange = () => { throw new Error("private"); };
  trace.sample("before");
  card.isConnected = false;
  trace.sample("after");
  const report = trace.snapshot();
  assert.equal(report.complete, false);
  assert.equal(report.samples[0].geometry, null);
  assert.equal(report.samples[1].connected, false);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test("long text reports truncation and bounded geometry", () => {
  const { trace, node } = fixture();
  node.data = "a".repeat(5000);
  trace.sample("before");
  const report = trace.snapshot();
  assert.equal(report.complete, false);
  assert.equal(report.samples[0].geometry.truncated, true);
  assert.equal(report.samples[0].geometry.checked, 4096);
});
