import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { reportWorkerIssue } from "../diagnostics/worker-operations.js";

test("worker projects only catalog values and cannot fail an operation when its sink fails", t => {
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => { throw new Error("sink offline"); });
  reportWorkerIssue("alarm_dispatch_poll", {
    code: "background_dispatch_deferred", message: "private token",
    details: { stage: "heartbeat_refresh", url: "private URL" },
  });
  reportWorkerIssue("remove_obsolete_schedule", "private error");
  reportWorkerIssue("background_command", { code: "private code" });
  reportWorkerIssue("private phase");
  const [first, second] = warn.mock.calls.map(call => call.arguments);
  assert.equal(first[0], "bridge_activity");
  assert.deepEqual(first[1], { operation: "service_worker", phase: "alarm_dispatch_poll",
    level: "warn", sequence: first[1].sequence, reason: "background_dispatch_deferred", step: "heartbeat_refresh" });
  assert.equal(second[1].sequence, first[1].sequence + 1);
  assert.equal(second[1].reason, "unavailable");
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(error.mock.callCount(), 1);
  assert.equal(error.mock.calls[0].arguments[1].reason, "unavailable");
});

test("worker entry reports startup, installation, permission and alarm failures through the recorder", async t => {
  const rows = [];
  for (const level of ["warn", "error"]) t.mock.method(console, level, (...args) => rows.push(args));
  const listeners = {};
  const on = name => ({ addListener(callback) { listeners[name] = callback; } });
  const unavailable = async () => { throw new Error("private tab, path and token"); };
  const previous = globalThis.chrome;
  t.after(() => { if (previous === undefined) delete globalThis.chrome; else globalThis.chrome = previous; });
  globalThis.chrome = {
    runtime: { id: "fixture", getManifest: () => ({ version: "0.9.100" }),
      onInstalled: on("install"), onStartup: on("startup"), onMessage: on("message") },
    alarms: { create: async () => {}, clear: async () => {}, onAlarm: on("alarm") },
    storage: { local: { get: unavailable, set: unavailable, remove: unavailable }, session: { get: async () => ({}), set: async () => {} } },
    tabs: { onUpdated: on("updated") },
    permissions: { getAll: unavailable, onAdded: on("added"), onRemoved: on("removed") },
  };
  await import("../service-worker.js");
  await settle();
  listeners.install({ reason: "install" });
  listeners.startup();
  listeners.added();
  listeners.alarm({ name: "akuBridgeBackgroundDispatch" });
  await settle();
  const phases = rows.map(([marker, event]) => {
    assert.equal(marker, "bridge_activity");
    assert.equal(event.operation, "service_worker");
    assert.equal(event.reason, "unavailable");
    return event.phase;
  });
  for (const expected of ["remove_obsolete_schedule", "resume_self_reload", "restore_dispatch", "resume_install_recovery",
    "recover_installed_tab", "resume_startup_recovery", "reconcile_install_permissions",
    "reconcile_startup_permissions", "reconcile_changed_permissions", "alarm_dispatch_poll"]) {
    assert.ok(phases.includes(expected), expected);
  }
  assert.doesNotMatch(JSON.stringify(rows), /private tab/);
  await t.test("worker routes content diagnostics by sender and projects only allowed fields", sub => {
    const info = sub.mock.method(console, "info", () => {});
    const source = { id: "fixture", frameId: 0, tab: { id: 11 }, url: "https://x.com/home" };
    const host = { ...source, url: "http://localhost:11122/split-capture-host#private" };
    const event = { operation: "x_post_roots", phase: "quote_root", outcome: "none", sequence: 2 };
    const send = (payload, sender) => {
      let result;
      listeners.message({ type: "AKU_BRIDGE_CAPTURE_DECISION", event: payload }, sender, response => { result = response; });
      return result.ok;
    };
    assert.equal(send({ ...event, url: "private" }, source), true);
    assert.equal(send(event, host), false);
    assert.equal(send({ ...event, outcome: "private" }, source), false);
    assert.equal(send({ ...event, sequence: -1 }, source), false);
    assert.equal(send(event, { ...source, frameId: 1 }), false);
    assert.equal(send(event, { ...source, id: "foreign" }), false);
    const handshake = { operation: "capture_host", phase: "entry", outcome: "started", sequence: 1 };
    assert.equal(send(handshake, host), true);
    assert.equal(send(handshake, { ...host, url: "http://localhost:11122/settings" }), false);
    assert.deepEqual(info.mock.calls.map(call => call.arguments), [
      ["bridge_activity", event], ["bridge_activity", handshake],
    ]);
  });
});
