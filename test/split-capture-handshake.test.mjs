import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createSplitCaptureClient } from "../split-capture-client.js";

const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const script = manifest.content_scripts.find(entry => entry.js.includes("aku-browser-tab-bridge.js")).js
  .map(file => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8")).join("\n");
function hostFixture(send, request = () => new Promise(() => {}), diagnosticReply = { ok: true }) {
  let tick, onMessage, onPageHide, stopped = false;
  const timers = new Map();
  const fireTimer = (ms) => {
    const fn = timers.get(ms);
    if (!fn) return false;
    timers.delete(ms);
    fn();
    return true;
  };
  const status = { dataset: {}, textContent: "" };
  const diagnostics = [], local = [];
  const context = vm.createContext({
    window: { location: { origin: "http://127.0.0.1:11122", pathname: "/split-capture-host", hash: `#${"a".repeat(64)}` }, addEventListener(name, fn) { if (name === "pagehide") onPageHide = fn; } },
    document: { readyState: "complete", getElementById: () => status },
    chrome: { runtime: { id: "bridge", sendMessage(message) {
      if (message.type !== "AKU_BRIDGE_CAPTURE_DECISION") return send(message);
      diagnostics.push(message.event);
      return Promise.resolve(diagnosticReply);
    }, onMessage: { addListener(fn) { onMessage = fn; } } } },
    console: { info: (...row) => local.push(row) },
    setInterval: (fn) => { tick = fn; return 1; },
    clearInterval: () => { stopped = true; },
    setTimeout: (fn, ms) => { timers.set(ms, fn); return ms; }, clearTimeout: id => timers.delete(id),
    fetch: request, AbortController, TextDecoder,
  });
  const inject = () => vm.runInContext(script, context);
  inject();
  return { status, onMessage, inject, diagnostics, local, tick: () => tick(), timeout: () => fireTimer(8000), fireTimer, hide: () => onPageHide(), stopped: () => stopped };
}

test("first send failure retries once before the regular tick; overlapping ticks cannot send twice", async () => {
  let calls = 0, reply;
  const f = hostFixture(async () => {
    if (++calls === 1) throw Error("worker starting");
    return new Promise(resolve => { reply = resolve; });
  });
  await new Promise(setImmediate);
  assert.equal(f.fireTimer(1000), true);
  await f.tick();
  assert.equal(calls, 2);
  reply({ ok: true });
  await new Promise(setImmediate);
  assert.equal(f.status.dataset.akuConnectResults, "send_failed,accepted");
  assert.equal(f.fireTimer(1000), false);
});

test("early retry respects document exit and the existing six-attempt budget", async () => {
  const fail = async () => { throw Error("send failed"); };
  const old = hostFixture(fail);
  await new Promise(setImmediate);
  old.hide();
  assert.equal(old.fireTimer(1000), false);
  const live = hostFixture(fail);
  await new Promise(setImmediate);
  assert.equal(live.fireTimer(1000), true);
  await new Promise(setImmediate);
  assert.equal(live.fireTimer(1000), false);
  for (let i = 0; i < 4; i++) await live.tick();
  assert.equal(live.stopped(), true);
  assert.equal(live.status.dataset.akuConnectResults, Array(6).fill("send_failed").join(","));
});

test("startup receipts distinguish script entry from worker delivery while bootstrap is pending", () => {
  const f = hostFixture(() => new Promise(() => {}));
  assert.equal(f.status.dataset.akuScriptStarted, "1");
  const receipt = { type: "AKU_BRIDGE_SPLIT_CONNECT_RECEIPT" };
  f.onMessage(receipt, { id: "other" });
  assert.equal(f.status.dataset.akuWorkerReceived, undefined);
  f.onMessage(receipt, { id: "bridge" });
  assert.equal(f.status.dataset.akuWorkerReceived, "1");
  assert.equal(f.status.dataset.state, undefined);
});

test("reinjection into the same capture document keeps its pending handshake", () => {
  let calls = 0;
  const f = hostFixture(() => { calls++; return new Promise(() => {}); });
  f.inject();
  assert.equal(calls, 1);
  assert.equal(f.status.dataset.akuScriptStarted, "1");
});

test("a worker receipt without a CONNECT response still records a timeout", async () => {
  const f = hostFixture(() => new Promise(() => {}));
  f.onMessage({ type: "AKU_BRIDGE_SPLIT_CONNECT_RECEIPT" }, { id: "bridge" });
  f.timeout();
  await new Promise(setImmediate);
  assert.deepEqual(f.diagnostics.map(event => event.outcome), ["started", "pending", "received", "timeout", "scheduled"]);
  assert.equal(f.status.dataset.state, "retrying");
  assert.equal(f.status.dataset.akuConnectResults, "timeout");
});

test("document retains startup attempts through recovery and ignores later keepalives", async () => {
  let attempts = 0;
  const f = hostFixture(() => {
    attempts++;
    if (attempts === 1) return new Promise(() => {});
    if (attempts === 2) return { ok: false, reason: "bootstrap_rejected" };
    return { ok: true };
  });
  f.timeout();
  await new Promise(setImmediate);
  await f.tick();
  await f.tick();
  await f.tick();
  assert.equal(f.status.dataset.akuConnectResults, "timeout,bootstrap_rejected,accepted");
});

test("only a non-successful bootstrap HTTP response carries the rejection reason", async () => {
  const key = "b".repeat(64);
  const sender = { url: `http://localhost:11122/split-capture-host#${key}`, tab: { id: 1 } };
  const client = fetch => createSplitCaptureClient({ chrome: {}, fetch, handlers: {}, diagnostic() {} });
  await assert.rejects(client(async () => ({ ok: false })).connect({ key }, sender), { code: "bootstrap_rejected" });
  await assert.rejects(client(async () => { throw new Error("offline"); }).connect({ key }, sender),
    error => error.message === "offline" && error.code === undefined);
});

test("dispatch hints require the live epoch and exact host and leave the fallback tick armed", async () => {
  const key = "a".repeat(64), url = `http://localhost:11122/split-capture-host#${key}`;
  const tab = { id: 4, url };
  let tick, resolvePoll, wakes = 0;
  const client = createSplitCaptureClient({
    chrome: { tabs: { get: async () => tab }, storage: { session: { set: async () => {}, remove: async () => {} } } },
    fetch: async path => path.endsWith("/bootstrap")
      ? { ok: true, json: async () => ({ token: "t".repeat(40), instanceEpoch: "epoch" }) }
      : new Promise(resolve => { resolvePoll = resolve; }),
    handlers: { configure_background: async () => {} },
    onHostTick: async () => { wakes++; throw new Error("transient"); },
    setInterval: fn => { tick = fn; return 1; }, clearInterval() {}, diagnostic() {},
  });
  await client.connect({ key }, { url, tab });
  const hint = async epoch => {
    resolvePoll({ status: 204, headers: { get: name => name === "X-Aku-Dispatch-Wake" ? epoch : null } });
    await new Promise(setImmediate);
  };
  await hint(null);
  await hint("stale");
  tab.pendingUrl = "https://example.org/";
  await hint("epoch");
  assert.equal(wakes, 0);
  delete tab.pendingUrl;
  await hint("epoch");
  assert.equal(wakes, 1);
  tick();
  await new Promise(setImmediate);
  assert.equal(wakes, 2);
  resolvePoll({ status: 410 });
});

test("split reader distinguishes first-open selection from reuse and honors host acknowledgement", async () => {
  const key = "a".repeat(64), url = `http://localhost:11122/split-capture-host#${key}`;
  const tab = { id: 4, url };
  const sent = [], results = [];
  let next, current;
  const client = createSplitCaptureClient({
    chrome: { tabs: { get: async () => tab }, storage: { session: { set: async () => {}, remove: async () => {} } } },
    handlers: {
      configure_background: async () => {},
      open_native_post: async (action, { readerIntent }) => {
        current = readerIntent.current;
        await readerIntent.prepare();
        let ack = await readerIntent.foreground(action.mode);
        if (ack?.selectionPending) ack = await readerIntent.selected();
        return { observing: ack?.observeReuse === true };
      },
    },
    fetch: async (path, options) => {
      if (path.endsWith("/bootstrap")) return { ok: true, json: async () => ({ token: "t".repeat(40), instanceEpoch: "epoch" }) };
      if (path.endsWith("/next")) return new Promise(resolve => { next = resolve; });
      if (path.includes("/results/")) results.push(JSON.parse(options.body));
      else sent.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ foreground: true, selectionPending: path.endsWith("/foreground/split_new"), observeReuse: path.endsWith("/selected/split_new") }) };
    },
    setInterval: () => 1, clearInterval() {}, diagnostic() {},
  });
  await client.connect({ key }, { url, tab });
  for (const [id, mode] of [["split_window","window"], ["split_old","reuse"], ["split_new","reuse"]]) {
    next({ ok: true, status: 200, json: async () => ({ instanceEpoch: "epoch", action: { type: "open_native_post", id, mode } }) });
    await new Promise(setImmediate);
  }
  next({ status: 410 });
  await new Promise(setImmediate);
  assert.deepEqual(sent, [{}, {selectAfterForeground: true, firstOpen: true}, {}, {selectAfterForeground: true}, {}, {selectAfterForeground: true}, {}]);
  assert.deepEqual(results.map(r => r.result.observing), [false,false,true]);
  assert.equal(current(), false);
});

