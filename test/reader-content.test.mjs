import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { waitForReaderContent, inspectReaderDocument } from "../reader-content.js";

const url = "https://x.com/user/status/42";
function fixture(sample, mode = "window", observeReuse = false, observeFirst = false) {
  let now = 0;
  const retries = [];
  const binding = { windowId: 3, tabId: 7, readerMode: mode, observeReuse, observeFirst };
  const api = {
    windows: { get: async id => ({ id, state: sample(now).windowState ?? "normal" }) },
    tabs: { get: async id => {
      assert.equal(id, 7);
      return { windowId: 3, active: true, status: "complete", url, ...sample(now).tab };
    } },
    scripting: { executeScript: async ({ target, func, args }) => {
      assert.equal(func, inspectReaderDocument);
      assert.equal(target.tabId, 7);
      const { state, id = "first" } = sample(now);
      if (args[2]) {
        assert.deepEqual(target.documentIds, [id]);
        retries.push(now);
        return [{ result: "retrying", documentId: id }];
      }
      return [{ result: state, documentId: id }];
    } },
  };
  return { retries, api, run: current => waitForReaderContent(api, binding, url, "x", {
    clock: () => now, sleep: async ms => { now += ms; }, current,
  }) };
}

test("verified reuse distinguishes delayed visibility from content readiness", async () => {
  const f = fixture(ms => ({ state: ms < 1200 ? "hidden" : ms < 4200 ? "loading" : "ready" }), "reuse", true);
  const result = await f.run();
  assert.equal(result.state, "ready");
  assert.deepEqual(result.timing, { firstVisibleMs: 1200, firstReadyMs: 4200, stop: "ready" });
  assert.deepEqual(result.visibility, { firstHiddenMs: 0, hiddenSamples: 4, recovered: true });
  assert.deepEqual(f.retries, []);
});

test("reuse keeps the original deadline without promoting visibility to ready or reloading", async () => {
  for (const state of ["hidden", "loading", "blank", "card_only"]) {
    const f = fixture(() => ({ state }), "reuse", true);
    const result = await f.run();
    assert.equal(result.waitMs, 10000);
    assert.deepEqual(result.timing, { firstVisibleMs: state === "hidden" ? -1 : 0, firstReadyMs: -1, stop: "deadline" });
    assert.deepEqual(f.retries, []);
  }
  const first = fixture(() => ({ state: "hidden" }), "window", true);
  assert.equal((await first.run()).waitMs, 900);
});

test("read-only observation stops on minimize, navigation, inactivity, replacement and supersession", async () => {
  for (const [change, stop] of [
    [{ windowState: "minimized" }, "minimized"],
    [{ tab: { pendingUrl: url } }, "left"],
    [{ tab: { active: false } }, "left"],
    [{ tab: { windowId: 99 } }, "left"],
    [{ id: "replacement", state: "ready" }, "document_changed"],
  ]) {
    const f = fixture(ms => ({ state: "hidden", ...(ms >= 1500 ? change : {}) }), "reuse", true);
    const result = await f.run();
    assert.equal(result.waitMs, 1500);
    assert.deepEqual(result.timing, { firstVisibleMs: -1, firstReadyMs: -1, stop });
    assert.deepEqual(f.retries, []);
  }
  let current = true;
  const f = fixture(ms => { current = ms < 1500; return { state: "hidden" }; }, "reuse", true);
  assert.equal((await f.run(() => current)).timing.stop, "superseded");
});

test("a newer click during the last blank probe prevents recovery even for the same document", async () => {
  const f = fixture(() => ({ state: "blank" }));
  let current = true, probes = 0;
  const inspect = f.api.scripting.executeScript;
  f.api.scripting.executeScript = async request => {
    const result = await inspect(request);
    if (++probes === 15) current = false;
    return result;
  };
  assert.equal((await f.run(() => current)).state, "left");
  assert.deepEqual(f.retries, []);
});

test("foreground alone does not confirm content, including on reused tabs", async () => {
  for (const mode of ["reuse", "window", "tab"]) {
    const f = fixture(ms => ({ state: ms < 600 ? "loading" : "ready" }), mode);
    assert.deepEqual(await f.run(), { state: "ready", reason: "ready", retry: "none", waitMs: 600, attempted: false, readerMode: mode });
    assert.deepEqual(f.retries, []);
  }
});

test("recovery targets only a continuously blank new document and waits for replacement content", async () => {
  for (const mode of ["window", "tab"]) {
    const f = fixture(ms => ms < 4500 ? { state: "blank" } : { state: "ready", id: "next" }, mode);
    assert.deepEqual(await f.run(), { state: "ready", reason: "ready", retry: "issued", readerMode: mode, attempted: true, waitMs: 4500 });
    assert.deepEqual(f.retries, [4200]);
  }
});

test("persistent blank stops at the deadline with at most one retry, none for reuse", async () => {
  for (const mode of ["window", "reuse"]) {
    const f = fixture(() => ({ state: "blank" }), mode);
    const result = await f.run();
    assert.equal(result.waitMs, 10000);
    assert.equal(result.state, "blank");
    assert.equal(f.retries.length, mode === "window" ? 1 : 0);
  }
});

