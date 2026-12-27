import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { AkuBridgeError, createTabLease, validateTabLease } from "../bridge-runtime-policy.js";

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
const code = worker.slice(worker.indexOf("async function completeFeedDocumentId("),
  worker.indexOf("async function pinFeedDocument(")) +
  worker.slice(worker.indexOf("function linkedInLeaseDetails("), worker.indexOf("async function waitForSourceReady("));

function fixture({ readyState = "complete", changed = false, detail = false, documentId = "private-original" } = {}) {
  const tab = { id: 1, windowId: 3, status: "complete", url: detail ? "https://www.linkedin.com/feed/update/urn:li:ugcPost:123456789/" : "https://www.linkedin.com/feed/?private=reader" };
  const lease = { ...createTabLease(tab, "linkedin", true, true), feedDocumentId: "private-original" };
  if (changed) tab.url = "https://www.linkedin.com/404/?private=post";
  const context = vm.createContext({
    AkuBridgeError, validateTabLease, document: { readyState }, location: { href: tab.url },
    chrome: { tabs: { get: async () => tab }, scripting: {
      executeScript: async ({ func, args, target }) => {
        assert.equal(target.frameIds.join(), "0");
        return [{ frameId: 0, result: func(...args), documentId }];
      },
    } },
  });
  vm.runInContext(code, context);
  return (stage, actions) => context.assertTabLease(lease, stage, actions);
}

for (const [stage, options, reason, changed] of [
  ["readiness", { readyState: "loading" }, "incomplete", false],
  ["before_capture", { documentId: "private-new" }, "feed_navigation_changed", true],
  ["after_capture", { changed: true }, "url_changed", false],
  ["after_capture", { changed: true, documentId: "private-new" }, "url_changed", true],
]) {
  test(`LinkedIn ${stage} rejects ${reason}, changed document ${changed}`, async () => {
    const after = stage === "after_capture";
    const actions = after ? { lastAction: "dialog_close", embedAttempted: true } :
      { lastAction: "private-post", embedAttempted: "private-reader" };
    await assert.rejects(fixture(options)(stage, actions), error => {
      assert.equal(error.code, "wrong_page");
      assert.equal(error.stage, stage);
      assert.deepEqual({ ...error.details.feedCheck }, { stage, reason, documentChanged: changed,
        lastAction: after ? "dialog_close" : "unknown", embedAttempted: after ? true : null });
      assert.doesNotMatch(JSON.stringify(error), /private|https?:|reader/);
      return true;
    });
  });
}

test("LinkedIn keeps the original ready feed after capture", async () => {
  await fixture()("after_capture");
});

test("LinkedIn lease failures identify the last text control without retaining its contents", async () => {
  for (const lastAction of ["expand", "collapse"]) {
    await assert.rejects(fixture({ documentId: "private-new" })("after_capture", {
      lastAction, embedAttempted: false, text: "private",
    }), error => {
      assert.equal(error.code, "wrong_page");
      assert.equal(error.details.feedCheck.lastAction, lastAction);
      assert.equal(error.details.feedCheck.embedAttempted, false);
      assert.doesNotMatch(JSON.stringify(error), /private|https?:/);
      return true;
    });
  }
});

test("LinkedIn detail cannot reuse the same URL in a replacement document", async () => {
  await fixture({ detail: true })("before_capture");
  await assert.rejects(fixture({ detail: true, documentId: "changed" })("after_capture"),
    error => error.code === "wrong_page" && error.details.feedCheck.documentChanged);
});
