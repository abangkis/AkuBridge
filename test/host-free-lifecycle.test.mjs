import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { once } from "node:events";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { setImmediate as settle } from "node:timers/promises";

const retiredKeys = ["akuBrowserNativeRuntimeState", "akuBrowserNativeRuntimeSchedule", "akuBrowserNativeCodexState"];
const retiredAlarm = "akuBridgeNativeRuntimeCheck";
const dispatch = "akuBridgeBackgroundDispatch";

if (isMainThread) {
  for (const mode of ["development", "production-app"]) {
    for (const stale of [false, true]) {
      test(`${mode} worker, install, startup, updates and popup without a native host (stale=${stale})`, async t => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { mode, stale } });
        t.after(() => worker.terminate());
        const [code] = await once(worker, "exit");
        assert.equal(code, 0);
      });
    }
  }
} else {
  await exerciseLifecycle(workerData);
}

async function exerciseLifecycle({ mode, stale }) {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url)));
  assert.ok(!manifest.permissions.includes("nativeMessaging"));
  const deployment = {
    mode, identityProfile: mode,
    distribution: mode === "production-app" ? "installed-app" : "unpacked",
    runtimeLifecycle: mode === "production-app" ? "managed" : "manual",
    runtimeAcquisition: mode === "production-app" ? "bundled-installer" : "workspace",
  };
  registerHooks({
    load(url, context, next) {
      if (!url.endsWith("/bridge-deployment.js")) return next(url, context);
      return { shortCircuit: true, format: "module", source: "export const BRIDGE_DEPLOYMENT = " + JSON.stringify(deployment) };
    },
  });

  const protectedState = {
    [dispatch]: { endpoint: "http://127.0.0.1:11122", token: "x".repeat(40), sidecarProtocolMajor: 2 },
    akuBrowserSourceAccessSelection: { sources: ["x"] },
    unrelated: "keep",
  };
  const data = structuredClone(protectedState);
  const activeAlarms = new Set([dispatch, "unrelated"]);
  if (stale) {
    for (const key of retiredKeys) data[key] = { errorCode: "native_host_not_found" };
    activeAlarms.add(retiredAlarm);
  }
  const events = {}, messages = [], scheduled = [], opened = [];
  const event = name => ({ addListener(handler) { events[name] = handler; } });
  const noop = async () => {};
  const local = {
    get: async key => typeof key === "string" ? { [key]: data[key] } : { ...data },
    set: async values => Object.assign(data, values),
    remove: async keys => { for (const key of [keys].flat()) delete data[key]; },
  };
  const requests = [];
  globalThis.fetch = async url => { requests.push(String(url)); throw new Error("offline fixture"); };
  // The mock feed endpoint is deliberately offline during dispatch recovery.
  console.info = () => {};
  console.warn = () => {};
  globalThis.chrome = {
    runtime: {
      id: "fixture", getManifest: () => manifest,
      onInstalled: event("installed"), onStartup: event("startup"), onMessage: event("message"),
      ...(stale ? { sendNativeMessage: host => messages.push(host) } : {}),
    },
    alarms: {
      onAlarm: event("alarm"),
      clear: async name => activeAlarms.delete(name),
      create: async name => { scheduled.push(name); activeAlarms.add(name); },
    },
    storage: { local, session: { get: async () => ({}), set: noop, remove: noop } },
    tabs: { onUpdated: event("updated"), query: async () => [], create: async options => opened.push(options) },
    windows: { getAll: async () => [] },
    scripting: { getRegisteredContentScripts: async () => [], registerContentScripts: noop, unregisterContentScripts: noop },
    permissions: { getAll: async () => ({ origins: [] }), contains: async () => false, onAdded: event("added"), onRemoved: event("removed") },
  };

  function assertClean() {
    for (const key of retiredKeys) assert.equal(Object.hasOwn(data, key), false);
    for (const [key, value] of Object.entries(protectedState)) assert.deepEqual(data[key], value);
    assert.equal(activeAlarms.has(retiredAlarm), false);
    assert.ok(activeAlarms.has(dispatch) && activeAlarms.has("unrelated"));
    assert.ok(!scheduled.includes(retiredAlarm));
    assert.deepEqual(messages, []);
  }
  await import(new URL("../" + manifest.background.service_worker, import.meta.url));
  await settle();
  assertClean();
  for (const reason of ["install", "update", "chrome_update", "shared_module_update"]) {
    events.installed({ reason });
    await settle();
    assertClean();
  }
  events.startup();
  events.alarm({ name: retiredAlarm });
  await settle();
  assertClean();
  let click;
  globalThis.document = { querySelector: selector => {
    assert.equal(selector, "#open-akubrowser");
    return { addEventListener(type, handler) { if (type === "click") click = handler; } };
  } };
  globalThis.close = () => {};
  await import("../popup.js");
  click();
  await settle();
  assert.deepEqual(opened, [{ url: "http://127.0.0.1:11122/", active: true }]);
  assertClean();
  assert.ok(requests.some(url => url.endsWith("/bridge/heartbeat")));
  await import("../service-worker.js?restart");
  await settle();
  assertClean();
}
