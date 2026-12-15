import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { setImmediate as settle } from "node:timers/promises";
import { linkedInDeliveryFrame } from "../capture-observation-policy.js";
import vm from "node:vm";
import { createBridgeCommandTransport } from "../bridge-command-transport.js";
import { createCommandGuard, AkuBridgeError } from "../bridge-runtime-policy.js";
import { createDispatchPacing, createSingleFlightSessionPump } from "../background-session-pump.js";
import { createSplitCaptureClient } from "../split-capture-client.js";

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
const section = (start, end) => worker.slice(worker.indexOf(start), worker.indexOf(end, worker.indexOf(start)));
const ok = value => ({ status: 200, ok: true, json: async () => value });
const message = { endpoint: "http://127.0.0.1:11122", token: "fixture", runId: "run", recaptureId: "job" };

function spacedClaim({ readyAt = Infinity, status = "queued", changeOwner = false, stall = false } = {}) {
  const claims = [];
  let owner = "host", elapsed = 0;
  const transport = createBridgeCommandTransport({
    bridgeHeaders: () => ({ "X-Aku-Capture-Instance": owner }),
    measureBridge: (_, fn) => fn(),
    now: () => elapsed,
    sleep: async ms => {
      elapsed += stall ? 70000 : ms;
      if (changeOwner) owner = "replacement";
    },
    request: async url => {
      if (url.endsWith("/claim")) {
        claims.push(elapsed);
        return elapsed < readyAt ? { status: 204 } : ok({ recapture: { id: "job", status: "claimed" } });
      }
      assert.equal(url, message.endpoint + "/api/media-recaptures/job");
      return ok({ recapture: { id: "job", status } });
    },
  });
  return { claims, send: () => transport.send({ ...message, owner: "host" }) };
}

test("media claim waits out the observed 3913 ms spacing gap", async () => {
  const f = spacedClaim({ readyAt: 3913 });
  assert.equal((await f.send()).payload.recapture.status, "claimed");
  assert.deepEqual(f.claims, [0, 1000, 3000, 6000]);
});

test("media claim is bounded and never repeats for another owner or nonqueued job", async () => {
  const f = spacedClaim();
  assert.equal((await f.send()).response.status, 204);
  assert.deepEqual(f.claims, [0, 1000, 3000, 6000, 9000, 12000]);
  for (const options of [{ status: "claimed" }, { status: "failed" }, { status: "completed" }, { stall: true }]) {
    const stopped = spacedClaim(options);
    await stopped.send();
    assert.deepEqual(stopped.claims, [0]);
  }
  const replaced = spacedClaim({ changeOwner: true });
  await assert.rejects(replaced.send(), /owner changed/i);
  assert.deepEqual(replaced.claims, [0]);
});

