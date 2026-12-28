import test from "node:test";
import assert from "node:assert/strict";
import { createLinkedInCommentLookup } from "../linkedin-comment-lookup.js";

const url = "https://www.linkedin.com/feed/update/urn:li:activity:123456/";
const actorUrl = "https://www.linkedin.com/in/alice";
const action = { url, actorUrl, source: "linkedin" };
function fixture() {
  const f = { time: 0, accesses: 0, visits: [], removed: [], ready: true, active: true,
    tab: { id: 2, windowId: 4, url, status: "complete", active: false },
    reply: { status: "found", postUrl: url, directContext: [{ actorUrl, matchBasis: "actor_profile" }] } };
  const chrome = {
    permissions: { onRemoved: { addListener(fn) { f.revoke = fn; } } },
    tabs: {
      async create(options) { f.visits.push(options); return f.tab; },
      async get(id) { return id === 1 ? { windowId: 4 } : f.tab; },
      async remove(id) { f.removed.push(id); },
      async sendMessage(id, msg, frame) {
        assert.equal(id, 2);
        assert.equal(frame.frameId, 0);
        assert.equal(msg.actorUrl, actorUrl);
        return f.reply;
      },
    },
  };
  f.host = { tabId: 1, key: "owner", commentActive: () => f.active };
  f.lookup = createLinkedInCommentLookup({ chrome, access: () => {
    f.accesses++;
    return [{ source: "linkedin", ready: f.ready, permissionGranted: f.ready, scriptRegistered: true }];
  }, now: () => f.time, delay: async ms => { f.time += ms; f.tick?.(); } });
  return f;
}

test("only inactive owned tabs, concurrent duplicates coalesce, bounded cache rechecks permissions", async () => {
  const f = fixture();
  const a = f.lookup(action, f.host);
  assert.equal(f.lookup(action, f.host), a);
  assert.equal((await a).status, "found");
  assert.deepEqual(f.visits, [{ windowId: 4, active: false, url }]);
  assert.deepEqual(f.removed, [2]);
  assert.equal((await f.lookup(action, f.host)).cached, true);
  f.ready = false;
  assert.equal((await f.lookup(action, f.host)).status, "local");
  f.revoke();
  f.ready = true;
  assert.equal((await f.lookup(action, f.host)).cached, undefined);
  f.time += 100000;
  await f.lookup(action, f.host);
  assert.equal(f.visits.length, 3);
});

test("no new tab on untrusted input, access denial or cancellation", async () => {
  const f = fixture();
  for (const override of [{ url: url + "?next=x" }, { source: "x" }, { actorUrl: "Alice" }]) {
    assert.equal((await f.lookup({ ...action, ...override }, f.host)).status, "local");
  }
  f.active = false;
  await f.lookup(action, f.host);
  assert.equal(f.visits.length, 0);
});

test("loading, user adoption, challenge, cancellation and unverified comments end without retries or clicks", async () => {
  for (const [status, setup] of [
    ["timeout", f => { f.tab.status = "loading"; }],
    ["not_found", f => { f.reply = { status: "not_found" }; }],
    ["cancelled", f => { f.tab.active = true; }],
    ["verification", f => { f.tab.url = "https://www.linkedin.com/checkpoint/"; }],
    ["cancelled", f => { f.reply = {}; f.tick = () => { f.active = false; }; }],
    ["timeout", f => { f.reply.postUrl = url + "wrong"; }],
    ["timeout", f => { f.reply.directContext[0].actorUrl += "-other"; }],
    ["unavailable", f => { f.tab.url = url.replace("123456", "234567"); }],
  ]) {
    const f = fixture();
    setup(f);
    assert.equal((await f.lookup(action, f.host)).status, status);
    assert.deepEqual(f.removed, f.tab.active ? [] : [2]);
    assert.equal(f.visits.length, 1);
  }
});
