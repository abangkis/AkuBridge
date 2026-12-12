import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { sourceDefinition, matchPatternsFor } from "../source-catalog.js";
import { chooseSourceTab, expectedFeedUrl, isCanonicalFeedUrl } from "../source-tab-policy.js";
import { planCaptureVisibility } from "../capture-visibility-policy.js";
import { captureRequiresVisualHydration } from "../capture-readiness-policy.js";
import { createTabLease, validateTabLease } from "../bridge-runtime-policy.js";

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
const helpers = worker.slice(worker.indexOf("async function findOrOpenSourceTab("),
  worker.indexOf("async function deliverStructuredMediaEvidence("));
const feed = { id: 1, windowId: 10, status: "complete", active: true,
  url: "https://www.linkedin.com/feed/foryou/?trk=feed" };
const ready = { runtimeRevision: "test", adapterVersion: "test", state: "feed_ready",
  feedRootPresent: true, visibleSelectorCandidateCount: 2, visualHydrationReady: true };

function scenario({ tabs = [feed], probe = () => ready, read = () => feed } = {}) {
  const probes = [];
  const context = vm.createContext({
    sourceDefinition, matchPatternsFor, chooseSourceTab, expectedFeedUrl, isCanonicalFeedUrl,
    planCaptureVisibility, captureRequiresVisualHydration, AkuSourceFeedRoutes: globalThis.AkuSourceFeedRoutes,
    chrome: { tabs: { query: async () => tabs, get: async id => read(id) } },
    readerWindow: { currentWindowId: async () => 20 },
    managedCaptureWindow: {
      windowIds: async () => [30], isTrackedTab: async () => false,
      prepare: async () => { throw new Error("managed fallback"); },
    },
    bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { linkedin: "test" } }),
    probeRegisteredSourceReadiness: async id => { probes.push(id); return probe(id); },
    prepareSourceTab: async (tab, source, opened, options) => ({ tab, opened, options }),
    captureSurfaceEvent: (event, source, detail) => ({event, source, detail}),
  });
  vm.runInContext(helpers, context);
  return { probes, run: (open = true) =>
    context.findOrOpenSourceTab("linkedin", "catch_up", open, "adaptive_fidelity", "lease") };
}

test("Adaptive LinkedIn reuses a rendered For You feed without claiming or opening a window", async () => {
  const { run, probes } = scenario();
  const result = await run(false);
  assert.deepEqual(probes, [1]);
  assert.equal(result.tab.id, 1);
  assert.equal(result.opened, false);
  assert.equal(result.options.ownership, "shared");
  assert.equal(result.options.openedTabDisposition, "preserve");
  assert.equal(result.options.prevalidatedReadiness.state, "feed_ready");
  assert.equal(result.options.passiveReadyReuse, true);
  const lease = createTabLease(result.tab, "linkedin", false, result.options.requireStableFeed);
  assert.equal(validateTabLease(lease, feed).valid, true);
  assert.equal(validateTabLease(lease, { ...feed, url: "https://www.linkedin.com/in/example/" }).valid, false);
  assert.equal(validateTabLease(lease, { ...feed, pendingUrl: "https://www.linkedin.com/in/example/" }).valid, false);
});

test("Adaptive LinkedIn keeps canonical precedence and excludes reader, managed and non-feed tabs", async () => {
  const canonical = { ...feed, id: 2, url: "https://www.linkedin.com/feed/" };
  const primary = scenario({ tabs: [feed, canonical] });
  assert.equal((await primary.run()).tab.id, 2);
  assert.deepEqual(primary.probes, []);
  const excluded = scenario({ tabs: [
    { ...feed, windowId: 20 }, { ...feed, windowId: 30 }, { ...feed, discarded: true },
    { ...feed, pendingUrl: "https://www.linkedin.com/in/example/" },
    { ...feed, url: "https://www.linkedin.com/feed/update/urn:li:activity:123" },
    { ...feed, url: "https://www.linkedin.com/in/example/" },
    { ...feed, url: "https://www.linkedin.com/feed/foryou/extra/" },
  ] });
  await assert.rejects(excluded.run(), /managed fallback/);
  assert.deepEqual(excluded.probes, []);
});

test("Hidden, stale or navigated LinkedIn feeds cannot pass the reuse gate", async () => {
  for (const override of [{ state: "feed_not_visible" }, { visibleSelectorCandidateCount: 0 },
    { runtimeRevision: "old" }, { adapterVersion: "old" }, { feedRootPresent: false }]) {
    const check = scenario({ probe: () => ({ ...ready, ...override }) });
    await assert.rejects(check.run(), /managed fallback/);
    assert.deepEqual(check.probes, [1]);
  }
  for (const change of [{ windowId: 11 }, { url: "https://www.linkedin.com/in/example/" },
    { status: "loading" }, { pendingUrl: "https://www.linkedin.com/feed/" }]) {
    await assert.rejects(scenario({ read: () => ({ ...feed, ...change }) }).run(), /managed fallback/);
  }
});