test("do not disturb a switched tab, new destination, login, disappearing tab or changing document", async () => {
  for (const update of [
    { tab: { active: false } }, { tab: { windowId: 5 } }, { tab: { pendingUrl: "https://x.com/home" } },
    { state: "restricted" }, { state: "hidden" }, { state: "other" }, { state: "loading" },
  ]) {
    const f = fixture(ms => ({ state: "blank", ...(ms >= 3900 ? update : {}) }));
    assert.notEqual((await f.run()).state, "ready");
    assert.deepEqual(f.retries, []);
  }
  const changing = fixture(ms => ({ id: String(ms), state: "blank" }));
  await changing.run();
  assert.deepEqual(changing.retries, []);
  const closed = fixture(() => ({}));
  closed.api.tabs.get = async () => { throw Error("gone"); };
  assert.equal((await closed.run()).state, "unverified");
});

test("transient hidden can recover without a reload or window mutation", async () => {
  const f = fixture(ms => ({ state: ms < 600 ? "hidden" : "ready" }));
  const result = await f.run();
  assert.equal(result.state, "ready");
  assert.deepEqual(result.visibility, { firstHiddenMs: 0, hiddenSamples: 2, recovered: true });
  assert.equal(result.waitMs, 600);
  assert.deepEqual(f.retries, []);
});

test("persistent hidden only reports minimization on exact Chrome window evidence", async () => {
  for (const [window, reason] of [[{ id: 3, state: "minimized" }, "minimized"],
    [{ id: 4, state: "minimized" }, "hidden"], [{ id: 3, state: "normal" }, "hidden"], [null, "hidden"]]) {
    const f = fixture(() => ({ state: "hidden" }), "reuse");
    let reads = 0;
    f.api.windows = { get: async id => {
      assert.equal(id, 3);
      reads++;
      if (!window) throw Error("missing");
      return window;
    } };
    const result = await f.run();
    assert.equal(result.state, "hidden");
    assert.equal(result.reason, reason);
    assert.equal(reads, 1);
    assert.equal(result.waitMs, 900);
    assert.deepEqual(result.visibility, { firstHiddenMs: 0, hiddenSamples: 4, recovered: false });
    assert.deepEqual(f.retries, []);
  }
});

test("a focus change, navigation or interrupted sample cannot confirm continuous hidden", async () => {
  const switched = fixture(ms => ({ state: "hidden", tab: { active: ms < 600 } }));
  assert.equal((await switched.run()).state, "left");
  const moved = fixture(ms => ({ state: "hidden", tab: ms < 300 ? {} : { pendingUrl: "https://x.com/home" } }));
  assert.equal((await moved.run()).state, "left");
  const interrupted = fixture(ms => ({ state: ms === 600 ? "loading" : "hidden" }));
  assert.equal((await interrupted.run()).waitMs, 1800);
  const changed = fixture(ms => ({ state: "hidden", id: ms < 900 ? "marker" : "post" }));
  assert.equal((await changed.run()).waitMs, 1800);
  const recheck = fixture(() => ({ state: "hidden" }));
  recheck.api.windows = { get: async () => ({ id: 3, state: "minimized" }) };
  const before = recheck.api.tabs.get;
  let checks = 0;
  recheck.api.tabs.get = async id => ({ ...await before(id), active: ++checks < 5 });
  assert.equal((await recheck.run()).state, "left");
  const late = fixture(ms => ({ state: ms < 9800 ? "loading" : "hidden" }));
  assert.equal((await late.run()).waitMs, 10000);
});

test("hidden on the final blank recheck skips reload and allows recovery", async () => {
  const f = fixture(ms => ({ state: ms <= 4200 ? "blank" : "ready" }));
  const probe = f.api.scripting.executeScript;
  f.api.scripting.executeScript = async options => options.args[2] ? [{ result: "hidden" }] : probe(options);
  const result = await f.run();
  assert.equal(result.state, "ready");
  assert.equal(result.retry, "skipped");
  assert.deepEqual(result.visibility, { firstHiddenMs: 4200, hiddenSamples: 1, recovered: true });
  assert.deepEqual(f.retries, []);
});

test("a cold reader may briefly expose the marker before the post commits", async () => {
  const f = fixture(ms => ms < 600 ? { tab: { url: "http://127.0.0.1:11122/split-reader-intent" } } : { state: "ready" });
  assert.equal((await f.run()).state, "ready");
  assert.deepEqual(f.retries, []);
});

test("a recheck can skip or lose confirmation without reporting a reload", async () => {
  for (const retry of ["skipped", "unknown"]) {
    const f = fixture(() => ({ state: "blank" }));
    const probe = f.api.scripting.executeScript;
    let calls = 0;
    f.api.scripting.executeScript = async options => {
      if (!options.args[2]) return probe(options);
      calls++;
      if (retry === "unknown") throw Error("document replaced");
      return [{ result: "loading" }];
    };
    const result = await f.run();
    assert.equal(result.attempted, false);
    assert.equal(result.retry, retry);
    assert.equal(calls, 1);
  }
});