test("a verified host tick wakes dispatch without blocking host checks or resetting authorization", async () => {
  const key = "a".repeat(64), url = `http://localhost:11122/split-capture-host#${key}`;
  const tab = { id: 4, url };
  let tick, stopPoll, wakes = 0, retired = 0;
  const client = createSplitCaptureClient({
    chrome: {
      tabs: { get: async () => tab },
      storage: { session: { set: async () => {}, remove: async () => retired++ } },
    },
    fetch: async path => path.endsWith("/bootstrap")
      ? { ok: true, json: async () => ({ token: "t".repeat(40), instanceEpoch: "epoch" }) }
      : new Promise(resolve => { stopPoll = () => resolve({ status: 410 }); }),
    handlers: { configure_background: async () => {} },
    onHostTick: async host => {
      if (host.key === key && host.instanceEpoch === "epoch") wakes++;
      throw new Error("background read failed");
    },
    setInterval: fn => { tick = fn; return 1; }, clearInterval() {}, diagnostic() {},
  });
  await client.connect({ key }, { url, tab });
  tick();
  await new Promise(setImmediate);
  assert.equal(wakes, 1);
  assert.equal(retired, 0);
  tab.pendingUrl = "https://example.org/";
  tick();
  await new Promise(setImmediate);
  assert.equal(wakes, 1);
  tab.url = tab.pendingUrl;
  tick();
  await new Promise(setImmediate);
  assert.equal(wakes, 1);
  assert.equal(retired, 1);
  stopPoll();
});

