import test from "node:test";
import assert from "node:assert/strict";
import { createBridgeTiming } from "../diagnostics/bridge-timing.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
  const data = {}, events = [];
  let time = 0, owner = "host";
  const storage = {
    async get(key) { return structuredClone({ [key]: data[key] }); },
    async set(value) { Object.assign(data, structuredClone(value)); },
  };
  const worker = () => createBridgeTiming({
    storage, owner: () => owner, now: () => time, wall: () => 100000 + time, emit: e => events.push(e),
  });
  return { data, events, storage, worker, tick: ms => { time += ms; }, switch: id => { owner = id; } };
}

test("command checks and split polls record independent gaps scoped to their owner", async () => {
  const f = fixture(), { measure } = f.worker();
  const read = phase => measure(phase, async () => ({ status: 204 }));
  await read("pending");
  f.tick(100);
  await read("split_poll");
  f.tick(900);
  await read("pending");
  f.switch("replacement");
  await read("pending");
  await flush();
  assert.deepEqual(f.events.map(event => event.gap_ms), [undefined, undefined, 1000, undefined]);
  const next = f.worker();
  await flush();
  assert.equal(next.previous().length, 1);
  assert.doesNotMatch(JSON.stringify(next.previous()), /replacement|host/);
});

test("poll duration, body read and delay before the next poll remain distinct", async () => {
  const f = fixture(), { measure } = f.worker();
  const response = { status: 200, token: "private", url: "https://example.org/" };
  assert.equal(await measure("split_poll", async () => { f.tick(20); return response; }), response);
  await measure("split_body", async () => { f.tick(7); return { status: 500, text: "private" }; });
  f.tick(43_993);
  await measure("split_poll", async () => ({ status: 204 }));
  assert.deepEqual(f.events.map(e => [e.phase, e.sequence, e.elapsed_ms, e.gap_ms, e.status]), [
    ["split_poll", 1, 20, undefined, 200], ["split_body", 2, 7, undefined, undefined],
    ["split_poll", 3, 0, 44_000, 204],
  ]);
  await flush();
  assert.doesNotMatch(JSON.stringify([f.events, f.data]), /private|https:|500/);
});

test("replacement worker sees pending calls without inventing a duration or trusting stored fields", async () => {
  const f = fixture(), first = f.worker();
  first.measure("claim", () => new Promise(() => {}));
  f.tick(200);
  await first.measure("heartbeat", async () => ({ status: 200 }));
  await flush();
  const rows = f.data.akuBridgeCommunicationV1.rows;
  rows[0].elapsed_ms = 123;
  rows[0].body = "private";
  rows.push({ ...rows[0], phase: "untrusted" });
  f.switch(null);
  const next = f.worker();
  await next.measure("bootstrap", async () => ({ status: 200 }));
  await flush();
  assert.deepEqual(next.previous(), []);
  f.switch("host");
  const history = next.previous();
  assert.equal(history.length, 2);
  assert.deepEqual(history[0], { phase: "claim", sequence: 1, startedAt: 100000, outcome: "pending" });
  assert.equal(history[1].phase, "heartbeat");
  f.switch("other");
  assert.deepEqual(next.previous(), []);
  await first.measure("session", async () => ({ status: 204 }));
  await flush();
  assert.deepEqual(f.data.akuBridgeCommunicationV1.rows.map(e => e.phase), ["session"]);
});

test("timeouts, aborts and errors retain the original exception without recording messages", async () => {
  const f = fixture(), { measure } = f.worker();
  for (const name of ["TimeoutError", "AbortError", "Error"]) {
    const error = Object.assign(new Error("private"), { name });
    await assert.rejects(measure("claim", async () => { throw error; }), e => e === error);
  }
  assert.throws(() => measure("session", () => { throw Error("private"); }), /private/);
  assert.deepEqual(f.events.map(e => e.outcome), ["timeout", "aborted", "error", "error"]);
  await flush();
  assert.doesNotMatch(JSON.stringify([f.data, f.events]), /private/);
});

test("a stalled checkpoint never delays transport or allows unbounded writers", async () => {
  const f = fixture();
  let release, writes = 0;
  const stall = new Promise(resolve => { release = resolve; });
  const save = f.storage.set;
  f.storage.set = async value => { writes++; await stall; await save(value); };
  const { measure } = f.worker();
  for (let i = 0; i < 50; i++) {
    const promise = Promise.resolve({ status: 200 });
    assert.equal(measure("pending", () => promise), promise);
    await promise;
  }
  for (let i = 0; i < 40; i++) measure("claim", () => new Promise(() => {}));
  await flush();
  assert.equal(writes, 1);
  release();
  await flush();
  assert.equal(writes, 2);
  const rows = f.data.akuBridgeCommunicationV1.rows;
  assert.equal(rows.length, 48);
  assert.equal(rows.filter(e => e.outcome === "pending").length, 32);
  assert.equal(rows[32].sequence, 50);
});

test("diagnostic failure and unknown phases leave calls and return values intact", async () => {
  const unavailable = () => { throw Error("unavailable"); };
  const { measure } = createBridgeTiming({ storage: { get: unavailable, set: unavailable },
    owner: () => "host", emit: unavailable });
  let calls = 0;
  for (const phase of ["observation", "not_a_phase"]) {
    assert.equal(await measure(phase, async () => ++calls), calls);
  }
  await flush();
  assert.equal(calls, 2);
});