test("nonempty unmatched pages stay distinct from blanks and never authorize recovery", async () => {
  for (const reason of ["unmatched_text", "card_only", "loading"]) {
    const f = fixture(() => ({ state: reason }));
    const result = await f.run();
    assert.equal(result.state, "unverified");
    assert.equal(result.reason, reason);
    assert.equal(result.waitMs, 10000);
    assert.deepEqual(f.retries, []);
  }
});

test("isolated source probes distinguish post content, headers and unmatched text", () => {
  for (const [source, path, selector, content] of [
    ["x", "/a/status/42", "article", "tweetText"],
    ["linkedin", "/feed/update/urn:li:activity:42", "[data-view-name", "update-components-text"],
    ["instagram", "/p/ABC/", "article", "h1"],
    ["facebook", "/a/posts/42", "[role=", "data-ad-preview"],
  ]) {
    const href = "https://example.test" + path;
    let variant = "text";
    const box = { checkVisibility: () => true, getBoundingClientRect: () =>
      ({ width: 200, height: 100, top: 0, bottom: 100, left: 0, right: 200 }) };
    const child = { ...box, innerText: "caption", closest: s => {
      if (s.startsWith("header")) return variant === "header" ? {} : null;
      if (s.startsWith("a,")) return null;
      return variant === "nested" ? {} : card;
    } };
    const card = { ...box, dataset: { urn: "urn:li:activity:42" }, matches: () => false, closest: () => null,
      querySelector: () => ({ closest: () => ({ href: variant === "wrong" ?
        href.replace("42", "99").replace("ABC", "XYZ") : href }) }),
      querySelectorAll: s => {
        if (variant === "busy") return [];
        if (variant === "author") return s.includes("dir=auto") ? [child] : [];
        if (variant === "media") return s.startsWith("video,") ? [{ ...child, videoWidth: 320 }] : [];
        return s.includes(content) ? [child] : [];
      } };
    const document = { visibilityState: "visible", body: { innerText: "sample" }, readyState: "complete",
      querySelector: () => variant === "busy" ? {} : null,
      querySelectorAll: s => variant !== "missing" && s.startsWith(selector) ? [card] : [] };
    const inspect = vm.runInNewContext("(" + inspectReaderDocument.toString() + ")",
      { document, location: { href }, URL, innerHeight: 700, innerWidth: 800 });
    for (const [name, expected] of Object.entries({ text: "ready", media: "ready", header: "card_only",
      nested: "card_only", author: "card_only", busy: "loading", missing: "unmatched_text" })) {
      variant = name;
      assert.equal(inspect(href, source, 0), expected, source + " " + name);
    }
    variant = "wrong";
    card.dataset.urn = "urn:li:activity:99";
    assert.equal(inspect(href, source, 0), "unmatched_text", source);
  }
});

test("pending navigation and access failures cannot authorize a retry", async () => {
  const pending = fixture(() => ({ state: "blank", tab: { pendingUrl: url } }));
  const denied = fixture(() => ({ state: "blank" }));
  denied.api.scripting.executeScript = async () => { throw Error("denied"); };
  for (const f of [pending, denied]) {
    assert.equal((await f.run()).state, "unverified");
    assert.deepEqual(f.retries, []);
  }
});

// Run the injected function without the service worker's globals, as Chrome does.
test("blank checks are repeated inside the exact document immediately before recovery", () => {
  let reloads = 0;
  const body = { innerText: "" };
  const document = { body, visibilityState: "visible", readyState: "complete", hasFocus: () => true,
    querySelectorAll: () => [], querySelector: () => null };
  const location = { href: url, reload() { reloads++; } };
  const probe = vm.runInNewContext("(" + inspectReaderDocument.toString() + ")", { document, location, URL, Date });
  assert.equal(probe(url, "x", 0), "blank");
  assert.equal(probe(url, "x", 1), "blank");
  for (const change of [{ readyState: "loading" }, { visibilityState: "hidden" }, { hasFocus: () => false },
    { body: { innerText: "Content" } }, { querySelector: () => ({}) }]) {
    const snapshot = { ...document };
    Object.assign(document, change);
    probe(url, "x", Date.now() + 500);
    Object.assign(document, snapshot);
  }
  location.href = url + "?changed";
  probe(url, "x", Date.now() + 500);
  location.href = url;
  assert.equal(reloads, 0);
  assert.equal(probe(url, "x", Date.now() + 500), "retrying");
  assert.equal(reloads, 1);
});

for (const mode of ["window", "tab"]) test("first " + mode + " records visibility separately from readiness", async () => {
  const f = fixture(ms => ({ state: ms < 300 ? "hidden" : ms < 600 ? "loading" : "ready" }), mode, false, true);
  assert.deepEqual((await f.run()).timing, { firstVisibleMs: 300, firstReadyMs: 600, stop: "ready" });
  const hidden = fixture(() => ({ state: "hidden" }), mode, false, true);
  assert.deepEqual((await hidden.run()).timing, { firstVisibleMs: -1, firstReadyMs: -1, stop: "hidden" });
});