function fixture(media, stalled, part, status = "claimed", delivery = null) {
  const events = [], deadlines = [], late = Promise.withResolvers();
  let owner = "host", state = status, blocked = true, runId = "run";
  const commandGuard = createCommandGuard();
  const headers = () => ({ "X-Aku-Capture-Instance": owner });
  const measureBridge = (_, call) => call();
  const request = async (url, options) => {
    const claim = url.endsWith("/claim") || url.includes("/next?");
    const step = claim ? "claim" : options.method === "POST" ? url.split("/").at(-1) : "inspect";
    events.push(step);
    if (delivery && step === "observation") delivery.received = JSON.parse(options.body);
    if (step === "inspect") {
      assert.equal(url, message.endpoint + (media ? "/api/media-recaptures/job" : "/api/runs/run"));
      if (state === "stalled") return { ok: true, json: () => new Promise(() => {}) };
      if (state === "unrelated") return ok({ run: { id: "other", captureCollector: "bridge", bridgeCommandStatus: "completed" } });
      return ok(media ? { recapture: { id: "job", status: state } }
        : { run: { id: "run", bridgeCommandStatus: state, captureCollector: "bridge" } });
    }
    if (blocked && step === stalled) {
      if (part === "rejected") return { ok: false, status: 400, json: async () => ({ message: "rejected" }) };
      return part === "header" ? late.promise : { ok: true, status: 200, json: () => late.promise };
    }
    if (claim) return ok(media ? { recapture: { id: "job", payload: {} } }
      : { command: { id: runId, runId, type: "collect_visible", payload: { browserAdapter: "aku-bridge", ...delivery?.payload } } });
    return ok(media ? { recapture: { id: "job", status: "completed" } } : { run: { id: runId } });
  };
  const commandTransport = createBridgeCommandTransport({
    request, bridgeHeaders: headers, measureBridge,
    timeout(ms) {
      const controller = new AbortController();
      deadlines.push({ ms, controller });
      return controller.signal;
    },
  });
  const context = vm.createContext({
    linkedInDeliveryFrame, commandTransport, commandGuard, AkuBridgeError, splitCaptureClient: { headers },
    dispatchPacing: createDispatchPacing(), measureBridge, assertEndpoint() {}, assertRecaptureTarget() {},
    AkuXReplyDiagnostics: { serializeBridgeRequest: JSON.stringify }, serializeBridgeError: e => ({ message: e.message }),
    postCaptureSurfaceEvents: async () => {}, managedCaptureWindow: { release: async () => events.push("release") },
    captureWithSourceTabRecovery: async () => {
      events.push("capture");
      if (stalled === "failure") throw new Error("capture failed");
      return delivery?.observation ?? {};
    },
    createSingleFlightSessionPump, AbortSignal, backgroundDispatching: false, BACKGROUND_RELEASE_PUMP_MS: 55_000,
    BACKGROUND_DISPATCH_CONFIG_KEY: "config", chrome: { storage: { local: { get: async () => ({ config: message }) } } },
    releaseTerminalBackgroundLease: async config => config, bridgeHeaders: headers,
    reloadCoordinator: { run: call => call() }, reportDispatch() {}, reportWorkerIssue() {},
    fetch: async () => ok({ runId }),
  });
  vm.runInContext([
    section("async function dispatchRun(", "function scheduleSourceAccessReconciliation("),
    section("async function dispatchMediaRecapture(", "async function captureWithSourceTabRecovery("),
    section("async function claimCommand(", "function bridgeHeaders("),
    section("async function pumpBackgroundSession(", "async function releaseCaptureSurfaceWithTelemetry("),
    "this.pump = queueBackgroundSessionPump;",
  ].join("\n"), context);
  return {
    context, events, deadlines, commandGuard,
    dispatch: () => media ? context.dispatchMediaRecapture(message) : context.dispatchRun(message),
    resume(next) { blocked = false; state = next; },
    replace() { owner = "replacement"; },
    nextRun() { runId = "next"; blocked = false; },
    expire(ms) {
      assert.equal(deadlines.at(-1).ms, ms);
      deadlines.at(-1).controller.abort(new DOMException("expired", "TimeoutError"));
    },
    resolveLate() {
      const value = { command: { id: "late" }, recapture: { id: "job" } };
      late.resolve(part === "header" ? ok(value) : value);
    },
  };
}

for (const media of [false, true]) for (const part of ["header", "body"]) {
  const label = (media ? "recapture " : "capture ") + part;
  test(label + " timeout during claim requires a confirmed queued job before another claim", async () => {
    const f = fixture(media, "claim", part);
    const pending = assert.rejects(f.dispatch(), { name: "TimeoutError" });
    await settle();
    f.expire(10_000);
    await pending;
    f.resolveLate();
    await settle();
    assert.deepEqual(f.events, ["claim", "inspect"]);
    await assert.rejects(f.dispatch(), /did not confirm/);
    f.resume("queued");
    await f.dispatch();
    assert.deepEqual(f.events, ["claim", "inspect", "inspect", "inspect", "claim", "capture", "observation",
      ...media ? ["release"] : []]);
  });

  for (const status of ["completed", "claimed"]) {
    test(label + " timeout after observation reconciles " + status + " without a failure POST", async () => {
      const f = fixture(media, "observation", part, status);
      const request = f.dispatch();
      const pending = status === "completed" ? request : assert.rejects(request, { name: "TimeoutError" });
      await settle();
      f.expire(20_000);
      const result = await pending;
      if (media && status === "completed") assert.equal(result.status, "completed");
      f.resolveLate();
      await settle();
      assert.equal(f.commandGuard.isTerminal(media ? "job" : "run"), true);
      assert.deepEqual(f.events, ["claim", "capture", "observation", "inspect", ...media ? ["release"] : []]);
      assert.deepEqual(f.deadlines.map(d => d.ms), [10_000, 20_000, 5_000]);
    });
  }

  test(label + " timeout reporting failure preserves the capture error", async () => {
    const f = fixture(media, "failure", part, "failed");
    const pending = assert.rejects(f.dispatch(), /capture failed/);
    await settle();
    f.expire(20_000);
    await pending;
    assert.deepEqual(f.events, ["claim", "capture", "failure", "inspect", ...media ? ["release"] : []]);
  });
}

test("a stalled status read cannot hold the worker or authorize another claim", async () => {
  const f = fixture(false, "claim", "header", "stalled");
  const pending = assert.rejects(f.dispatch(), { name: "TimeoutError" });
  await settle();
  f.expire(10_000);
  await settle();
  f.expire(5_000);
  await pending;
  f.resume("claimed");
  await assert.rejects(f.dispatch(), /did not confirm/);
  assert.deepEqual(f.events, ["claim", "inspect", "inspect"]);
});