test("a failed configuration clears the split session and a different owner cannot borrow CONNECT", async () => {
  const key = "a".repeat(64), otherKey = "b".repeat(64);
  const sender = k => ({ tab: { id: k === key ? 1 : 2 }, url: `http://localhost:11122/split-capture-host#${k}` });
  let rejectConfiguration, finishConfiguration, finishPoll, removed = 0, intervals = 0;
  const client = createSplitCaptureClient({
    chrome: { storage: { session: { set: async () => {}, remove: async () => removed++ } } },
    fetch: async url => url.endsWith("/bootstrap")
      ? { ok: true, json: async () => ({ token: "c".repeat(40), instanceEpoch: "epoch" }) }
      : new Promise(resolve => { finishPoll = resolve; }),
    handlers: { configure_background: () => new Promise((resolve, reject) => {
      finishConfiguration = resolve; rejectConfiguration = reject;
    }) },
    setInterval: () => ++intervals, clearInterval() {}, diagnostic() {},
  });
  const failed = client.connect({ key }, sender(key));
  await new Promise(setImmediate);
  rejectConfiguration(new Error("Background dispatch heartbeat: authorization_rejected."));
  await assert.rejects(failed, /authorization_rejected/);
  assert.deepEqual(client.headers(), {});
  assert.deepEqual([removed, intervals], [1, 0]);

  const retry = client.connect({ key }, sender(key));
  await new Promise(setImmediate);
  const concurrent = client.connect({ key: otherKey }, sender(otherKey));
  finishConfiguration();
  assert.deepEqual(await retry, { ok: true });
  await assert.rejects(concurrent, /owner changed/);
  assert.equal(intervals, 1);
  finishPoll({ status: 409 });
});

test("pre-split worker's undefined response becomes a bounded visible failure", async () => {
  let calls = 0;
  const f = hostFixture(async () => { calls++; return undefined; });
  await new Promise(setImmediate);
  assert.equal(f.status.dataset.state, "retrying");
  for (let i = 0; i < 5; i++) await f.tick();
  assert.equal(calls, 6);
  assert.equal(f.status.dataset.akuConnectResults, Array(6).fill("not_acknowledged").join(","));
  assert.equal(f.stopped(), true);
  assert.equal(f.status.dataset.state, "failed");
  assert.match(f.status.textContent, /reload AkuBridge/);
  assert.doesNotMatch(f.status.textContent, /a{64}/);
  assert.deepEqual(f.diagnostics.map(e => [e.sequence, e.outcome]), [
    [1, "started"], [2, "pending"], [3, "not_acknowledged"], [4, "scheduled"], [5, "exhausted"],
  ]);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /a{64}|127\.0\.0\.1/);
});

