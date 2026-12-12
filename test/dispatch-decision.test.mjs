import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createBridgeCommandTransport } from "../bridge-command-transport.js";
import { createSingleFlightSessionPump, createDispatchPacing, readDispatchDecision } from "../background-session-pump.js";

const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
const block = (start, end) => worker.slice(worker.indexOf(start), worker.indexOf(end, worker.indexOf(start)));
const start = Date.parse("2026-12-12T10:35:09.946Z");
const endpoint = "http://127.0.0.1:11122";
function noContent(state, until) {
  const headers = new Headers();
  if (state) headers.set("X-Aku-Dispatch-State", state);
  if (until) headers.set("X-Aku-Dispatch-Not-Before", until);
  return { status: 204, headers };
}

test("diagnostics keep delivery and lease sequences separate and exclude raw response values", () => {
  const events = [];
  const context = vm.createContext({ console: { info: (_, event) => events.push({ ...event }) } });
  for (const name of ["state-core", "recorder", "capture-decisions"]) {
    vm.runInContext(readFileSync(new URL("../diagnostics/" + name + ".js", import.meta.url), "utf8"), context);
  }
  const receipt = context.AkuCaptureDecisionDiagnostics.create("surface_delivery");
  const lease = context.AkuCaptureDecisionDiagnostics.create("background_lease");
  receipt("receipt", "retry");
  receipt("receipt", "token and URL");
  lease("terminal_cleanup", "verified");
  receipt("receipt", "recovered");
  receipt("feed_recovery", "window_focused");
  receipt("feed_recovery", "private-url");
  receipt("feed_recovery", "moved");
  assert.deepEqual(events, [
    { operation: "surface_delivery", phase: "receipt", sequence: 1, outcome: "retry" },
    { operation: "background_lease", phase: "terminal_cleanup", sequence: 1, outcome: "verified" },
    { operation: "surface_delivery", phase: "receipt", sequence: 2, outcome: "recovered" },
    { operation: "surface_delivery", phase: "feed_recovery", sequence: 3, outcome: "window_focused" },
    { operation: "surface_delivery", phase: "feed_recovery", sequence: 4, outcome: "moved" },
  ]);
});

test("dispatch decisions accept only explicit states and UTC pacing deadlines", () => {
  for (const state of [null, "private-token", "already_claimed", "empty", "capture_active"]) {
    assert.deepEqual(readDispatchDecision(noContent(state, "2026-12-12T10:35:19.008Z")),
      { state: !state || state === "private-token" ? "unavailable" : state });
  }
  for (const until of [null, "0", "yesterday", "2026-02-31T10:35:19Z", "2026-12-12T10:35:19.0009Z"]) {
    assert.deepEqual(readDispatchDecision(noContent("capture_spacing", until)), { state: "capture_spacing" });
  }
});

