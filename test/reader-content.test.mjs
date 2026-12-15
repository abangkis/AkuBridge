import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import { waitForReaderContent, inspectReaderDocument } from "../reader-content.js";

const url = "https://x.com/user/status/42";
function fixture(sample, mode = "window") {
  let now = 0;
  const retries = [];
  const binding = { windowId: 3, tabId: 7, readerMode: mode };
  const api = {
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
  return { retries, api, run: () => waitForReaderContent(api, binding, url, "x", () => now, async ms => { now += ms; }) };
}

test("foreground alone does not confirm content, including on reused tabs", async () => {
  for (const mode of ["reuse", "window", "tab"]) {
    const f = fixture(ms => ({ state: ms < 600 ? "loading" : "ready" }), mode);
    assert.deepEqual(await f.run(), { state: "ready", waitMs: 600, attempted: false, readerMode: mode });
    assert.deepEqual(f.retries, []);
  }
});

test("recovery targets only a continuously blank new document and waits for replacement content", async () => {
  for (const mode of ["window", "tab"]) {
    const f = fixture(ms => ms < 4500 ? { state: "blank" } : { state: "ready", id: "next" }, mode);
    assert.deepEqual(await f.run(), { state: "ready", readerMode: mode, attempted: true, waitMs: 4500 });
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

test("a cold reader may briefly expose the marker before the post commits", async () => {
  const f = fixture(ms => ms < 600 ? { tab: { url: "http://127.0.0.1:11122/split-reader-intent" } } : { state: "ready" });
  assert.equal((await f.run()).state, "ready");
  assert.deepEqual(f.retries, []);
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
