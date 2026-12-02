import test from "node:test";
import assert from "node:assert/strict";
import {
  AKU_BROWSER_INSTALL_RECOVERY_MAX_TABS,
  AKU_BROWSER_INSTALL_RECOVERY_TTL_MS,
  AKU_BROWSER_TAB_BRIDGE_FILES,
  AKU_BROWSER_LOOPBACK_URL_PATTERNS,
  createInstalledAkuBrowserTabRecovery,
  isCurrentInstalledAkuBrowserTabRecovery,
  isTrustedAkuBrowserTab,
  selectInstalledAkuBrowserTabs,
  retryInstalledAkuBrowserTabRecovery,
  shouldRecoverInstalledAkuBrowserTabs,
} from "../extension-install-recovery-policy.js";

test("transient injection failure recovers without a new tab event or reload", async () => {
  let calls = 0;
  const waits = [];
  assert.equal(await retryInstalledAkuBrowserTabRecovery(async () => {
    if (++calls === 1) throw new Error("frame navigated");
    return true;
  }, { expiresAt: 1000, now: () => 0, wait: async (ms) => waits.push(ms) }), true);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [250]);
});

test("persistent injection failures stop after three attempts", async () => {
  let calls = 0;
  await assert.rejects(retryInstalledAkuBrowserTabRecovery(async () => {
    calls++;
    throw new Error("injection unavailable");
  }, { expiresAt: 1000, now: () => 0, wait: async () => {} }), /injection unavailable/);
  assert.equal(calls, 3);
});

test("recovery expires between retries and does not retry a rejected tab", async () => {
  let calls = 0;
  let now = 0;
  assert.equal(await retryInstalledAkuBrowserTabRecovery(async () => {
    calls++;
    throw new Error("navigation");
  }, { expiresAt: 100, now: () => now, wait: async () => { now = 100; } }), false);
  assert.equal(calls, 1);
  calls = 0;
  assert.equal(await retryInstalledAkuBrowserTabRecovery(async () => {
    calls++;
    return false;
  }, { expiresAt: 100, now: () => 0 }), false);
  assert.equal(calls, 1);
});

test("development and installed-app lanes recover only after install or update", () => {
  for (const mode of ["development", "production-app"]) {
    assert.equal(shouldRecoverInstalledAkuBrowserTabs({ mode, reason: "install" }), true);
    assert.equal(shouldRecoverInstalledAkuBrowserTabs({ mode, reason: "update" }), true);
    assert.equal(shouldRecoverInstalledAkuBrowserTabs({ mode, reason: "chrome_update" }), false);
  }
  assert.equal(shouldRecoverInstalledAkuBrowserTabs({ mode: "production-store", reason: "install" }), false);
  assert.equal(shouldRecoverInstalledAkuBrowserTabs({ mode: "development", reason: "startup" }), false);
});

test("recovery trusts only the two exact AkuBrowser loopback origins", () => {
  assert.deepEqual(AKU_BROWSER_LOOPBACK_URL_PATTERNS, [
    "http://127.0.0.1:11122/*",
    "http://localhost:11122/*",
  ]);
  assert.deepEqual(AKU_BROWSER_TAB_BRIDGE_FILES, [
    "diagnostics/state-core.js", "diagnostics/recorder.js", "diagnostics/capture-decisions.js",
    "split-capture-host.js", "aku-browser-tab-bridge.js",
  ]);
  assert.equal(isTrustedAkuBrowserTab({ id: 1, url: "http://127.0.0.1:11122/" }), true);
  assert.equal(isTrustedAkuBrowserTab({ id: 2, url: "http://localhost:11122/settings" }), true);
  for (const url of [
    "https://127.0.0.1:11122/",
    "http://127.0.0.1:11123/",
    "http://127.0.0.2:11122/",
    "http://attacker.example/",
    "http://user:pass@127.0.0.1:11122/",
  ]) {
    assert.equal(isTrustedAkuBrowserTab({ id: 3, url }), false, url);
  }
  assert.equal(isTrustedAkuBrowserTab({ id: 4, url: "http://127.0.0.1:11122/", discarded: true }), false);
});

test("candidate selection is idempotent, active-first, and bounded", () => {
  const tabs = Array.from({ length: AKU_BROWSER_INSTALL_RECOVERY_MAX_TABS + 2 }, (_, index) => ({
    id: index + 1,
    url: "http://127.0.0.1:11122/",
    active: index === 2,
    status: "complete",
    lastAccessed: index,
  })).concat({
    id: 99,
    url: "http://127.0.0.1:11122/",
    active: true,
    status: "loading",
    lastAccessed: 99,
  });
  const selected = selectInstalledAkuBrowserTabs(tabs);
  assert.equal(selected.length, AKU_BROWSER_INSTALL_RECOVERY_MAX_TABS);
  assert.equal(selected[0].id, 3);
  assert.equal(selected.some((tab) => tab.id === 99), false);
  assert.deepEqual(
    selectInstalledAkuBrowserTabs(tabs, { attemptedTabIds: selected.map((tab) => tab.id) }),
    [
      {
        id: 2,
        url: "http://127.0.0.1:11122/",
        active: false,
        status: "complete",
        lastAccessed: 1,
      },
      {
        id: 1,
        url: "http://127.0.0.1:11122/",
        active: false,
        status: "complete",
        lastAccessed: 0,
      },
    ],
  );
});

test("recovery state is short-lived and carries a per-event idempotence key", () => {
  const state = createInstalledAkuBrowserTabRecovery({ reason: "install", version: "0.8.0", now: 100 });
  assert.equal(state.eventKey, "install:0.8.0");
  assert.deepEqual(state.attemptedTabIds, []);
  assert.equal(state.expiresAt, 100 + AKU_BROWSER_INSTALL_RECOVERY_TTL_MS);
  assert.equal(isCurrentInstalledAkuBrowserTabRecovery(state, { now: 100 }), true);
  assert.equal(isCurrentInstalledAkuBrowserTabRecovery(state, { now: state.expiresAt }), false);
  assert.equal(
    isCurrentInstalledAkuBrowserTabRecovery({ ...state, eventKey: "update:0.8.0" }, { now: 100 }),
    false,
  );
  assert.equal(
    isCurrentInstalledAkuBrowserTabRecovery({ ...state, expiresAt: state.createdAt }, { now: 100 }),
    false,
  );
  assert.throws(
    () => createInstalledAkuBrowserTabRecovery({ reason: "startup", version: "0.8.0" }),
    /Unsupported AkuBridge install recovery reason/,
  );
});