test("host retains local diagnostics if the worker rejects telemetry and recovers from send failure", async () => {
  let calls = 0;
  const f = hostFixture(async () => {
    if (!calls++) throw Error("private failure detail");
    return { ok: true };
  }, undefined, { ok: false });
  await new Promise(setImmediate);
  f.onMessage({ type: "AKU_BRIDGE_SPLIT_CONNECT_RECEIPT" }, { id: "bridge" });
  await f.tick();
  await new Promise(setImmediate);
  assert.equal(f.status.dataset.state, "connected");
  assert.deepEqual(f.local.map(([marker, e]) => [marker, e.operation, e.outcome]),
    ["started", "pending", "send_failed", "scheduled", "received", "accepted", "recovered"]
      .map(outcome => ["bridge_activity", "capture_host", outcome]));
  assert.doesNotMatch(JSON.stringify(f.local), /private failure detail|a{64}/);
});

test("network wake reconnects a suspended worker without running any host timer", async () => {
  let calls = 0, emit;
  const stream = new ReadableStream({ start(controller) { emit = (text) => controller.enqueue(new TextEncoder().encode(text)); } });
  const requests = [];
  const f = hostFixture(async () => { calls++; return { ok: true }; }, async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, body: stream };
  });
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  // Page timers are never advanced: model an idle, minimized host.
  emit("wa");
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  emit("ke\n");
  await new Promise(setImmediate);
  assert.equal(calls, 2);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:11122/api/bridge/split-capture/wake");
  assert.deepEqual(Object.keys(requests[0].options.headers), ["X-Aku-Capture-Instance"]);
  assert.equal(f.status.dataset.state, "connected");
});

test("wake channel rotation reconnects without a timer and rejection stops streaming", async () => {
  let requests = 0;
  hostFixture(async () => ({ ok: true }), async () => {
    requests++;
    return requests === 1
      ? { ok: true, status: 200, body: new ReadableStream({ start(c) { c.close(); } }) }
      : { ok: false, status: 403 };
  });
  await new Promise(setImmediate);
  assert.equal(requests, 2);
});

test("host requires an explicit positive split handshake", async () => {
  const f = hostFixture(async () => ({ ok: true }));
  await new Promise(setImmediate);
  assert.equal(f.status.dataset.state, "connected");
  assert.equal(f.stopped(), false);
});

test("Store bootstrap removal selects a new registration entrypoint without duplicating worker logic", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, "0.9.100.0");
  assert.equal(manifest.version_name, "0.9.100");
  assert.notEqual(manifest.background.service_worker, "service-worker.js");
  assert.equal(manifest.background.service_worker, "service-worker-entry-v81.js");
  const entry = fs.readFileSync(new URL(`../${manifest.background.service_worker}`, import.meta.url), "utf8");
  assert.match(entry, /import "\.\/service-worker\.js";/);
  assert.doesNotMatch(entry, /onMessage\.addListener/);
});
test("LinkedIn observation separates passive progress, detachment, priority work and owner loss", async () => {
  const key = "a".repeat(64), url = `http://localhost:11122/split-capture-host#${key}`;
  const tab = { id: 4, url };
  const results = [];
  let next, status;
  const client = createSplitCaptureClient({
    chrome: { tabs: { get: async () => tab }, storage: { session: { set: async () => {}, remove: async () => {} } } },
    handlers: {
      configure_background: async () => {},
      linkedin_comment: async (_, host) => ({ state: await host.commentActive() }),
    },
    fetch: async (path, options) => {
      if (path.endsWith("/bootstrap")) return { ok: true, json: async () => ({ token: "t".repeat(40), instanceEpoch: "epoch" }) };
      if (path.endsWith("/next")) return new Promise(resolve => { next = resolve; });
      if (path.includes("/comment-active/")) return { status };
      if (path.includes("/results/")) results.push(JSON.parse(options.body));
      return { ok: true };
    },
    setInterval: () => 1, clearInterval() {}, diagnostic() {},
  });
  await client.connect({ key }, { url, tab });
  for (const code of [204, 409, 423, 404, 503, 0]) {
    status = code;
    if (!code) tab.pendingUrl = "about:blank";
    next({ ok: true, status: 200, json: async () => ({ instanceEpoch: "epoch", action: { type: "linkedin_comment", id: "split_" + code } }) });
    await new Promise(setImmediate);
  }
  next({ status: 410 });
  await new Promise(setImmediate);
  assert.deepEqual(results.map(r => r.result.state), ["active", "reader_left", "other_work", "owner_changed", "host_unreachable", "host_changed"]);
});
