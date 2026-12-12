import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import "../diagnostics/state-core.js";
import "../diagnostics/recorder.js";
import "../source-feed-routes.js";
import "../diagnostics/page-context.js";

function page(path, initial, status) {
  const view = {
    location: new URL(path, "https://www.linkedin.com"),
    innerWidth: 900, innerHeight: 700,
    performance: { getEntriesByType: () => [{ name: new URL(initial, view.location).href, responseStatus: status }] },
    document: {
      elementFromPoint: () => ({ closest: () => null, matches: selector => selector === "iframe" }),
      defaultView: { getComputedStyle: () => ({ display: "block" }) },
      createTreeWalker() {
        const nodes = ["404 private", "Page not found private"].map((text, index) => ({
          hidden: index === 0, matches: () => false, closest: () => null,
          childNodes: [{ nodeType: 3, data: text }],
        }));
        return { nextNode: () => nodes.shift() };
      },
    },
  };
  view.top = view;
  return view;
}

test("page context distinguishes a client route from a document HTTP failure", () => {
  const view = page("/404/?token=private", "/feed/foryou/", 200);
  const sample = globalThis.AkuPageDiagnostics.sample(view, "linkedin", node => !node.hidden, 0);
  assert.equal(sample.operation, "page_context");
  assert.equal(sample.route, "not_found");
  assert.deepEqual(sample.documentNavigation, { route: "feed_variant", matchesCurrent: false, httpStatus: 200 });
  assert.equal(sample.notice, "not_found");
  assert.equal(sample.viewport.counts.text, 1);
  assert.deepEqual(sample.centerColumn, ["frame", "frame", "frame"]);
  assert.doesNotMatch(JSON.stringify(sample), /private|token|linkedin|Page not found/i);
  const failed = globalThis.AkuPageDiagnostics.sample(page("/feed/", "/feed/", 404), "linkedin", () => false);
  assert.equal(failed.notice, null);
  assert.deepEqual(failed.documentNavigation, { route: "feed", matchesCurrent: true, httpStatus: 404 });
});

test("unknown document status and inaccessible frames do not become claims about the page", () => {
  const view = page("/feed/", "/feed/", 0);
  const sample = () => globalThis.AkuPageDiagnostics.sample(view, "linkedin", () => false);
  assert.equal(sample().documentNavigation.httpStatus, null);
  assert.equal(sample().complete, false);
  view.location = new URL("https://x.com/home");
  assert.equal(globalThis.AkuPageDiagnostics.sample(view, "x", () => false).route, "feed");
  view.document.elementFromPoint = () => { throw new Error("detached"); };
  assert.equal(sample(), null);
  view.top = {};
  assert.equal(sample(), null);
});

test("readiness retains the first and final page samples within one attempt", async () => {
  const worker = fs.readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const samples = ["feed", "feed_variant", "not_found"];
  const context = vm.createContext({
    delay: async () => {},
    probeSourceReadiness: async () => ({
      state: samples.length === 1 ? "wrong_page" : "loading", pageSample: { route: samples.shift() },
    }),
  });
  vm.runInContext(worker.slice(worker.indexOf("async function waitForSourceReady("),
    worker.indexOf("async function recoverSourceReadiness(")), context);
  const result = await context.waitForSourceReady(1, "linkedin", 1000);
  assert.equal(result.pageContext.start.route, "feed");
  assert.equal(result.pageContext.end.route, "not_found");
  assert.equal(result.state, "wrong_page");
  assert.equal(result.pageSample, undefined);
});
