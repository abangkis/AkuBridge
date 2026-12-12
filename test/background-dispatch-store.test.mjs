import assert from "node:assert/strict";
import test from "node:test";
import { createBackgroundDispatchStore } from "../background-dispatch-store.js";
import { createBackgroundLeaseReleaser } from "../background-lease-release.js";

const original = { endpoint: "http://127.0.0.1:11122", token: "fixture",
  sidecarProtocolMajor: 0, activeLeaseId: "A", releasedSources: ["x"] };
const currentHost = () => true;

function fixture() {
  let config = structuredClone(original);
  const alarms = [];
  const local = {
    async get() { return { config: structuredClone(config) }; },
    async set(values) { config = structuredClone(values.config); },
    async remove() { config = undefined; },
  };
  const chrome = { storage: { local }, alarms: {
    async create() { alarms.push("create"); },
    async clear() { alarms.push("clear"); },
  } };
  const store = createBackgroundDispatchStore(chrome, "config", "dispatch");
  return { store, chrome, local, alarms, read: () => config };
}

test("terminal cleanup finishing after a new claim leaves the new lease intact", async () => {
  const { store, chrome, read } = fixture();
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const release = createBackgroundLeaseReleaser({
    chrome, configKey: "config", configStore: store,
    bridgeHeaders: () => ({}), postCaptureSurfaceEvents: async () => {},
    request: async () => ({ ok: true, json: async () => ({
      session: { id: "A", status: "completed", runs: [] },
    }) }),
    managedCaptureWindow: {
      async release(leaseId) {
        entered.resolve(leaseId);
        await resume.promise;
        return { cleanup: { schema: "aku.surface-cleanup.v1", leaseId, source: null,
          expected: 0, closed: 0, transferred: 0, retained: 0, pending: 0, complete: true } };
      },
    },
  });
  const pending = release(original);
  assert.equal(await entered.promise, "A");
  await store.remember(original, "B", currentHost);
  resume.resolve();
  assert.equal(await pending, null);
  assert.deepEqual(read(), { ...original, activeLeaseId: "B", releasedSources: [] });
});

test("queued cleanup, progress and authorization failure cannot modify a replacement lease", async () => {
  const { store, read, alarms } = fixture();
  await Promise.all([
    store.remember(original, "B", currentHost),
    store.retire(original, currentHost),
    store.saveSources(original, ["instagram"], currentHost),
    store.remove(original, currentHost),
  ]);
  assert.deepEqual(read(), { ...original, activeLeaseId: "B", releasedSources: [] });
  assert.deepEqual(alarms, []);
});

test("a refresh preserves merged source receipts and never revives a retired lease", async () => {
  const { store, read } = fixture();
  const update = { ...original, sidecarProtocolMajor: 2 };
  await Promise.all([
    store.saveSources(original, ["linkedin"], currentHost),
    store.configure(update, currentHost),
    store.saveSources(original, ["x", "instagram"], currentHost),
    store.remember(original, "A", currentHost),
  ]);
  assert.deepEqual(read(), { ...update, releasedSources: ["x", "linkedin", "instagram"] });
  await Promise.all([store.retire(original, currentHost), store.configure(update, currentHost)]);
  assert.deepEqual(read(), { endpoint: original.endpoint, token: original.token, sidecarProtocolMajor: 2 });
});

test("rotating credentials fences off old claims, cleanup and alarm removal", async () => {
  const { store, read, alarms } = fixture();
  const replacement = { endpoint: original.endpoint, token: "new", sidecarProtocolMajor: 2 };
  await store.configure(replacement, currentHost);
  await store.remember(replacement, "A", currentHost);
  await store.remember(original, "B", currentHost);
  await store.retire(original, currentHost);
  await store.remove(original, currentHost);
  assert.deepEqual(read(), { ...replacement, activeLeaseId: "A", releasedSources: [] });
  assert.deepEqual(alarms, ["create"]);
});

test("host replacement during storage read invalidates outstanding mutations", async () => {
  const { store, local, read, alarms } = fixture();
  let current = true;
  const sameHost = () => current;
  const get = local.get;
  local.get = async () => {
    const result = await get();
    current = false;
    return result;
  };
  await Promise.all([
    store.remember(original, "B", sameHost),
    store.configure({ ...original, sidecarProtocolMajor: 2 }, sameHost),
    store.saveSources(original, ["instagram"], sameHost),
    store.retire(original, sameHost),
    store.remove(original, sameHost),
  ]);
  assert.deepEqual(read(), original);
  assert.deepEqual(alarms, []);
});

test("a failed storage write rejects its caller without blocking the next mutation", async () => {
  const { store, local, read } = fixture();
  const set = local.set;
  local.set = async () => {
    local.set = set;
    throw new Error("write failed");
  };
  const failed = store.remember(original, "B", currentHost);
  const next = store.remember(original, "C", currentHost);
  await assert.rejects(failed, /write failed/);
  await next;
  assert.deepEqual(read(), { ...original, activeLeaseId: "C", releasedSources: [] });
});