test("completion of an unrelated run cannot acknowledge a lost observation", async () => {
  const f = fixture(false, "observation", "header", "unrelated");
  const pending = assert.rejects(f.dispatch(), { name: "TimeoutError" });
  await settle();
  f.expire(20_000);
  await pending;
  assert.deepEqual(f.events, ["claim", "capture", "observation", "inspect"]);
});

for (const media of [true, false]) {
  test((media ? "recapture" : "capture") + " reconciles an HTTP 400 before reporting failure", async () => {
    for (const state of ["completed", "claimed", "failed"]) {
      const f = fixture(media, "observation", "rejected", state);
      if (state === "completed") await f.dispatch();
      else await assert.rejects(f.dispatch(), /rejected/);
      assert.deepEqual(f.events, ["claim", "capture", "observation", "inspect",
        ...state === "claimed" ? ["failure"] : [], ...media ? ["release"] : []]);
    }
  });
}

test("a lost claim releases the busy pump and permits another run", async () => {
  const f = fixture(false, "claim", "body");
  const wake = () => f.context.pump(message.endpoint, message.token, true);
  const first = wake();
  await settle();
  assert.equal(f.context.backgroundDispatching, true);
  f.expire(10_000);
  await first;
  assert.equal(f.context.backgroundDispatching, false);
  f.nextRun();
  await wake();
  assert.equal(f.context.backgroundDispatching, false);
  assert.deepEqual(f.events, ["claim", "inspect", "claim", "capture", "observation"]);
});

test("the replacement host never receives the previous host's reconciliation or failure", async () => {
  const f = fixture(false, "observation", "body");
  const pending = assert.rejects(f.dispatch(), { name: "TimeoutError" });
  await settle();
  f.replace();
  f.expire(20_000);
  await pending;
  assert.deepEqual(f.events, ["claim", "capture", "observation"]);
});

for (const part of ["header", "body"]) {
  test("split poll resumes after stalled " + part + " and ignores late actions", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const key = "a".repeat(64), url = message.endpoint + "/split-capture-host#" + key;
    const late = Promise.withResolvers(), actions = [], delays = [], signals = [];
    const action = id => ({ instanceEpoch: "epoch", action: { type: "ping", id } });
    const client = createSplitCaptureClient({
      chrome: { storage: { session: { set: async () => {}, remove: async () => {} } } },
      setInterval: () => 1, clearInterval() {}, diagnostic() {},
      delay: async ms => delays.push(ms),
      handlers: { configure_background: async () => {}, ping: async a => { actions.push(a.id); } },
      fetch: async (path, options) => {
        if (path.endsWith("/bootstrap")) return ok({ token: "t".repeat(40), instanceEpoch: "epoch" });
        if (path.includes("/results/")) return ok({});
        signals.push(options.signal);
        if (signals.length === 1) return part === "header" ? late.promise
          : { ok: true, status: 200, json: () => late.promise };
        if (signals.length === 2) return ok(action("next"));
        return { status: 410 };
      },
    });
    await client.connect({ key }, { url, tab: { id: 1, url } });
    await settle();
    t.mock.timers.tick(24_999);
    assert.equal(signals[0].aborted, false);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(signals[0].aborted, true);
    late.resolve(part === "header" ? ok(action("late")) : action("late"));
    await settle();
    assert.deepEqual(delays, [2_000]);
    assert.deepEqual(actions, ["next"]);
    assert.equal(signals.length, 3);
  });
}

test("the worker sends a bound progress frame with the original LinkedIn observation", async () => {
  const delivery = {
    payload: {
      source: "linkedin",
      adapterGrant: { version: 2, source: "linkedin", grantId: "bound", deadlineMs: Date.now() + 95000, browserMs: 45000, maxKeys: 12 },
      adapterDelivery: { seq: 1, usedMs: 0, usedKeys: 0, final: false },
    },
    observation: {
      snapshots: [{ blocks: [{ platformId: "first" }] }],
      coverage: { performedScrolls: 1, frontier: { hasMoreCandidateSignal: true, anchorKeys: ["first"] } },
    },
  };
  const f = fixture(false, null, null, "claimed", delivery);
  await f.dispatch();
  const { snapshots, coverage } = delivery.received.observation;
  assert.deepEqual(snapshots, delivery.observation.snapshots);
  assert.equal(coverage.adapterFrame.grantId, "bound");
  assert.equal(coverage.adapterFrame.stop, "progress");
  assert.equal(f.events.filter(step => step === "observation").length, 1);
});
