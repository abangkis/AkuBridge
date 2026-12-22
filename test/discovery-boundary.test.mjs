import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expectedFeedUrlFor, isManagedFeedNavigation, isNativePostUrl, sourceDefinition } from "../source-catalog.js";
import { sourceAccessGranted, sourceAccessDefinition } from "../source-access-policy.js";

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
const start = worker.indexOf("async function captureWithSourceTabRecovery(");
assert.ok(start >= 0);
const capture = worker.slice(start, worker.indexOf("\n}", start) + 2);

for (const [source, path, alternative, post] of [
  ["instagram", "/", "/explore/", "/p/example/"],
  ["linkedin", "/feed/", "/search/results/content/", "/posts/example"],
  ["x", "/home", "/search", "/example/status/123"],
]) {
  test(source + " limits feed routes independently from post readers", () => {
    const home = expectedFeedUrlFor(source);
    const url = p => new URL(p, home).href;
    assert.equal(new URL(home).pathname, path);
    assert.equal(isManagedFeedNavigation(home, source), true);
    assert.equal(isManagedFeedNavigation(url(alternative), source), false);
    assert.equal(isManagedFeedNavigation(url(post), source), false);
    assert.equal(isNativePostUrl(url(post), source), true);
    assert.equal(isManagedFeedNavigation(url("/feed/foryou/"), source), source === "linkedin");
    assert.equal(isManagedFeedNavigation("https://example.org" + path, source), false);
    const { matchesManagedFeed } = globalThis.AkuSourceFeedRoutes;
    assert.equal(matchesManagedFeed(source, home), true);
    assert.equal(matchesManagedFeed(source, url("/feed/foryou/")), source === "linkedin");
    for (const other of [url(alternative), url(post), "https://example.org" + path]) {
      assert.equal(matchesManagedFeed(source, other), false);
    }
  });

  test(source + " checks current grants before acting on queued capture", async () => {
    const grants = new Set();
    const checks = [];
    const chrome = { permissions: { contains: async ({ origins }) => {
      checks.push(origins);
      return origins.length > 0 && origins.every(origin => grants.has(origin));
    } } };
    const run = vm.runInNewContext("(" + capture + ")", {
      chrome, sourceAccessGranted, sourceDefinition, createReadinessScroll: () => null,
      AkuBridgeError: class extends Error { constructor(code) { super(code); } },
    });
    const command = { type: "collect_visible", payload: { source } };
    await assert.rejects(run(command), /source_permission_required/);
    const { origins } = sourceAccessDefinition(source);
    const other = source === "x" ? "instagram" : "x";
    for (const origin of sourceAccessDefinition(other).origins) grants.add(origin);
    await assert.rejects(run(command), /source_permission_required/);
    for (const origin of origins) grants.add(origin);
    assert.equal(await sourceAccessGranted(chrome, source), true);
    grants.delete(origins[0]);
    await assert.rejects(run(command), /source_permission_required/);
    assert.deepEqual(checks, [origins, origins, origins, origins]);
  });
}
