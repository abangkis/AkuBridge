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