function pumpFixture(scenario) {
  let now = start, owner = "original", runId = "run", blocked = false;
  const config = { endpoint, token: "token", activeLeaseId: "batch" };
  const claims = [], waits = [], events = [], captures = [], polls = [], failures = [];
  const realm = vm.createContext({
    createSingleFlightSessionPump, readDispatchDecision, dispatchPacing: createDispatchPacing(),
    splitCaptureClient: { headers: () => ({ "X-Aku-Capture-Instance": owner }) },
    BACKGROUND_DISPATCH_CONFIG_KEY: "config", BACKGROUND_RELEASE_PUMP_MS: 55_000,
    chrome: { storage: { local: { get: async () => ({ config: { ...config } }) } } },
    releaseTerminalBackgroundLease: async value => blocked ? null : value,
    Date: { now: () => now }, backgroundDispatching: false, AbortSignal,
    bridgeHeaders: () => ({ "X-Aku-Capture-Instance": owner }), measureBridge: (_, call) => call(), reloadCoordinator: { run: task => task() },
    reportDispatch: (...args) => events.push(args.join("/")), reportWorkerIssue: (...args) => failures.push(args),
    delay: async ms => {
      waits.push(ms);
      if (scenario === "timeline") {
        await assert.rejects(realm.claimCommand(endpoint, "token", runId), /No queued browser command/);
      }
      now += ms;
      if (scenario === "owner") owner = "new";
      if (scenario === "lease") config.activeLeaseId = "new";
      if (scenario === "token") config.token = "new";
      if (scenario === "run") runId = "new";
      if (scenario === "cleanup") blocked = true;
    },
    fetch: async url => {
      if (url.endsWith("/pending")) {
        polls.push(now);
        if (scenario === "cancel" && waits.length) return noContent();
        return { ok: true, json: async () => ({ runId }) };
      }
      assert.ok(url.endsWith("/next?runId=run"));
      claims.push(now);
      if (scenario === "legacy") return { status: 204 };
      if (["empty", "already_claimed", "capture_active"].includes(scenario)) return noContent(scenario);
      if (claims.length === 1 || scenario === "repeated") {
        const wait = scenario === "long" ? 60_000 : scenario === "expired" ? -1 : 9062;
        return noContent(scenario === "backoff" ? "temporary_backoff" : "capture_spacing",
          new Date(now + wait).toISOString());
      }
      return { ok: true, json: async () => ({ command: { id: "c", runId } }) };
    },
    dispatchRun: async message => {
      const command = await realm.claimCommand(message.endpoint, message.token, message.runId, message.background);
      captures.push(command.id);
      delete config.activeLeaseId;
    },
  });
  realm.commandTransport = createBridgeCommandTransport({ request: realm.fetch,
    bridgeHeaders: realm.bridgeHeaders, measureBridge: realm.measureBridge });
  vm.runInContext(block("async function pumpBackgroundSession(", "async function releaseCaptureSurfaceWithTelemetry(") +
    block("async function claimCommand(", "async function postBridgeResult(") +
    "\nthis.pump = queueBackgroundSessionPump;", realm);
  const wake = () => realm.pump(endpoint, "token", true);
  return { wake, claims, waits, events, captures, polls, failures, realm };
}

test("scheduled retries recheck the lease and pending run, respecting the exact deadline across triggers", async () => {
  for (const scenario of ["spacing", "timeline", "backoff", "direct"]) {
    const f = pumpFixture(scenario);
    if (scenario === "direct") await assert.rejects(f.realm.claimCommand(endpoint, "token", "run"), /No queued/);
    await Promise.all([f.wake(), f.wake()]);
    assert.deepEqual(f.failures, []);
    assert.deepEqual(f.waits, [9062]);
    assert.deepEqual(f.polls, [start, start + 9062]);
    assert.deepEqual(f.claims, [start, start + 9062]);
    assert.deepEqual(f.captures, ["c"]);
    assert.ok(f.events.includes("command/" + (scenario === "backoff" ? "temporary_backoff" : "capture_spacing")));
  }
});

test("no replay after owner, run or lease changes or blocked cleanup", async () => {
  for (const scenario of ["owner", "lease", "token", "run", "cleanup", "cancel"]) {
    const f = pumpFixture(scenario);
    await f.wake();
    assert.deepEqual(f.waits, [9062]);
    assert.deepEqual(f.claims, [start], scenario);
    assert.deepEqual(f.failures, []);
    assert.deepEqual(f.captures, []);
  }
});

test("legacy, stale, untimed and over-budget decisions stop without spinning", async () => {
  for (const scenario of ["legacy", "expired", "long", "empty", "already_claimed", "capture_active", "repeated"]) {
    const f = pumpFixture(scenario);
    await f.wake();
    assert.deepEqual(f.failures, []);
    assert.deepEqual(f.captures, []);
    assert.equal(f.claims.length, scenario === "repeated" ? 3 : 1);
    assert.equal(f.waits.length, scenario === "repeated" ? 2 : 0);
    if (scenario === "legacy") assert.ok(f.events.includes("command/unavailable"));
  }
});
