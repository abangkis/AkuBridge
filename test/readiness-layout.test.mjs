import assert from "node:assert/strict";
import test from "node:test";
import "../diagnostics/state-core.js";
import "../diagnostics/recorder.js";
import "../diagnostics/readiness-layout.js";

test("layout keeps offscreen bounds and nested scroll offsets with a bounded, content-free sample", () => {
  const view = { innerWidth: 800, innerHeight: 600, scrollY: 8, scrollX: 0 };
  const scrollContext = { scrollTop: 72, scrollLeft: 0,
    getBoundingClientRect: () => ({ left: 0, right: 500, top: 20, bottom: 350 }) };
  const candidates = Array.from({ length: 8 }, (_, i) => ({
    tagName: "PRIVATE-COMPONENT", innerText: "private post", childElementCount: 3,
    getAttribute: () => "private role", querySelector: () => null,
    getBoundingClientRect: () => ({ top: 700 + i, bottom: 800 + i, left: 1, right: 499 }),
  }));
  const evidence = globalThis.AkuReadinessLayout.sample({ view, scrollContext, candidates,
    visible: [], rejections: new Map() });
  assert.equal(evidence.scroll.y, 72);
  assert.equal(evidence.scroll.bounds.bottom, 350);
  assert.equal(evidence.viewport.height, 600);
  assert.equal(evidence.viewport.scrollY, 8);
  assert.equal(evidence.candidateCount, 8);
  assert.equal(evidence.samples.length, 6);
  assert.equal(evidence.complete, false);
  assert.equal(evidence.samples[0].bounds.top, 700);
  assert.equal(evidence.samples[0].visible, false);
  assert.doesNotMatch(JSON.stringify(evidence), /private/i);
});

test("layout distinguishes display:contents from a hidden subtree and bounds child sampling", () => {
  const view = { getComputedStyle: node => ({ display: node.display }) };
  const child = { visible: true };
  const nodes = ["contents", "none"].map(display => ({
    display, children: Array(10).fill(display === "contents" ? child : { visible: false }),
    tagName: "DIV", getAttribute: () => null, querySelector: () => null,
    getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
  }));
  const report = globalThis.AkuReadinessLayout.sample({ view, scrollContext: view, candidates: nodes,
    visible: [], rejections: new Map(), childVisible: node => node.visible });
  assert.deepEqual(report.samples.map(node => [node.display, node.childrenInViewport]), [
    ["contents", { checked: 8, visible: 8, complete: false }],
    ["none", { checked: 8, visible: 0, complete: false }],
  ]);
});

test("zero-box ancestry distinguishes layout suppression, visual hiding and a bounded search", () => {
  const view = { getComputedStyle: node => node.style };
  const make = (parentElement, size, style = {}) => ({
    tagName: "DIV", parentElement, style: { display: "flex", ...style }, children: [],
    getAttribute: () => null, querySelector: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: size, bottom: size, width: size, height: size }),
  });
  const hidden = make(null, 0, { display: "none" });
  const inspect = node => globalThis.AkuReadinessLayout.sample({ view, scrollContext: view,
    candidates: [node], visible: [], rejections: new Map() }).samples[0].layoutAncestors;
  const suppressed = inspect(make(make(hidden, 0), 0));
  assert.equal(suppressed.firstZeroBox.depth, 1);
  assert.deepEqual(suppressed.suppressed, { depth: 2, tag: "div", reason: "display_none" });
  assert.equal(suppressed.stop, "suppressed");
  const visibleBox = inspect(make(make(null, 100, { opacity: "0" }), 0));
  assert.equal(visibleBox.firstBox.depth, 1);
  assert.equal(visibleBox.visuallyHidden.reason, "transparent");
  assert.equal(visibleBox.suppressed, null);
  assert.equal(visibleBox.stop, "root");
  let deep = hidden;
  for (let i = 0; i < 33; i++) deep = make(deep, 0);
  assert.equal(inspect(deep).stop, "depth_limit");
});
