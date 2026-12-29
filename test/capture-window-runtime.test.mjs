import { createBackgroundLeaseReleaser, nextLeaseAction } from "../background-lease-release.js";
import { createSingleFlightSessionPump } from "../background-session-pump.js";
import { createBackgroundDispatchStore } from "../background-dispatch-store.js";
import { createReloadCoordinator } from "../reload-coordinator.js";
import { createSplitCaptureClient } from "../split-capture-client.js";
import { createBridgeTiming } from "../diagnostics/bridge-timing.js";
import { checkInstagramRendering, stalledPrompt } from "../diagnostics/instagram-render-pilot.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  CAPTURE_SURFACE_LEDGER_STORAGE_KEY,
  CAPTURE_WINDOW_STORAGE_KEY,
  createManagedCaptureWindowRuntime,
  normalizeManagedCaptureState,
} from "../capture-window-runtime.js";
import { focusPolicyEvidence } from "../capture-surface-telemetry.js";
import { createSurfaceCleanupJournal, CLEANUP_JOURNAL_BACKUP_KEY, CLEANUP_JOURNAL_KEY } from "../surface-cleanup-journal.js";
import { isVerifiedSurfaceCleanupReceipt } from "../surface-cleanup-receipt.js";
import { AkuBridgeError, serializeBridgeError, createTabLease, validateTabLease } from "../bridge-runtime-policy.js";
import { sourceDefinition, sourceHydrationTimeout, matchPatternsFor } from "../source-catalog.js";
import { chooseSourceTab, expectedFeedUrl, isCanonicalFeedUrl } from "../source-tab-policy.js";
import { planCaptureVisibility } from "../capture-visibility-policy.js";
import { captureRequiresVisualHydration } from "../capture-readiness-policy.js";
import { createCaptureSurfaceReporter } from "../capture-surface-reporting.js";
import { hiddenFeedNeedsRender, linkedInMoveProbe } from "../managed-load-recovery-policy.js";
import { createRetainedOperationFixture } from "./helpers/capture-surface-reporting-fixture.mjs";
import { captureSurfacePolicyIdentity } from "../capture-surface-policy.js";
let backgroundFocusViolations = 0;
test.afterEach(() => {
  const violations = backgroundFocusViolations;
  backgroundFocusViolations = 0;
  assert.equal(violations, 0, "background capture attempted affirmative foregrounding");
});

// Every fixture rejects foreground writes unless its explicit-action test
// opens this gate. This applies to all routine capture/release tests below.
function backgroundOutcome(overrides = {}) {
  return { changed: false, restored: false, preserved: true, contained: true,
    focusContext: "chrome", ...focusPolicyEvidence(), ...overrides };
}

test("managed capture starts minimized even while Chrome is focused and preserves the working tab", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x", {
    leaseId: "session-1",
  });

  assert.equal(prepared.opened, true);
  assert.equal(prepared.tab.url, "https://x.com/home");
  assert.equal(chrome.createdWindowOptions.focused, false);
  assert.equal(chrome.createdWindowOptions.state, "minimized");
  assert.equal(chrome.createdWindowOptions.width, undefined);
  assert.equal(chrome.createdWindowOptions.height, undefined);
  assert.deepEqual(await prepared.verifyFocus(), backgroundOutcome());
  assert.equal(chrome.focusedWindowId, 1);
  assert.equal(chrome.activeByWindow.get(1), 11);
});

test("managed capture does not override a user's later tab choice", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x", {
    leaseId: "session-1",
  });
  chrome.addTab(1, "https://example.com/new-work", 12);
  chrome.activeByWindow.set(1, 12);

  assert.deepEqual(await prepared.verifyFocus(), backgroundOutcome());
  assert.equal(chrome.activeByWindow.get(1), 12);
});

test("creation diagnostics preserve returned and immediate readback state before containment", async () => {
  const chrome = fakeChrome();
  chrome.chromeFocused = false;
  chrome.focusOnCreate = true;
  const create = chrome.windows.create;
  chrome.windows.create = async (options) => ({ ...await create(options), state: "normal", focused: true });
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  const detail = prepared.lifecycleEvents.find((event) => event.event === "created").detail;
  assert.equal(detail.captureWindowRuntimeRevision, "managed-window-lease-reuse-v2");
  assert.equal(detail.requestedWindowState, "minimized");
  assert.equal(detail.returnedWindowState, "normal");
  assert.equal(detail.returnedWindowFocused, true);
  assert.equal(detail.readbackWindowState, "normal");
  assert.equal(detail.readbackWindowFocused, true);
  assert.equal(detail.windowReadbackAvailable, true);
  assert.equal(detail.focusContained, true);
  assert.equal((await chrome.windows.get(prepared.tab.windowId)).state, "minimized");
  assert.equal(JSON.stringify(detail).includes("https://"), false);
});

test("diagnostic read failure stays unknown without failing capture", async () => {
  const chrome = fakeChrome();
  const get = chrome.windows.get;
  let first = true;
  chrome.windows.get = async (...args) => {
    if (args[0] === 2 && first) { first = false; throw new Error("private diagnostic error"); }
    return get(...args);
  };
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  const detail = prepared.lifecycleEvents.find((event) => event.event === "created").detail;
  assert.equal(detail.windowReadbackAvailable, false);
  assert.equal(detail.readbackWindowState, "unknown");
  assert.equal(detail.readbackWindowFocused, null);
  assert.equal(detail.returnedWindowState, "unknown");
  assert.equal(detail.returnedWindowFocused, null);
  assert.equal(JSON.stringify(detail).includes("private diagnostic error"), false);
});

test("managed capture contains its activated window without restoring the app UI", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x", {
    leaseId: "session-1",
  });
  chrome.focusedWindowId = 2;

  assert.deepEqual(await prepared.requireFocus("target_loaded"), backgroundOutcome({
    changed: true, contained: true, containmentApplied: true, focusContext: "external",
  }));
  assert.equal(chrome.chromeFocused, false);
  assert.equal(chrome.activeByWindow.get(1), 11);
  assert.deepEqual(chrome.windowUpdates, [{ id: 2, state: "minimized" }]);
  assert.equal(prepared.lifecycleEvents.some((event) => event.detail.containmentApplied), true);
});

test("managed capture never restores a last-focused Chrome window when another app was initially focused", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x");
  chrome.focusedWindowId = first.tab.windowId;
  chrome.chromeFocused = false;
  const prepared = await runtime.prepare("x");

  assert.equal(prepared.focusSnapshot.kind, "external");
  assert.deepEqual(await prepared.verifyFocus(), backgroundOutcome({ contained: true, focusContext: "external" }));
  assert.deepEqual(chrome.windowUpdates, []);
  assert.equal(chrome.chromeFocused, false);
  assert.equal(prepared.lifecycleEvents.some((event) => event.event === "focus_intervention"), false);
});

test("external focus contains create-time activation and sequential source window reuse", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  chrome.focusOnCreate = true;
  chrome.focusManagedWindowOnTabActivation = true;
  let sharedWindowId = null;
  for (const source of ["x", "linkedin"]) {
    chrome.chromeFocused = false;
    const prepared = await runtime.prepare(source, { leaseId: "external-session" });
    if (sharedWindowId === null) sharedWindowId = prepared.tab.windowId;
    assert.equal(prepared.tab.windowId, sharedWindowId);
    assert.equal(chrome.createdWindowOptions.state, "minimized");
    assert.equal(chrome.createdWindowOptions.width, undefined);
    assert.equal(chrome.chromeFocused, false);
    assert.equal((await chrome.windows.get(prepared.tab.windowId)).state, "minimized");
    assert.equal(prepared.lifecycleEvents.some((event) => event.event === "focus_intervention" && event.detail.contained === true && event.detail.changed === true), true);
    assert.equal(prepared.lifecycleEvents.filter((event) => event.event === "focus_intervention").length, 1);
    await runtime.releaseSource(source, "external-session");
  }
  assert.equal(chrome.createdWindowOptionsList.length, 1);
  assert.equal(chrome.windowUpdates.some((update) => update.focused === true), false);
});

test("preemptively minimized capture does not report an intervention on unchanged checks", async () => {
  const chrome = fakeChrome();
  chrome.chromeFocused = false;
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  const created = prepared.lifecycleEvents.find((event) => event.event === "created");
  assert.equal(created.detail.focusContext, "external");
  assert.equal(created.detail.focusContained, true);
  assert.equal(created.detail.focusIntervention, false);
  await prepared.verifyFocus();
  await prepared.requireFocus("target_loaded");
  assert.equal(prepared.lifecycleEvents.some((event) => event.event === "focus_intervention"), false);
  assert.deepEqual(chrome.windowUpdates, []);
});

test("external focus contains reused source and recapture tab activation", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x");
  chrome.chromeFocused = false;
  chrome.focusManagedWindowOnTabActivation = true;
  const prepared = await runtime.prepare("linkedin");
  assert.equal(chrome.chromeFocused, false);
  await prepared.openTargetTab("https://www.linkedin.com/feed/update/urn:li:activity:123456789/");
  assert.equal(chrome.chromeFocused, false);
  assert.equal(chrome.windowUpdates.some((update) => update.focused === true), false);
});

test("external focus fails closed if Chrome ignores containment", async () => {
  const chrome = fakeChrome();
  chrome.chromeFocused = false;
  chrome.focusOnCreate = true;
  chrome.failMinimize = true;
  await assert.rejects(createManagedCaptureWindowRuntime(chrome).prepare("x"), (error) => error.details.focusOutcome.preserved === false);
  assert.equal(chrome.windowUpdates.some((update) => update.focused === true), false);
  assert.deepEqual(chrome.removedWindowIds, [2]);
  assert.equal((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], undefined);
});

test("failed new-tab containment removes only the new source tab and preserves existing tabs", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x");
  chrome.chromeFocused = false;
  chrome.focusManagedWindowOnTabActivation = true;
  chrome.afterTabUpdate = () => {
    chrome.failMinimize = true;
    chrome.addTab(first.tab.windowId, "https://example.com/user", 999);
  };
  await assert.rejects(runtime.prepare("linkedin"), (error) => error.details.focusOutcome.preserved === false);
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.equal(chrome.removedTabIds.length, 1);
  assert.notEqual(chrome.removedTabIds[0], first.tab.id);
  assert.equal((await chrome.tabs.get(first.tab.id)).url, "https://x.com/home");
  assert.equal((await chrome.tabs.get(999)).url, "https://example.com/user");
  const state = (await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY];
  assert.equal(state.tabs.x, first.tab.id);
  assert.equal(state.tabs.linkedin, undefined);
});

test("unknown focus is explicit and containment cannot claim a known focus outcome", async () => {
  const chrome = fakeChrome();
  chrome.windows.getLastFocused = async () => { throw new Error("unavailable"); };
  await assert.rejects(createManagedCaptureWindowRuntime(chrome).prepare("x"), (error) => error.details.focusOutcome.focusContext === "unknown" && error.details.focusOutcome.preserved === false);
  assert.equal(chrome.createdWindowOptions.state, "minimized");
});

test("external focus still permits explicit foreground recapture then contains on exit", async () => {
  const chrome = fakeChrome();
  chrome.chromeFocused = false;
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  chrome.allowFocusedWrites = true;
  await prepared.showForeground({ userAuthorized: true });
  chrome.allowFocusedWrites = false;
  assert.equal(chrome.chromeFocused, true);
  assert.equal((await chrome.windows.get(prepared.tab.windowId)).state, "normal");
  const outcome = await prepared.verifyFocus();
  assert.equal(outcome.contained, true);
  assert.equal(outcome.restored, false);
  assert.equal(chrome.chromeFocused, false);
});

test("managed capture respects switching to another app during capture", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  chrome.focusedWindowId = prepared.tab.windowId;
  chrome.chromeFocused = false;

  assert.equal((await prepared.requireFocus("target_loaded")).contained, true);
  assert.equal((await prepared.verifyFocus()).contained, true);
  assert.deepEqual(chrome.windowUpdates, []);
  assert.equal(prepared.focusSnapshot.kind, "external");
  assert.equal(chrome.chromeFocused, false);
});

test("observed app switch permanently revokes restoration before a later managed steal", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  chrome.chromeFocused = false;
  await prepared.verifyFocus();
  chrome.focusManagedWindowOnTabActivation = true;
  await prepared.openTargetTab("https://x.com/example/status/123");
  assert.equal(prepared.focusSnapshot.kind, "external");
  assert.equal(chrome.chromeFocused, false);
  assert.equal(chrome.windowUpdates.some((update) => update.focused === true), false);
  assert.equal(prepared.lifecycleEvents.filter((event) => event.detail.phase === "focus_authority_revoked").length, 1);
  assert.equal(prepared.lifecycleEvents.find((event) => event.detail.phase === "focus_authority_revoked").detail.reason, "user_app_switch");
});

test("bounded verification contains delayed target activation after an observed app switch", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  chrome.chromeFocused = false;
  await prepared.verifyFocus();
  chrome.afterTabUpdate = () => {
    setTimeout(() => {
      chrome.focusedWindowId = prepared.tab.windowId;
      chrome.chromeFocused = true;
    }, 20);
  };
  await prepared.openTargetTab("https://x.com/example/status/123");
  assert.equal(chrome.chromeFocused, false);
  assert.equal(chrome.windowUpdates.some((update) => update.focused === true), false);
  assert.equal(prepared.lifecycleEvents.some((event) => event.detail.phase === "delayed_focus_verification" && event.detail.contained === true), true);
});

test("bounded verification contains delayed managed activation without restoration", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  chrome.afterTabUpdate = () => {
    chrome.afterTabUpdate = null;
    setTimeout(() => { chrome.focusedWindowId = prepared.tab.windowId; }, 70);
  };
  await prepared.openTargetTab("https://x.com/example/status/123");
  assert.equal(chrome.chromeFocused, false);
  assert.equal(prepared.lifecycleEvents.some((event) => event.detail.phase === "delayed_focus_verification" && event.detail.contained === true), true);
});

test("unobserved external-to-managed switch cannot restore the previous app window", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  chrome.chromeFocused = false; // User switched between observations.
  chrome.focusedWindowId = prepared.tab.windowId;
  chrome.chromeFocused = true; // Capture then activated before the next read.
  chrome.afterTabUpdate = () => { assert.fail("Previous working tab must never be reactivated"); };

  assert.equal((await prepared.verifyFocus()).contained, true);
  assert.deepEqual(chrome.windowUpdates, [{ id: prepared.tab.windowId, state: "minimized" }]);
  assert.equal(chrome.windowUpdates.some((update) => update.focused === true), false);
  const intervention = prepared.lifecycleEvents.find((event) => event.detail.containmentApplied);
  assert.equal(intervention.detail.focusPolicyRevision, "quiet-containment-only-v2");
  assert.equal(intervention.detail.focusPolicyMode, "background_containment_only");
  assert.equal(intervention.detail.restorationSuppressed, true);
  assert.equal(intervention.detail.focusedWriteAttempted, false);
});

test("managed capture does not report restored focus when Chrome loses focus before verification", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x");
  chrome.focusedWindowId = prepared.tab.windowId;
  chrome.afterWindowUpdate = () => { chrome.chromeFocused = false; };

  assert.deepEqual(await prepared.verifyFocus(), backgroundOutcome({ changed: true, contained: true, containmentApplied: true }));
  assert.deepEqual(chrome.windowUpdates, [{ id: prepared.tab.windowId, state: "minimized" }]);
});

test("managed capture records containment and retains candidate capture after activation", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "session-1" });
  chrome.focusManagedWindowOnTabActivation = true;

  const prepared = await runtime.prepare("linkedin", { leaseId: "session-1" });

  assert.equal(prepared.tab.url, "https://www.linkedin.com/feed/");
  assert.equal(chrome.chromeFocused, false);
  assert.equal(chrome.activeByWindow.get(1), 11);
  assert.deepEqual(withoutLifecycleEvents(await runtime.release("session-1")), {
    released: true,
    mode: "owned_window_closed",
    closedTabs: 2,
    closedManagedTabs: 2,
    closedTransientTabs: 0,
    preservedUserTabs: 0,
  });
});

test("multi-window Quiet creates one non-focused managed window per source", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const x = await runtime.prepare("x", {
    leaseId: "session-1",
    windowIsolation: "per_source",
  });
  const linkedin = await runtime.prepare("linkedin", {
    leaseId: "session-1",
    windowIsolation: "per_source",
  });

  assert.notEqual(x.tab.windowId, linkedin.tab.windowId);
  assert.equal(chrome.createdWindowOptionsList.length, 2);
  assert.equal(chrome.createdWindowOptionsList.every((entry) => entry.focused === false), true);
  assert.equal(chrome.createdTabOptions.length, 0);
  assert.equal(chrome.focusedWindowId, 1);
  assert.deepEqual(withoutLifecycleEvents(await runtime.release("session-1")), {
    released: true,
    mode: "owned_windows_closed",
    closedTabs: 2,
    closedManagedTabs: 2,
    closedTransientTabs: 0,
    preservedUserTabs: 0,
  });
});

test("managed recapture activates its target inside the background window without foregrounding it", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x", {
    leaseId: "recapture-1",
  });
  chrome.focusManagedWindowOnTabActivation = true;

  const target = await prepared.openTargetTab("https://x.com/aku/status/123");

  assert.equal(target.url, "https://x.com/aku/status/123");
  assert.equal(target.active, true);
  assert.deepEqual(chrome.createdTabOptions.at(-1), {
    windowId: 2,
    url: "https://x.com/aku/status/123",
    active: false,
  });
  assert.equal(chrome.chromeFocused, false);
  assert.equal(chrome.activeByWindow.get(1), 11);
  assert.equal(chrome.activeByWindow.get(2), target.id);
});

test("explicit foreground grant permits one focus write then background containment resumes", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x", {
    leaseId: "recapture-foreground-1",
  });
  const target = await prepared.openTargetTab("https://x.com/aku/status/123");

  assert.equal((await chrome.windows.get(prepared.tab.windowId)).state, "minimized");
  await assert.rejects(prepared.showForeground(), /fresh explicit user action/);
  chrome.allowFocusedWrites = true;
  await prepared.showForeground({ userAuthorized: true });
  assert.equal((await chrome.windows.get(prepared.tab.windowId)).state, "normal");
  chrome.allowFocusedWrites = false;
  await assert.rejects(prepared.showForeground({ userAuthorized: true }), /fresh explicit user action/);

  assert.equal(chrome.focusedWindowId, 2);
  assert.equal(chrome.activeByWindow.get(2), target.id);
  assert.deepEqual(await prepared.verifyFocus(), backgroundOutcome({ changed: true, contained: true, containmentApplied: true }));
  assert.equal(chrome.chromeFocused, false);
  assert.equal(chrome.activeByWindow.get(1), 11);
  assert.deepEqual(chrome.windowUpdates.filter((update) => update.focused), [{ id: 2, state: "normal", focused: true }]);
  const foreground = prepared.lifecycleEvents.filter((event) => event.detail.focusedWriteAttempted);
  assert.equal(foreground.length, 1);
  assert.equal(foreground[0].detail.focusPolicyMode, "explicit_user_foreground");
});

test("managed recapture fails closed and removes its target when containment fails", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x", {
    leaseId: "recapture-1",
  });
  chrome.focusManagedWindowOnTabActivation = true;
  chrome.failMinimize = true;

  await assert.rejects(
    prepared.openTargetTab("https://x.com/aku/status/123"),
    (error) => error.code === "visible_recovery_required" &&
      error.details?.reason === "managed_target_activation_took_focus",
  );
  assert.deepEqual(chrome.removedTabIds, [22]);
});

test("managed capture refuses creation when missing-tab policy forbids it", async () => {
  const chrome = fakeChrome();
  await assert.rejects(
    createManagedCaptureWindowRuntime(chrome).prepare("linkedin", { openIfMissing: false }),
    (error) => error.code === "visible_recovery_required" &&
      error.stage === "capture_visibility",
  );
});

test("managed capture state accepts only known numeric bindings", () => {
  assert.deepEqual(normalizeManagedCaptureState({
    windowId: 8,
    tabs: { x: 9, linkedin: "10", other: 11 },
    transientTabs: { linkedin: 12, x: "13" },
    leaseId: "session-1",
  }), {
    windowId: 8,
    placeholderTabId: null,
    tabs: { x: 9 },
    transientTabs: { linkedin: 12 },
    sourceWindows: {},
    ownedByBridge: true,
    leaseId: "session-1",
  });
});

test("handoff closes only unchanged minimized managed feeds and keeps transient, host, reader, and source tabs", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const x = await runtime.prepare("x", { leaseId: "handoff" });
  const facebook = await runtime.prepare("facebook", {
    leaseId: "handoff", windowIsolation: "per_source",
  });
  const host = chrome.addTab(1, "http://127.0.0.1:11122/split-capture-host#" + "a".repeat(64), 90);
  const source = chrome.addTab(1, "https://www.linkedin.com/feed/", 91);
  const reader = chrome.addTab(1, "http://127.0.0.1:11122/split-reader", 92);
  await runtime.trackOpenedTab("linkedin", source.id, "handoff");
  await chrome.tabs.update(facebook.tab.id, { url: "https://www.facebook.com/permalink.php?id=123" });

  await assert.rejects(runtime.closeBackgroundTabsForHandoff(host.id), { code: "cleanup_pending" });
  assert.deepEqual(chrome.removedTabIds, []);
  assert.deepEqual(chrome.removedWindowIds, []);
  for (const id of [host.id, source.id, reader.id, facebook.tab.id]) {
    await assert.doesNotReject(chrome.tabs.get(id));
  }
  const saved = (await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY];
  assert.equal(saved.tabs.x, x.tab.id);
  assert.equal(saved.sourceWindows.facebook.tabId, facebook.tab.id);
  assert.equal(saved.transientTabs.linkedin, source.id);
  assert.ok(x && facebook);
});

test("handoff preserves a captured tab whose pending navigation leaves its feed", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const prepared = await runtime.prepare("x", { leaseId: "handoff" });
  chrome.setPendingUrl(prepared.tab.id, "https://x.com/i/web/status/123");

  await assert.rejects(runtime.closeBackgroundTabsForHandoff(900), { code: "cleanup_pending" });
  assert.deepEqual(chrome.removedTabIds, []);
  await assert.doesNotReject(chrome.tabs.get(prepared.tab.id));
});

test("handoff rechecks focus containment immediately before closing each managed tab", async () => {
  const chrome = fakeChrome();
  const prepared = await createManagedCaptureWindowRuntime(chrome).prepare("x", {
    leaseId: "handoff",
  });
  const get = chrome.windows.get;
  let reads = 0;
  chrome.windows.get = async (id, options) => {
    reads += 1;
    if (reads === 2) chrome.windowsById.get(id).state = "normal";
    return get(id, options);
  };

  const outcome = await createManagedCaptureWindowRuntime(chrome)
    .closeBackgroundTabsForHandoff(900);
  assert.equal(outcome.closedTabs, 0);
  assert.ok(outcome.skippedSurfaces >= 1);
  assert.deepEqual(chrome.removedTabIds, []);
  await assert.doesNotReject(chrome.tabs.get(prepared.tab.id));
});

test("handoff removes only the exact tracked placeholder from a contained surface", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const prepared = await runtime.prepare("x", { leaseId: "handoff" });
  await runtime.releaseSource("x", "handoff");
  const stored = (await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY];
  assert.equal(Number.isInteger(stored.placeholderTabId), true);

  const outcome = await runtime.closeBackgroundTabsForHandoff(900);
  assert.deepEqual(outcome, { closedTabs: 1, preservedTabs: 0, skippedSurfaces: 0 });
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.deepEqual(chrome.removedTabIds, [prepared.tab.id, stored.placeholderTabId]);
  assert.equal((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], undefined);
});

test("session release closes a canonical tab created by Adaptive capture", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  chrome.addTab(1, "https://x.com/home", 31);

  assert.deepEqual(await runtime.trackOpenedTab("x", 31, "session-1"), {
    tracked: true,
    source: "x",
  });
  assert.equal(await runtime.isTrackedTab("x", 31, "session-1"), true);
  assert.equal(await runtime.isTrackedTab("x", 31, "another-session"), false);
  assert.deepEqual(withoutLifecycleEvents(await runtime.release("session-1")), {
    released: true,
    mode: "owned_transient_tabs_closed",
    closedTabs: 1,
    preservedUserTabs: 0,
  });
  assert.deepEqual(chrome.removedTabIds, [31]);
  assert.equal(chrome.windowsById.has(1), true);
});

test("release closes a fully Bridge-owned managed window", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "session-1" });

  assert.deepEqual(withoutLifecycleEvents(await runtime.release("session-1")), {
    released: true,
    mode: "owned_window_closed",
    closedTabs: 1,
    closedManagedTabs: 1,
    closedTransientTabs: 0,
    preservedUserTabs: 0,
  });
  assert.deepEqual(chrome.removedWindowIds, [2]);
  assert.equal(chrome.windowsById.has(2), false);
});

test("release preserves user tabs added to a Bridge-owned window", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "session-1" });
  chrome.addTab(2, "https://example.com/user-work", 31);

  assert.deepEqual(withoutLifecycleEvents(await runtime.release("session-1")), {
    released: true,
    mode: "owned_tabs_closed_user_window_preserved",
    closedTabs: 1,
    closedManagedTabs: 1,
    closedTransientTabs: 0,
    preservedUserTabs: 1,
  });
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.deepEqual(chrome.removedTabIds, [21]);
  assert.equal(chrome.windowsById.get(2).tabs[0].id, 31);
});

test("source failure closes only its Bridge-owned managed tab", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "session-1" });
  const facebook = await runtime.prepare("facebook", { leaseId: "session-1" });

  assert.deepEqual(withoutLifecycleEvents(await runtime.releaseSource("facebook", "session-1")), {
    released: true,
    mode: "owned_source_surface_closed",
    closedTabs: 1,
    remainingManagedTabs: 1,
    preservedUserTabs: 0,
  });
  assert.deepEqual(chrome.removedTabIds, [facebook.tab.id]);
  assert.equal(chrome.windowsById.has(2), true);
  assert.equal(chrome.windowsById.get(2).tabs.length, 1);

  assert.deepEqual(withoutLifecycleEvents(await runtime.release("session-1")), {
    released: true,
    mode: "owned_window_closed",
    closedTabs: 1,
    closedManagedTabs: 1,
    closedTransientTabs: 0,
    preservedUserTabs: 0,
  });
});

test("source release and next-source prepare are serialized across a retained shared window", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const instagram = await runtime.prepare("instagram", { leaseId: "session-1" });
  let releaseTabRemoval;
  let signalTabRemovalStarted;
  const tabRemovalStarted = new Promise((resolve) => {
    signalTabRemovalStarted = resolve;
  });
  const tabRemovalGate = new Promise((resolve) => {
    releaseTabRemoval = resolve;
  });
  chrome.beforeTabRemove = async (ids) => {
    if (ids.includes(instagram.tab.id)) {
      signalTabRemovalStarted();
      await tabRemovalGate;
    }
  };

  const release = runtime.releaseSource("instagram", "session-1");
  await tabRemovalStarted;
  const prepare = runtime.prepare("linkedin", { leaseId: "session-1" });
  await Promise.resolve();

  assert.equal(chrome.createdWindowOptionsList.length, 1);
  releaseTabRemoval();
  assert.equal((await release).windowRetained, true);
  const linkedin = await prepare;
  assert.equal(chrome.createdWindowOptionsList.length, 1);
  assert.equal(linkedin.tab.windowId, instagram.tab.windowId);
  assert.equal(chrome.windowsById.has(linkedin.tab.windowId), true);
  assert.equal(linkedin.tab.url, "https://www.linkedin.com/feed/");
});

test("managed Facebook capture resets an internal redirect instead of leaking a new surface", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("facebook", { leaseId: "session-1" });
  await chrome.tabs.update(first.tab.id, {
    url: "https://www.facebook.com/home.php",
  });

  const reused = await runtime.prepare("facebook", { leaseId: "session-1" });

  assert.equal(reused.opened, false);
  assert.equal(reused.reset, true);
  assert.equal(reused.tab.id, first.tab.id);
  assert.equal(reused.tab.url, "https://www.facebook.com/");
  assert.equal(chrome.createdWindowOptionsList.length, 1);
});

test("F6: isolate a LinkedIn error page and dispatch X in the same lease after restart", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const options = { leaseId: "batch", windowIsolation: "per_source" };
  const { tab } = await runtime.prepare("linkedin", options);
  const url = "https://www.linkedin.com/404/";
  await chrome.tabs.update(tab.id, { url });
  const result = await runtime.releaseSource("linkedin", "batch");
  assert.equal(result.cleanup.isolated, 1);
  assert.equal(result.cleanup.closed, 0);
  assert.ok(isVerifiedSurfaceCleanupReceipt(result, "batch", "linkedin"));
  assert.equal(nextLeaseAction({ status: "running" }, false, !result.cleanup.complete), "continue");
  const restarted = createManagedCaptureWindowRuntime(chrome);
  const replay = await restarted.releaseSource("linkedin", "batch");
  assert.ok(isVerifiedSurfaceCleanupReceipt(replay, "batch", "linkedin"));
  const x = await restarted.prepare("x", options);
  assert.notEqual(x.tab.windowId, tab.windowId);
  assert.notEqual(x.tab.id, tab.id);
  assert.equal((await chrome.tabs.get(tab.id)).url, url);
  const terminal = await restarted.release("batch");
  assert.ok(isVerifiedSurfaceCleanupReceipt(terminal, "batch"));
  assert.equal(terminal.cleanup.isolated, 1);
  assert.equal((await chrome.tabs.get(tab.id)).url, url);
});

test("F6: pending navigation, owner changes and conflicting ledger stay blocked", async () => {
  for (const fault of ["navigation", "generation", "lease"]) {
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const options = { leaseId: "batch", windowIsolation: "per_source" };
    const { tab } = await runtime.prepare("linkedin", options);
    const url = "https://www.linkedin.com/404/";
    await chrome.tabs.update(tab.id, { url });
    if (fault === "navigation") chrome.setPendingUrl(tab.id, "https://www.linkedin.com/feed/");
    if (fault === "generation") await chrome.storage.session.clear();
    if (fault === "lease") {
      const key = CAPTURE_SURFACE_LEDGER_STORAGE_KEY;
      const ledger = (await chrome.storage.local.get(key))[key];
      ledger.surfaces[0].leaseId = "another";
      await chrome.storage.local.set({ [key]: ledger });
    }
    const result = await runtime.releaseSource("linkedin", "batch");
    assert.equal(result.cleanup.pending, 1, fault);
    assert.equal(result.cleanup.complete, false);
    await assert.rejects(runtime.prepare("x", options), { code: "cleanup_pending" });
    assert.equal((await chrome.tabs.get(tab.id)).url, url);
  }
});

test("terminal release isolates an off-feed tab and admits the next lease in a fresh window", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  await chrome.tabs.update(first.tab.id, { url: "https://x.com/aku/status/123" });
  await assert.rejects(runtime.prepare("x", { leaseId: "session-1" }), { code: "cleanup_pending" });
  const outcome = await runtime.release("session-1");
  assert.equal(outcome.cleanup.isolated, 1);
  assert.equal(outcome.cleanup.closed, 0);
  assert.equal(outcome.cleanup.transferred, 0);
  assert.ok(isVerifiedSurfaceCleanupReceipt(outcome, "session-1"));
  const restarted = createManagedCaptureWindowRuntime(chrome);
  await restarted.reconcile();
  const next = await restarted.prepare("x", { leaseId: "session-2" });
  assert.notEqual(next.tab.windowId, first.tab.windowId);
  assert.notEqual(next.tab.id, first.tab.id);
  assert.ok(isVerifiedSurfaceCleanupReceipt(await restarted.release("session-1"), "session-1"));
  await restarted.release("session-2");
  assert.equal((await chrome.tabs.get(first.tab.id)).url, "https://x.com/aku/status/123");
  assert.equal(chrome.windowsById.has(first.tab.windowId), true);
});

test("a native reader tab added beside a managed feed forces a separate update window", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  const reader = chrome.addTab(first.tab.windowId, "https://x.com/aku/status/456", 31);
  await chrome.tabs.update(reader.id, { active: true });
  chrome.focusedWindowId = first.tab.windowId;

  const second = await runtime.prepare("linkedin", { leaseId: "session-1" });

  assert.notEqual(second.tab.windowId, first.tab.windowId);
  assert.equal(chrome.createdWindowOptionsList.length, 2);
  assert.equal((await chrome.tabs.get(reader.id)).url, "https://x.com/aku/status/456");
  assert.equal(chrome.activeByWindow.get(first.tab.windowId), reader.id);
  assert.equal(chrome.focusedWindowId, first.tab.windowId);
  assert.equal(chrome.removedWindowIds.includes(first.tab.windowId), false);
});

test("source cleanup retains its shared window with an inert placeholder after an internal redirect", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const prepared = await runtime.prepare("facebook", { leaseId: "session-1" });
  await chrome.tabs.update(prepared.tab.id, {
    url: "https://www.facebook.com/home.php",
  });

  const outcome = await runtime.releaseSource("facebook", "session-1");
  assert.deepEqual(withoutLifecycleEvents(outcome), {
    released: true,
    mode: "owned_source_surface_closed",
    closedTabs: 1,
    remainingManagedTabs: 0,
    preservedUserTabs: 0,
    windowRetained: true,
  });
  const window = await chrome.windows.get(prepared.tab.windowId, { populate: true });
  assert.deepEqual(window.tabs.map((tab) => tab.url), ["chrome-extension://test-bridge/capture-placeholder.html"]);
  assert.deepEqual(chrome.removedTabIds, [prepared.tab.id]);
  assert.deepEqual(chrome.removedWindowIds, []);
});

test("shared window survives sequential source release, then full release closes its placeholder", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  const release = await runtime.releaseSource("x", "session-1");
  const placeholderId = (await chrome.windows.get(first.tab.windowId, { populate: true })).tabs[0].id;
  const stored = await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY);
  const ledger = await chrome.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);

  assert.equal(release.windowRetained, true);
  assert.equal(stored[CAPTURE_WINDOW_STORAGE_KEY].placeholderTabId, placeholderId);
  assert.deepEqual(ledger[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].surfaces[0].bindings, {});
  assert.equal(ledger[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].surfaces[0].placeholderTabId, placeholderId);

  const next = await runtime.prepare("linkedin", { leaseId: "session-1" });
  assert.equal(next.tab.windowId, first.tab.windowId);
  assert.equal(next.lifecycleEvents.find((event) => event.event === "created").detail.windowReused, true);
  assert.equal(chrome.createdWindowOptionsList.length, 1);
  assert.equal(chrome.windowsById.get(first.tab.windowId).tabs.some((tab) => tab.id === placeholderId), false);

  await runtime.releaseSource("linkedin", "session-1");
  const fullRelease = await runtime.release("session-1");
  assert.equal(fullRelease.released, true);
  assert.deepEqual(chrome.removedWindowIds, [first.tab.windowId]);
  assert.equal(chrome.windowsById.has(first.tab.windowId), false);
  assert.equal(fullRelease.events.some((event) =>
    event.event === "released" && event.outcome === "managed_placeholder_closed" &&
    event.detail.placeholderTabClosed === true
  ), true);
  const ledgerAfterRelease = await chrome.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);
  assert.equal(ledgerAfterRelease[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].receipts.at(-1).outcome,
    "managed_placeholder_closed");
});

test("repeated Instagram to LinkedIn For You batches leave no capture windows", async (t) => {
  for (const recreateWorker of [false, true]) {
    await t.test(recreateWorker ? "worker recreated before cleanup" : "same worker", async () => {
      const chrome = fakeChrome();
      // Chrome storage crosses a serialization boundary, including worker restarts.
      const storageGet = chrome.storage.local.get;
      const storageSet = chrome.storage.local.set;
      chrome.storage.local.get = async (key) => structuredClone(await storageGet(key));
      chrome.storage.local.set = async (value) => storageSet(structuredClone(value));
      let runtime = createManagedCaptureWindowRuntime(chrome);
      for (let batch = 1; batch <= 3; batch += 1) {
        const leaseId = `session-${batch}`;
        const instagram = await runtime.prepare("instagram", { leaseId });
        assert.equal((await runtime.releaseSource("instagram", leaseId)).closedTabs, 1);
        const linkedin = await runtime.prepare("linkedin", { leaseId });
        assert.equal(linkedin.tab.windowId, instagram.tab.windowId);
        await chrome.tabs.update(linkedin.tab.id, {
          url: "https://www.linkedin.com/feed/foryou/",
        });
        if (recreateWorker) runtime = createManagedCaptureWindowRuntime(chrome);
        const release = await runtime.releaseSource("linkedin", leaseId);
        assert.equal(release.closedTabs, 1);
        assert.equal(release.preservedUserTabs, 0);
        assert.equal(release.windowRetained, true);
        assert.equal((await runtime.release(leaseId)).released, true);
        await runtime.reconcile();
        assert.deepEqual([...chrome.windowsById.keys()], [1]);
        assert.equal((await chrome.tabs.get(11)).url, "http://127.0.0.1:11122/");
        const stored = await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY);
        const ledger = await chrome.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);
        assert.equal(stored[CAPTURE_WINDOW_STORAGE_KEY], undefined);
        assert.deepEqual(ledger[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].surfaces, []);
      }
    });
  }
});

test("LinkedIn For You cleanup preserves user tabs in the same window", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const prepared = await runtime.prepare("linkedin", { leaseId: "session-1" });
  await chrome.tabs.update(prepared.tab.id, { url: "https://www.linkedin.com/feed/foryou/" });
  const reader = chrome.addTab(prepared.tab.windowId,
    "https://www.linkedin.com/feed/update/urn:li:activity:123", 99);
  const release = await runtime.releaseSource("linkedin", "session-1");
  assert.equal(release.closedTabs, 1);
  assert.equal(release.preservedUserTabs, 1);
  await runtime.release("session-1");
  await runtime.reconcile();
  assert.equal((await chrome.tabs.get(reader.id)).url, reader.url);
  assert.equal(chrome.windowsById.has(reader.windowId), true);
  assert.deepEqual(chrome.removedTabIds, [prepared.tab.id]);
});

test("LinkedIn native-post adoption remains preserved after a For You feed", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const prepared = await runtime.prepare("linkedin", { leaseId: "session-1" });
  await chrome.tabs.update(prepared.tab.id, { url: "https://www.linkedin.com/feed/foryou/" });
  const nativeURL = "https://www.linkedin.com/feed/update/urn:li:activity:123";
  await chrome.tabs.update(prepared.tab.id, { url: nativeURL });
  const release = await runtime.releaseSource("linkedin", "session-1");
  assert.equal(release.cleanup.closed, 0);
  assert.equal(release.cleanup.pending, 1);
  const terminal = await runtime.release("session-1");
  assert.equal(terminal.cleanup.isolated, 1);
  await runtime.reconcile();
  assert.equal((await chrome.tabs.get(prepared.tab.id)).url, nativeURL);
  assert.deepEqual(chrome.removedWindowIds, []);
});

test("a delayed Chrome close is verified without repeating the close or waiting for an alarm", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const { tab } = await runtime.prepare("linkedin", { leaseId: "closing", windowIsolation: "per_source" });
  const query = chrome.tabs.query;
  let stale = 0;
  chrome.tabs.query = async options => {
    const tabs = await query(options);
    if (!tabs.some(t => t.id === tab.id) && stale++ === 0) return [...tabs, tab];
    return tabs;
  };
  const result = await runtime.releaseSource("linkedin", "closing");
  assert.ok(isVerifiedSurfaceCleanupReceipt(result, "closing", "linkedin"));
  assert.equal(result.events.at(-1).detail.closeVerification.outcome, "verified");
  assert.equal(result.events.at(-1).detail.closeVerification.attempts, 1);
  assert.equal(chrome.removedWindowIds.length + chrome.removedTabIds.length, 1);
});

test("close verification is bounded, read-only and stops when ownership changes", async () => {
  for (const scenario of ["still_present", "navigation", "owner_changed", "inventory_failed"]) {
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const { tab } = await runtime.prepare("x", { leaseId: "slow" });
    const waits = [];
    const journal = createSurfaceCleanupJournal(chrome, { delay: async ms => {
      waits.push(ms);
      if (scenario === "navigation") chrome.setPendingUrl(tab.id, "https://x.com/other");
      if (scenario === "owner_changed") await chrome.storage.session.clear();
      if (scenario === "inventory_failed") chrome.tabs.query = async () => { throw new Error("private detail"); };
    } });
    let closes = 0;
    const result = await journal.release("slow", "x", async () => {
      closes++;
      return { released: true, closedTabs: 1 };
    });
    assert.equal(closes, 1);
    assert.deepEqual(waits, scenario === "still_present" ? [100, 250, 650] : [100]);
    assert.equal(result.cleanup.pending, 1);
    assert.equal(isVerifiedSurfaceCleanupReceipt(result, "slow", "x"), false);
    assert.deepEqual(result.events.at(-1).detail.closeVerification, { attempts: waits.length, outcome: scenario });
    assert.deepEqual(chrome.removedTabIds, []);
    assert.deepEqual(chrome.removedWindowIds, []);
  }
});

test("worker recreation reuses the persisted placeholder and ledger surface", async () => {
  const chrome = fakeChrome();
  const firstRuntime = createManagedCaptureWindowRuntime(chrome);
  const first = await firstRuntime.prepare("x", { leaseId: "session-1" });
  await firstRuntime.releaseSource("x", "session-1");
  const restartedRuntime = createManagedCaptureWindowRuntime(chrome);
  const next = await restartedRuntime.prepare("linkedin", { leaseId: "session-1" });

  assert.equal(next.tab.windowId, first.tab.windowId);
  assert.equal(next.lifecycleEvents.find((event) => event.event === "created").detail.windowReused, true);
  assert.equal(chrome.createdWindowOptionsList.length, 1);
  assert.equal(chrome.removedWindowIds.includes(first.tab.windowId), false);
});

test("failed next-source containment closes the unusable reused window and placeholder", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  await runtime.releaseSource("x", "session-1");
  const placeholderId = (await chrome.windows.get(first.tab.windowId, { populate: true })).tabs[0].id;
  chrome.chromeFocused = false;
  chrome.focusManagedWindowOnTabActivation = true;
  chrome.failMinimize = true;

  await assert.rejects(runtime.prepare("linkedin", { leaseId: "session-1" }));

  assert.deepEqual(chrome.removedWindowIds, [first.tab.windowId]);
  await assert.rejects(chrome.tabs.get(placeholderId));
  assert.equal((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], undefined);
});

test("orphan placeholder is reconciled after capture state is lost", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  await runtime.releaseSource("x", "session-1");
  await chrome.storage.local.remove(CAPTURE_WINDOW_STORAGE_KEY);

  const result = await createManagedCaptureWindowRuntime(chrome).reconcile();
  const ledger = await chrome.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);

  assert.deepEqual(chrome.removedWindowIds, [first.tab.windowId]);
  assert.equal(result.events.some((event) =>
    event.event === "reconciled" && event.source === null &&
    event.outcome === "orphan_placeholder_reconciled" &&
    event.detail.placeholderTabClosed === true
  ), true);
  assert.equal(ledger[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].surfaces.length, 0);
  assert.equal(ledger[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].receipts.at(-1).outcome,
    "orphan_placeholder_reconciled");
});

test("full release preserves a placeholder tab with pending user navigation", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  await runtime.releaseSource("x", "session-1");
  const removedTabsBeforeFullRelease = [...chrome.removedTabIds];
  const placeholder = (await chrome.windows.get(first.tab.windowId, { populate: true })).tabs[0];
  chrome.setPendingUrl(placeholder.id, "https://example.com/adopted");

  const release = await runtime.release("session-1");

  assert.equal(chrome.windowsById.has(first.tab.windowId), true);
  assert.equal((await chrome.tabs.get(placeholder.id)).url, "chrome-extension://test-bridge/capture-placeholder.html");
  assert.equal((await chrome.tabs.get(placeholder.id)).pendingUrl, "https://example.com/adopted");
  assert.deepEqual(chrome.removedTabIds, removedTabsBeforeFullRelease);
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.equal(release.cleanup.pending, 1);
});

test("new lease cleanup removes the prior placeholder window before creating its surface", async () => {
  const chrome = fakeChrome();
  const firstRuntime = createManagedCaptureWindowRuntime(chrome);
  const first = await firstRuntime.prepare("x", { leaseId: "session-1" });
  await firstRuntime.releaseSource("x", "session-1");
  const priorPlaceholderId = (await chrome.windows.get(first.tab.windowId, { populate: true })).tabs[0].id;

  const next = await createManagedCaptureWindowRuntime(chrome).prepare("linkedin", {
    leaseId: "session-2",
  });

  assert.deepEqual(chrome.removedWindowIds, [first.tab.windowId]);
  await assert.rejects(chrome.tabs.get(priorPlaceholderId));
  assert.equal(next.tab.url, "https://www.linkedin.com/feed/");
  assert.equal(chrome.createdWindowOptionsList.length, 2);
});

test("adopted tabs and manually closed placeholder windows are preserved or recreated safely", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  await runtime.releaseSource("x", "session-1");
  const adopted = chrome.addTab(first.tab.windowId, "https://example.com/work", 99);

  const next = await runtime.prepare("linkedin", { leaseId: "session-1" });
  assert.notEqual(next.tab.windowId, first.tab.windowId);
  assert.equal((await chrome.tabs.get(adopted.id)).url, "https://example.com/work");
  await runtime.reconcile();
  assert.equal(chrome.windowsById.has(first.tab.windowId), true);
  assert.deepEqual(chrome.windowsById.get(first.tab.windowId).tabs.map((tab) => tab.id), [adopted.id]);

  const navigatedChrome = fakeChrome();
  const navigatedRuntime = createManagedCaptureWindowRuntime(navigatedChrome);
  const navigatedSource = await navigatedRuntime.prepare("x", { leaseId: "session-1" });
  await navigatedRuntime.releaseSource("x", "session-1");
  const navigatedPlaceholder = (await navigatedChrome.windows.get(
    navigatedSource.tab.windowId,
    { populate: true },
  )).tabs[0];
  await navigatedChrome.tabs.update(navigatedPlaceholder.id, {
    url: "https://example.com/adopted-placeholder",
  });
  await assert.rejects(navigatedRuntime.prepare("linkedin", { leaseId: "session-1" }), { code: "cleanup_pending" });
  assert.equal((await navigatedChrome.tabs.get(navigatedPlaceholder.id)).url,
    "https://example.com/adopted-placeholder");
  assert.equal(navigatedChrome.windowsById.has(navigatedSource.tab.windowId), true);

  const closedRuntime = createManagedCaptureWindowRuntime(chrome);
  const closedSource = await closedRuntime.prepare("facebook", { leaseId: "session-2" });
  await closedRuntime.releaseSource("facebook", "session-2");
  const closedPlaceholderId = (await chrome.windows.get(closedSource.tab.windowId, { populate: true })).tabs[0].id;
  await chrome.windows.remove(closedSource.tab.windowId);
  const afterManualClose = await createManagedCaptureWindowRuntime(chrome).prepare("instagram", {
    leaseId: "session-2",
  });
  await assert.rejects(chrome.tabs.get(closedPlaceholderId));
  assert.equal(chrome.windowsById.has(afterManualClose.tab.windowId), true);
});

test("per-source isolation still closes each source window without a placeholder", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1", windowIsolation: "per_source" });
  const released = await runtime.releaseSource("x", "session-1");
  const second = await runtime.prepare("linkedin", { leaseId: "session-1", windowIsolation: "per_source" });

  assert.equal(released.windowRetained, undefined);
  assert.deepEqual(chrome.removedWindowIds, [first.tab.windowId]);
  assert.equal(chrome.createdTabOptions.some((options) => options.url === "chrome-extension://test-bridge/capture-placeholder.html"), false);
  assert.equal(second.lifecycleEvents.find((event) => event.event === "created").detail.windowReused, false);
  assert.equal(chrome.createdWindowOptionsList.length, 2);
});

test("source cleanup cannot close a newer leased managed tab", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("facebook", { leaseId: "session-2" });

  assert.deepEqual(withoutLifecycleEvents(await runtime.releaseSource("facebook", "session-1")), {
    released: false,
    reason: "surface_already_closed",
  });
  assert.equal(chrome.windowsById.has(2), true);
  assert.deepEqual(chrome.removedTabIds, []);
});

test("release does not close a newer leased surface", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "session-2" });

  assert.deepEqual(withoutLifecycleEvents(await runtime.release("session-1")), {
    released: false,
    reason: "surface_already_closed",
  });
  assert.equal(chrome.windowsById.has(2), true);
  assert.deepEqual(chrome.removedWindowIds, []);
});

test("ledger reconciliation closes an orphaned managed surface after runtime state is lost", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "session-1" });
  await chrome.storage.local.remove(CAPTURE_WINDOW_STORAGE_KEY);

  const outcome = await createManagedCaptureWindowRuntime(chrome).reconcile();
  const stored = await chrome.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);

  assert.equal(outcome.events.some((event) =>
    event.event === "reconciled" &&
    event.source === "x" &&
    event.outcome === "orphan_window_reconciled"
  ), true);
  assert.deepEqual(chrome.removedWindowIds, [2]);
  assert.deepEqual(stored[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].surfaces, []);
  assert.equal(
    stored[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].receipts.at(-1).outcome,
    "orphan_window_reconciled",
  );
});

test("legacy ownership without a browser generation remains pending", async () => {
  const chrome = fakeChrome();
  chrome.addTab(1, "https://x.com/home", 31);
  await chrome.storage.local.set({
    [CAPTURE_WINDOW_STORAGE_KEY]: { transientTabs: { x: 31 }, leaseId: "legacy", ownedByBridge: true },
  });
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await assert.rejects(runtime.reconcile(), { code: "cleanup_pending" });
  const outcome = await runtime.release("legacy");
  assert.equal(outcome.cleanup.pending, 1);
  assert.deepEqual(chrome.removedTabIds, []);
});

test("a new lease reconciles the prior lease before taking ownership", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "session-1" });
  const second = await runtime.prepare("linkedin", { leaseId: "session-2" });

  assert.deepEqual(chrome.removedWindowIds, [first.tab.windowId]);
  assert.equal(chrome.createdWindowOptionsList.length, 2);
  assert.equal(chrome.windowsById.has(second.tab.windowId), true);
  assert.equal(second.lifecycleEvents.some((event) =>
    event.event === "reconciled" && event.source === "x"
  ), true);
});

test("per-source cleanup closes an Adaptive tab and records its ledger receipt", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  chrome.addTab(1, "https://x.com/home", 31);
  await runtime.trackOpenedTab("x", 31, "session-1");

  const outcome = await runtime.releaseSource("x", "session-1");
  const stored = await chrome.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);

  assert.equal(outcome.mode, "owned_transient_tab_closed");
  assert.deepEqual(chrome.removedTabIds, [31]);
  assert.deepEqual(stored[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].surfaces, []);
  assert.equal(
    stored[CAPTURE_SURFACE_LEDGER_STORAGE_KEY].receipts.at(-1).outcome,
    "owned_transient_tab_closed",
  );
});

function withoutLifecycleEvents(value) {
  const result = { ...value };
  delete result.events;
  delete result.cleanup;
  return result;
}

test("permission-limited tab reads support extension placeholder reuse and full cleanup", async () => {
  const chrome = fakeChrome();
  const readTab = (tab) => {
    const copy = { ...tab };
    const readable = /^(chrome-extension:\/\/test-bridge\/|https:\/\/(x\.com|www\.linkedin\.com)\/|http:\/\/127\.0\.0\.1:11122\/)/.test(copy.url ?? "");
    if (!readable) { delete copy.url; delete copy.pendingUrl; }
    return copy;
  };
  const getWindow = chrome.windows.get;
  chrome.windows.get = async (...args) => {
    const window = await getWindow(...args);
    return { ...window, ...(window.tabs ? { tabs: window.tabs.map(readTab) } : {}) };
  };
  const getTab = chrome.tabs.get;
  chrome.tabs.get = async (...args) => readTab(await getTab(...args));
  const blank = chrome.addTab(1, "about:blank", 90);
  assert.equal((await chrome.tabs.get(blank.id)).url, undefined);
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const first = await runtime.prepare("x", { leaseId: "permission-test" });
  await runtime.releaseSource("x", "permission-test");
  const placeholder = (await chrome.windows.get(first.tab.windowId, { populate: true })).tabs[0];
  assert.equal(placeholder.url, chrome.runtime.getURL("capture-placeholder.html"));
  const next = await createManagedCaptureWindowRuntime(chrome).prepare("linkedin", { leaseId: "permission-test" });
  assert.equal(next.tab.windowId, first.tab.windowId);
  assert.equal(chrome.createdWindowOptionsList.length, 1);
  await runtime.releaseSource("linkedin", "permission-test");
  const release = await runtime.release("permission-test");
  assert.equal(release.events.some((event) => event.outcome === "managed_placeholder_closed"), true);
  assert.equal(chrome.windowsById.has(first.tab.windowId), false);
  assert.equal((await chrome.tabs.get(blank.id)).id, blank.id);
});

test("unreadable adopted placeholder is preserved during terminal cleanup", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const source = await runtime.prepare("x", { leaseId: "adoption" });
  await runtime.releaseSource("x", "adoption");
  const window = chrome.windowsById.get(source.tab.windowId);
  // Chrome omits URL when a tab leaves the extension's permitted origins.
  delete window.tabs[0].url;
  const outcome = await runtime.release("adoption");
  assert.equal(outcome.cleanup.pending, 1);
  assert.equal(chrome.windowsById.has(window.id), true);
});

test("unknown navigation remains pending across restart and lost legacy state", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("linkedin", { leaseId: "durable" })).tab;
  await chrome.tabs.update(tab.id, { url: "https://www.linkedin.com/feed/update/native" });
  const first = await runtime.releaseSource("linkedin", "durable");
  assert.equal(first.cleanup.pending, 1);
  assert.equal(first.cleanup.complete, false);
  await chrome.storage.local.remove(CAPTURE_WINDOW_STORAGE_KEY);
  await chrome.storage.local.remove(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);
  const restarted = createManagedCaptureWindowRuntime(chrome);
  const terminal = await restarted.release("durable");
  assert.equal(terminal.reason, "cleanup_pending");
  assert.equal(terminal.cleanup.pending, 1);
  assert.equal(terminal.cleanup.transferred, 0);
  await assert.rejects(restarted.reconcile(), { code: "cleanup_pending" });
  assert.equal((await chrome.tabs.get(tab.id)).id, tab.id);
  await chrome.tabs.remove(tab.id);
  const confirmed = await restarted.release("durable");
  assert.equal(confirmed.cleanup.closed, 1);
  assert.equal(confirmed.cleanup.complete, true);
});

test("cleanup requires successful inventory and verified absence after close", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("x", { leaseId: "proof" })).tab;
  const query = chrome.tabs.query;
  chrome.tabs.query = async () => { throw new Error("read unavailable"); };
  assert.equal((await runtime.release("proof")).cleanup.pending, 1);
  assert.equal(chrome.windowsById.has(tab.windowId), true);
  chrome.tabs.query = query;
  const remove = chrome.windows.remove;
  chrome.windows.remove = async () => {};
  assert.equal((await runtime.release("proof")).cleanup.pending, 1);
  chrome.windows.remove = remove;
  const recovered = await createManagedCaptureWindowRuntime(chrome).release("proof");
  assert.equal(recovered.cleanup.closed, 1);
  assert.equal(recovered.cleanup.complete, true);
});

test("failed removal retains a retryable cleanup record and strict accounting", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("instagram", { leaseId: "retry" });
  const remove = chrome.tabs.remove;
  chrome.tabs.remove = async () => { throw new Error("close failed"); };
  const failed = await runtime.releaseSource("instagram", "retry");
  assert.equal(failed.cleanup.complete, false);
  chrome.tabs.remove = remove;
  const recovered = await createManagedCaptureWindowRuntime(chrome).release("retry");
  assert.equal(recovered.cleanup.pending, 0);
  assert.equal(recovered.cleanup.expected, recovered.cleanup.closed + recovered.cleanup.transferred + recovered.cleanup.retained);
  const empty = await runtime.release("never-owned");
  assert.equal(empty.cleanup.expected, 0);
  assert.equal(empty.cleanup.complete, true);
});

test("reload inspection preserves live owned surfaces and only retires proven absence", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("instagram", { leaseId: "reload-pending" })).tab;
  await assert.rejects(runtime.assertReloadReady(), { code: "cleanup_pending" });
  await chrome.storage.session.clear();
  await assert.rejects(runtime.assertReloadReady(), { code: "cleanup_pending" });
  assert.deepEqual(chrome.removedTabIds, []);
  const query = chrome.tabs.query;
  chrome.tabs.query = async () => { throw Error("inventory unavailable"); };
  await assert.rejects(runtime.assertReloadReady(), /inventory unavailable/);
  chrome.tabs.query = query;
  await chrome.tabs.remove(tab.id);
  await runtime.assertReloadReady();
  assert.deepEqual(chrome.removedTabIds, [tab.id]);
});

test("browser restart cannot close a reused feed identity or infer its absence", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("x", { leaseId: "old-browser" })).tab;
  await chrome.storage.session.clear();
  const restarted = createManagedCaptureWindowRuntime(chrome);
  const result = await restarted.release("old-browser");
  assert.equal(result.cleanup.pending, 1);
  assert.equal(result.cleanup.closed, 0);
  assert.equal(chrome.windowsById.has(tab.windowId), true);
  await assert.rejects(restarted.closeBackgroundTabsForHandoff(900), { code: "cleanup_pending" });
  await chrome.tabs.remove(tab.id);
  const absent = await restarted.release("old-browser");
  assert.equal(absent.cleanup.pending, 0);
  assert.equal(absent.cleanup.closed, 1);
  assert.equal(isVerifiedSurfaceCleanupReceipt(absent, "old-browser"), true);
});

test("unavailable browser-session storage fails closed", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("instagram", { leaseId: "session-storage" })).tab;
  delete chrome.storage.session;
  const result = await createManagedCaptureWindowRuntime(chrome).release("session-storage");
  assert.equal(result.cleanup.pending, 1);
  assert.equal(chrome.windowsById.has(tab.windowId), true);
});

test("journal capacity blocks new capture without evicting history", async () => {
  const chrome = fakeChrome();
  const key = "akuBridgeSurfaceCleanupJournalV1";
  const rows = Array.from({ length: 4095 }, (_, tabId) => ({ tabId, windowId: 1, source: "x", role: "batch_capture",
    ownerGeneration: "00000000-0000-4000-8000-000000000000", leaseId: "history", status: "closed" }));
  await chrome.storage.local.set({ [key]: rows });
  await assert.rejects(createManagedCaptureWindowRuntime(chrome).prepare("x", { leaseId: "new" }), { code: "cleanup_pending" });
  assert.equal((await chrome.storage.local.get(key))[key].length, 4095);
  assert.equal(chrome.createdWindowOptionsList.length, 0);
});

function closedJournalRows(count) {
  return Array.from({ length: count }, (_, index) => ({ tabId: 10_000 + index, windowId: 10_000,
    source: index % 2 ? "x" : "linkedin", role: "batch_capture", status: "closed",
    ownerGeneration: "00000000-0000-4000-8000-000000000000", leaseId: `history-${Math.floor(index / 10)}` }));
}

test("journal recovery preserves active, pending, retained and still-referenced leases", async () => {
  const chrome = fakeChrome();
  const rows = closedJournalRows(4095);
  rows[4094].status = "active";
  rows[4093].status = "pending";
  Object.assign(rows[4092], { status: "retained", role: "lease_placeholder", source: null, retainedFor: "x" });
  chrome.addTab(1, "https://example.com/adopted", rows[4089].tabId);
  await chrome.storage.local.set({ [CLEANUP_JOURNAL_KEY]: rows,
    [CAPTURE_WINDOW_STORAGE_KEY]: { leaseId: rows[4079].leaseId, tabs: { x: rows[4079].tabId }, windowId: 10_000 } });
  const runtime = createManagedCaptureWindowRuntime(chrome);
  assert.equal((await runtime.journalStatus()).capacityBlocked, true);
  const preview = await runtime.journalPreview();
  assert.equal(preview.eligibleRecords, 4070);
  assert.equal(preview.protectedRecords, 25);
  assert.deepEqual((await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY], rows);

  const [applied, replayed] = await Promise.all([runtime.archiveJournal(preview.previewToken), runtime.archiveJournal(preview.previewToken)]);
  assert.equal(applied.outcome, "archived");
  assert.equal(applied.recordsUsed, 25);
  assert.equal(applied.archivedRecords, 4070);
  assert.equal(applied.backupRecords, rows.length);
  assert.deepEqual(applied.preserved, { active: 1, pending: 1, retained: 1 });
  assert.equal(replayed.outcome, "review_required");
  const stored = (await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY];
  assert.deepEqual(stored.rows, rows.slice(4070));
  assert.deepEqual(Object.values(stored.archive).flat(), rows.slice(0, 4070));
  assert.deepEqual((await chrome.storage.local.get(CLEANUP_JOURNAL_BACKUP_KEY))[CLEANUP_JOURNAL_BACKUP_KEY], rows);
  assert.deepEqual(chrome.removedTabIds, []);
  assert.deepEqual(chrome.removedWindowIds, []);
});

test("journal archive verifies backup before writing and replaces the previous snapshot", async () => {
  const chrome = fakeChrome();
  const rows = closedJournalRows(4095);
  await chrome.storage.local.set({ [CLEANUP_JOURNAL_KEY]: rows });
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const preview = await runtime.journalPreview();
  const { get, set } = chrome.storage.local;
  const writes = [];
  chrome.storage.local.set = async (values) => { writes.push(...Object.keys(values)); await set(values); };
  chrome.storage.local.get = async (key) => key === CLEANUP_JOURNAL_BACKUP_KEY ? { [key]: [] } : get(key);
  await assert.rejects(runtime.archiveJournal(preview.previewToken), /backup could not be verified/);
  assert.deepEqual(writes, [CLEANUP_JOURNAL_BACKUP_KEY]);
  assert.deepEqual((await get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY], rows);
  chrome.storage.local.get = get;
  await runtime.archiveJournal(preview.previewToken);

  const previous = (await get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY];
  const next = { ...previous, rows: rows.map(row => ({ ...row, leaseId: `next-${row.leaseId}` })) };
  await set({ [CLEANUP_JOURNAL_KEY]: next });
  await runtime.archiveJournal((await runtime.journalPreview()).previewToken);
  assert.deepEqual(writes, [CLEANUP_JOURNAL_BACKUP_KEY, CLEANUP_JOURNAL_BACKUP_KEY, CLEANUP_JOURNAL_KEY,
    CLEANUP_JOURNAL_BACKUP_KEY, CLEANUP_JOURNAL_KEY]);
  assert.deepEqual((await get(CLEANUP_JOURNAL_BACKUP_KEY))[CLEANUP_JOURNAL_BACKUP_KEY], next);
});

test("journal recovery rejects stale previews, survives storage errors and permits a new capture after verified archival", async () => {
  const chrome = fakeChrome();
  const rows = closedJournalRows(4095);
  await chrome.storage.local.set({ [CLEANUP_JOURNAL_KEY]: rows });
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await assert.rejects(runtime.prepare("x", { leaseId: "new" }), { code: "cleanup_pending" });
  const initial = await runtime.journalPreview();
  chrome.addTab(1, "https://example.com/adopted", rows[0].tabId);
  const refreshed = await runtime.archiveJournal(initial.previewToken);
  assert.equal(refreshed.outcome, "review_required");
  assert.equal(refreshed.eligibleRecords, 4085);
  assert.deepEqual((await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY], rows);

  const store = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error("fixture: storage unavailable"); };
  await assert.rejects(runtime.archiveJournal(refreshed.previewToken), /storage unavailable/);
  assert.deepEqual((await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY], rows);
  chrome.storage.local.set = async (values) => {
    const serialized = JSON.stringify(values, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).reverse()) : item);
    await store(JSON.parse(serialized));
  };
  assert.equal((await runtime.archiveJournal(refreshed.previewToken)).capacityBlocked, false);

  const restarted = createManagedCaptureWindowRuntime(chrome);
  const outcome = await restarted.releaseSource("x", "history-1");
  assert.equal(outcome.cleanup.expected, 5);
  assert.equal(outcome.cleanup.closed, 5);
  assert.ok(isVerifiedSurfaceCleanupReceipt(outcome, "history-1", "x"));
  assert.equal((await restarted.release("history-1")).cleanup.closed, 10);
  assert.equal((await restarted.prepare("x", { leaseId: "new" })).opened, true);
});

test("corrupt persisted cleanup journal never becomes verified empty", async (t) => {
  const valid = { tabId: 21, windowId: 2, source: "x", role: "batch_capture", status: "active", leaseId: "corrupt",
    ownerGeneration: "00000000-0000-4000-8000-000000000000" };
  const cases = {
    null: null, object: {}, string: "discard-me", missingId: [{ ...valid, tabId: undefined }],
    invalidId: [{ ...valid, tabId: -1 }], invalidWindow: [{ ...valid, windowId: "2" }],
    invalidStatus: [{ ...valid, status: "done" }], invalidRole: [{ ...valid, role: "user_owned" }],
    invalidLease: [{ ...valid, leaseId: "x".repeat(201) }],
    invalidGeneration: [{ ...valid, ownerGeneration: "same-owner" }],
    sparse: new Array(1), oversized: Array.from({ length: 4097 }, () => ({ ...valid })),
  };
  for (const [name, value] of Object.entries(cases)) await t.test(name, async () => {
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const tab = (await runtime.prepare("x", { leaseId: "corrupt" })).tab;
    await chrome.storage.local.set({ akuBridgeSurfaceCleanupJournalV1: value });
    await assert.rejects(runtime.release("corrupt"), { code: "cleanup_pending" });
    await assert.rejects(runtime.reconcile(), { code: "cleanup_pending" });
    assert.equal(chrome.windowsById.has(tab.windowId), true);
    assert.deepEqual(chrome.removedTabIds, []);
    assert.deepEqual(chrome.removedWindowIds, []);
  });
});

test("malformed browser generation cannot grant ownership or be silently replaced", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("x", { leaseId: "generation-corrupt" })).tab;
  await chrome.storage.session.set({ akuBridgeSurfaceOwnerGenerationV1: "trusted" });
  await assert.rejects(runtime.release("generation-corrupt"), { code: "cleanup_pending" });
  assert.equal(chrome.windowsById.has(tab.windowId), true);
  assert.equal((await chrome.storage.session.get("akuBridgeSurfaceOwnerGenerationV1")).akuBridgeSurfaceOwnerGenerationV1, "trusted");
});

async function installIndependentCurrentLease(chrome, leaseId = "lease-B", tabId = 81) {
  chrome.addTab(1, "https://www.linkedin.com/feed/foryou/", tabId);
  await chrome.storage.local.set({ [CAPTURE_WINDOW_STORAGE_KEY]: {
    ownedByBridge: true, leaseId, transientTabs: { linkedin: tabId },
  } });
  await createSurfaceCleanupJournal(chrome).capture();
  return structuredClone((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY]);
}

test("retired and empty leases acknowledge cleanup without changing the current lease", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "lease-A" });
  assert.equal(isVerifiedSurfaceCleanupReceipt(await runtime.release("lease-A"), "lease-A"), true);
  const current = await installIndependentCurrentLease(chrome);
  const removed = [...chrome.removedTabIds];
  const removedWindows = [...chrome.removedWindowIds];
  for (const leaseId of ["lease-A", "never-owned"]) {
    for (const source of [null, "x"]) {
      const result = source === null ? await runtime.release(leaseId) : await runtime.releaseSource(source, leaseId);
      assert.equal(isVerifiedSurfaceCleanupReceipt(result, leaseId, source), true);
      assert.equal(result.events.at(-1).outcome, "cleanup_verified");
    }
  }
  assert.deepEqual((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], current);
  assert.deepEqual(chrome.removedTabIds, removed);
  assert.deepEqual(chrome.removedWindowIds, removedWindows);
  assert.equal((await chrome.tabs.get(81)).url, "https://www.linkedin.com/feed/foryou/");
});

test("an older live lease retires only its exact journal tab and preserves current lease and reader", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const old = await runtime.prepare("x", { leaseId: "lease-A" });
  chrome.addTab(old.tab.windowId, "https://x.com/person/status/123", 71);
  const current = await installIndependentCurrentLease(chrome);
  const result = await runtime.release("lease-A");
  assert.equal(isVerifiedSurfaceCleanupReceipt(result, "lease-A"), true);
  assert.deepEqual(chrome.removedTabIds, [old.tab.id]);
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.equal((await chrome.tabs.get(71)).id, 71);
  assert.equal((await chrome.tabs.get(81)).id, 81);
  assert.deepEqual((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], current);
});

test("a source receipt retains its own placeholder until terminal cleanup without touching a newer lease", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("x", { leaseId: "lease-A" });
  await runtime.releaseSource("x", "lease-A");
  const current = await installIndependentCurrentLease(chrome);
  const source = await runtime.releaseSource("x", "lease-A");
  assert.equal(isVerifiedSurfaceCleanupReceipt(source, "lease-A", "x"), true);
  assert.equal(source.cleanup.retained, 1);
  assert.equal(isVerifiedSurfaceCleanupReceipt(await runtime.release("lease-A"), "lease-A"), true);
  assert.deepEqual((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], current);
  assert.equal((await chrome.tabs.get(81)).id, 81);
});

test("old-lease cleanup refuses a tab claimed by the current lease even with the same feed URL", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("linkedin", { leaseId: "lease-A" })).tab;
  await chrome.storage.local.set({ [CAPTURE_WINDOW_STORAGE_KEY]: {
    ownedByBridge: true, leaseId: "lease-B", transientTabs: { linkedin: tab.id },
  } });
  const current = structuredClone((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY]);
  const result = await runtime.release("lease-A");
  assert.equal(isVerifiedSurfaceCleanupReceipt(result, "lease-A"), false);
  assert.equal(result.reason, "cleanup_pending");
  assert.deepEqual(chrome.removedTabIds, []);
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.deepEqual((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], current);
});

test("foreign-lease cleanup preserves ambiguous, old-generation, and unobserved tabs", async (t) => {
  for (const kind of ["navigation", "pending-navigation", "generation", "inventory", "remove"]) await t.test(kind, async () => {
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const tab = (await runtime.prepare("x", { leaseId: "lease-A" })).tab;
    const current = await installIndependentCurrentLease(chrome);
    if (kind === "navigation") await chrome.tabs.update(tab.id, { url: "https://x.com/person/status/123" });
    if (kind === "pending-navigation") chrome.setPendingUrl(tab.id, "https://x.com/person/status/123");
    if (kind === "generation") await chrome.storage.session.clear();
    if (kind === "inventory") chrome.tabs.query = async () => { throw Error("unavailable"); };
    if (kind === "remove") chrome.tabs.remove = async () => { throw Error("unavailable"); };
    const result = await runtime.release("lease-A");
    assert.equal(result.cleanup.pending, 1);
    assert.equal(isVerifiedSurfaceCleanupReceipt(result, "lease-A"), false);
    assert.equal((await chrome.tabs.get(tab.id)).id, tab.id);
    assert.equal((await chrome.tabs.get(81)).id, 81);
    assert.deepEqual(chrome.removedTabIds, []);
    assert.deepEqual(chrome.removedWindowIds, []);
    assert.deepEqual((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], current);
  });
});

test("successful inventory retires absent old-generation records during readiness, but failed inventory does not", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("x", { leaseId: "lease-A" })).tab;
  await chrome.storage.session.clear();
  await chrome.tabs.remove(tab.id);
  const query = chrome.tabs.query;
  chrome.tabs.query = async () => { throw Error("unavailable"); };
  await assert.rejects(createManagedCaptureWindowRuntime(chrome).reconcile(), { code: "cleanup_pending" });
  chrome.tabs.query = query;
  await createManagedCaptureWindowRuntime(chrome).reconcile();
  const rows = (await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY];
  assert.equal(rows.filter(row => row.leaseId === "lease-A").every(row => row.status === "closed"), true);
});

test("background lease decisions distinguish pending source cleanup from terminal retirement", () => {
  const native = { runs: [{ captureCollector: "headless" }] };
  assert.equal(nextLeaseAction(native, false, false), "continue");
  assert.equal(nextLeaseAction(native, false, true), "wait");
  assert.equal(nextLeaseAction(native, true, false), "retire");
  assert.equal(nextLeaseAction({ runs: [] }, true, false), "release");
  assert.equal(nextLeaseAction(null, true, false), "release");
});

test("terminal cleanup follows run ownership across Browser, Quiet, Daily and historical sessions", async () => {
  for (const [collectors, expected] of [
    [["bridge"], ["x", null]],
    [["browser_quiet_hidden"], []],
    [["native_pilot", "native_pilot"], []],
    [["headless", "headless"], []],
    [["native_pilot", "headless", "bridge", "browser_quiet_hidden"], ["linkedin", null]],
    [[undefined], ["x", null]],
    [["unknown"], ["x", null]],
  ]) {
    const chrome = fakeChrome();
    const config = { endpoint: "http://127.0.0.1:11122", token: "fixture", activeLeaseId: "batch" };
    await chrome.storage.local.set({ config });
    const runs = collectors.map((captureCollector, i) => ({
      id: "run-" + i, sessionId: "batch", status: "completed", captureCollector,
      source: ["x", "instagram", "linkedin", "facebook"][i],
    }));
    const original = structuredClone(runs);
    const released = [];
    async function receipt(source, leaseId) {
      released.push(source);
      return { cleanup: { schema: "aku.surface-cleanup.v1", leaseId, source, expected: 0,
        closed: 0, transferred: 0, retained: 0, pending: 0, complete: true } };
    }
    const release = createBackgroundLeaseReleaser({
      chrome, configKey: "config", bridgeHeaders: () => ({}),
      managedCaptureWindow: { releaseSource: receipt, release: leaseId => receipt(null, leaseId) },
      postCaptureSurfaceEvents: async () => {}, captureSurfaceEvent: () => ({}),
      request: async () => ({ ok: true, json: async () => ({ session: { id: "batch", status: "completed", runs } }) }),
    });
    const next = await release(config);
    assert.deepEqual(released, expected, String(collectors));
    assert.deepEqual(next, { endpoint: config.endpoint, token: config.token });
    assert.deepEqual((await chrome.storage.local.get("config")).config, next);
    assert.deepEqual(runs, original);
  }
});

function bindBackgroundLeaseRelease(realm) {
  realm.dispatchStore = createBackgroundDispatchStore(realm.chrome,
    realm.BACKGROUND_DISPATCH_CONFIG_KEY, realm.BACKGROUND_DISPATCH_ALARM);
  Object.assign(realm, { createSingleFlightSessionPump, AbortSignal, BACKGROUND_RELEASE_PUMP_MS: 55_000,
    reportDispatch() {}, splitCaptureClient: { headers: () => ({}) } });
  realm.measureBridge = (_, call) => call();
  return createBackgroundLeaseReleaser({
    configStore: realm.dispatchStore,
    chrome: realm.chrome,
    captureSurfaceEvent: realm.captureSurfaceEvent,
    managedCaptureWindow: realm.managedCaptureWindow,
    bridgeHeaders: realm.bridgeHeaders,
    postCaptureSurfaceEvents: realm.postCaptureSurfaceEvents,
    configKey: realm.BACKGROUND_DISPATCH_CONFIG_KEY,
    alarmName: realm.BACKGROUND_DISPATCH_ALARM,
    request: realm.fetch,
  });
}

test("dispatch pump admits the next source once after delayed close, never on ambiguous ownership", async () => {
  const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const code = worker.slice(worker.indexOf("async function pollBackgroundDispatch("),
    worker.indexOf("async function releaseCaptureSurfaceWithTelemetry("));
  for (const scenario of ["delayed", "replaced", "pending", "wrong_session"]) {
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const key = "dispatch", endpoint = "http://127.0.0.1:11122";
    const config = { endpoint, token: "fixture", activeLeaseId: "batch" };
    await chrome.storage.local.set({ [key]: config });
    const { tab } = await runtime.prepare("linkedin", { leaseId: "batch", windowIsolation: "per_source" });
    if (scenario === "pending") chrome.setPendingUrl(tab.id, "https://www.linkedin.com/in/example/");
    let stale = true, dispatches = 0, polls = 0, verified = false;
    const query = chrome.tabs.query;
    chrome.tabs.query = async options => {
      const tabs = await query(options);
      if (stale && !tabs.some(t => t.id === tab.id)) {
        stale = false;
        return [...tabs, tab];
      }
      return tabs;
    };
    const session = { id: scenario === "wrong_session" ? "other" : "batch", status: "running",
      runs: [{ id: "first", sessionId: "batch", source: "linkedin", status: "completed" },
        { id: "second", sessionId: "batch", source: "x", status: "waiting_for_bridge" }] };
    const failures = [];
    const realm = vm.createContext({
      chrome, managedCaptureWindow: runtime, BACKGROUND_DISPATCH_CONFIG_KEY: key,
      backgroundDispatching: false, bridgeHeaders: () => ({}), refreshBackgroundHeartbeat: async () => "recorded",
      captureSurfaceEvent: (event, source, detail) => ({ event, source, detail }),
      postCaptureSurfaceEvents: async (...args) => {
        if (args.at(-1).some(e => e.outcome === "cleanup_verified")) verified = true;
      },
      reloadCoordinator: { run: task => task() }, reportWorkerIssue: (...args) => failures.push(args),
      fetch: async (url, options) => {
        assert.ok(options.signal instanceof AbortSignal);
        if (url.endsWith("/sessions/batch")) return { ok: true, json: async () => ({ session }) };
        assert.ok(url.endsWith("/commands/pending"));
        assert.equal(verified, true);
        polls++;
        if (scenario === "replaced") {
          await chrome.storage.local.set({ [key]: { ...config, activeLeaseId: "replacement" } });
        }
        return { status: 200, ok: true, json: async () => ({ runId: "second" }) };
      },
      dispatchRun: async message => {
        assert.equal(message.runId, "second");
        dispatches++;
        session.status = "completed";
      },
    });
    realm.releaseTerminalBackgroundLease = bindBackgroundLeaseRelease(realm);
    vm.runInContext(code, realm);
    await Promise.all([realm.pollBackgroundDispatch(), realm.pollBackgroundDispatch()]);
    assert.deepEqual(failures, []);
    assert.equal(dispatches, scenario === "delayed" ? 1 : 0);
    assert.equal(polls, ["delayed", "replaced"].includes(scenario) ? 1 : 0);
    assert.equal(realm.backgroundDispatching, false);
    const saved = (await chrome.storage.local.get(key))[key];
    assert.equal(saved.activeLeaseId, scenario === "delayed" ? undefined : scenario === "replaced" ? "replacement" : "batch");
    if (!polls) assert.equal((await chrome.tabs.get(tab.id)).id, tab.id);
  }
});

test("background polling after worker restart reaches pending commands only after the old lease is verified", async (t) => {
  const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const poll = worker.slice(worker.indexOf("async function pollBackgroundDispatch("), worker.indexOf("async function releaseCaptureSurfaceWithTelemetry("));
  for (const pending of [false, true]) await t.test(pending ? "ambiguous old lease remains blocked" : "retired old lease no longer starves dispatch", async subtest => {
    const rows = [];
    subtest.mock.method(console, "info", (...args) => rows.push(args));
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const old = (await runtime.prepare("x", { leaseId: "lease-A" })).tab;
    if (pending) await chrome.tabs.update(old.id, { url: "https://x.com/person/status/123" });
    else await runtime.release("lease-A");
    const current = await installIndependentCurrentLease(chrome);
    const key = "background-config";
    await chrome.storage.local.set({ [key]: { endpoint: "http://127.0.0.1:11122", token: "synthetic", activeLeaseId: "lease-A" } });
    const paths = [];
    const realm = vm.createContext({ chrome, managedCaptureWindow: createManagedCaptureWindowRuntime(chrome),
      BACKGROUND_DISPATCH_CONFIG_KEY: key, backgroundDispatching: false,
      bridgeHeaders: () => ({}), refreshBackgroundHeartbeat: async () => "recorded",
      postCaptureSurfaceEvents: async () => {},
      fetch: async url => { paths.push(url); return url.endsWith("/commands/pending")
        ? { status: 204 } : { status: 200, ok: true, json: async () => ({ session: { id: "lease-A", status: "completed", runs: [] } }) }; },
    });
    realm.releaseTerminalBackgroundLease = bindBackgroundLeaseRelease(realm);
    vm.runInContext(poll, realm);
    await vm.runInContext("pollBackgroundDispatch()", realm);
    assert.equal(paths.some(path => path.endsWith("/commands/pending")), !pending);
    const config = (await chrome.storage.local.get(key))[key];
    assert.equal(config.activeLeaseId, pending ? "lease-A" : undefined);
    assert.deepEqual(rows, [
      ["inspect", "terminal"], ["decision", "release"], ["terminal_cleanup", pending ? "unverified" : "verified"],
    ].map(([phase, outcome], i) => ["bridge_activity", { operation: "background_lease", sequence: i + 1, phase, outcome }]));
    assert.equal((await chrome.tabs.get(81)).id, 81);
    assert.deepEqual((await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY))[CAPTURE_WINDOW_STORAGE_KEY], current);
  });
});

test("restored background polling dispatches a new capture while the previous off-feed tab stays open", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const old = (await runtime.prepare("x", { leaseId: "old" })).tab;
  const url = "https://x.com/person/status/123";
  await chrome.tabs.update(old.id, { url });
  const key = "background-config";
  const endpoint = "http://127.0.0.1:11122";
  await chrome.storage.local.set({ [key]: { endpoint, token: "x".repeat(32), activeLeaseId: "old" } });
  const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const restoreAndPoll = worker.slice(worker.indexOf("async function restoreBackgroundDispatch("), worker.indexOf("async function releaseCaptureSurfaceWithTelemetry("));
  let alarmRestored = false;
  chrome.alarms = { create: async () => { alarmRestored = true; } };
  let next;
  const realm = vm.createContext({
    chrome, BACKGROUND_DISPATCH_CONFIG_KEY: key, BACKGROUND_DISPATCH_ALARM: "dispatch",
    managedCaptureWindow: createManagedCaptureWindowRuntime(chrome), backgroundDispatching: false,
    assertEndpoint: () => {}, bridgeHeaders: () => ({}), refreshBackgroundHeartbeat: async () => "recorded",
    postCaptureSurfaceEvents: async () => {},
    reloadCoordinator: { run: task => task() },
    fetch: async path => ({ status: 200, ok: true, json: async () => path.endsWith("/commands/pending")
      ? { runId: "next-run" } : { session: { id: "old", status: "completed", runs: [] } } }),
    dispatchRun: async ({ runId }) => {
      assert.equal(runId, "next-run");
      next = (await runtime.prepare("instagram", { leaseId: "next" })).tab;
    },
  });
  realm.releaseTerminalBackgroundLease = bindBackgroundLeaseRelease(realm);
  vm.runInContext(restoreAndPoll, realm);
  assert.equal(await vm.runInContext("restoreBackgroundDispatch()", realm), true);
  await vm.runInContext("pollBackgroundDispatch()", realm);
  assert.ok(alarmRestored);
  assert.notEqual(next.windowId, old.windowId);
  assert.equal((await chrome.tabs.get(old.id)).url, url);
  assert.equal((await chrome.storage.local.get(key))[key].activeLeaseId, undefined);
});

test("pending admission identifies each failed predicate without changing ownership", async (t) => {
  const cases = {
    record_generation_missing: async (chrome, row) => { delete row.ownerGeneration; },
    owner_generation_mismatch: async chrome => { await chrome.storage.session.clear(); },
    owner_generation_unavailable: async chrome => { delete chrome.storage.session; },
    window_mismatch: async (chrome, row) => { row.windowId = 999; },
    navigation_pending: async (chrome, row) => { chrome.setPendingUrl(row.tabId, "https://private.example/secret"); },
    url_not_owned: async (chrome, row) => { await chrome.tabs.update(row.tabId, { url: "https://www.linkedin.com/in/private-person" }); },
    inventory_unavailable: async chrome => { chrome.tabs.query = async () => { throw Error("secret API error"); }; },
    prior_pending_unresolved: async (chrome, row) => { row.status = "pending"; },
  };
  for (const [reason, mutate] of Object.entries(cases)) await t.test(reason, async () => {
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    await runtime.prepare("linkedin", { leaseId: "private-lease" });
    const rows = (await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY];
    await mutate(chrome, rows[0]);
    await chrome.storage.local.set({ [CLEANUP_JOURNAL_KEY]: rows });
    const created = chrome.createdWindowOptionsList.length;
    await assert.rejects(runtime.prepare("linkedin", { leaseId: "private-lease" }), error => {
      assert.equal(error.code, "cleanup_pending");
      const diagnostic = error.details.cleanupDiagnostics;
      assert.equal(diagnostic.phase, "admission");
      assert.equal(diagnostic.firstReason, reason);
      assert.deepEqual(diagnostic.reasonCounts, { [reason]: 1 });
      assert.equal(diagnostic.pending, 1);
      assert.equal(diagnostic.sameLease, 1);
      assert.equal(error.captureSurfaceLifecycle[0].source, "linkedin");
      const serialized = JSON.stringify(serializeBridgeError(error));
      for (const secret of ["private-lease", "private-person", "secret API error", "https://", "tabId", "windowId", "ownerGeneration"]) {
        assert.equal(serialized.includes(secret), false, secret);
      }
      return true;
    });
    assert.equal(chrome.createdWindowOptionsList.length, created);
    assert.deepEqual(chrome.removedTabIds, []);
    assert.deepEqual(chrome.removedWindowIds, []);
  });
});

test("pending counts separate matching, foreign, and unscoped leases and keep all failed predicates", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  await runtime.prepare("linkedin", { leaseId: "current" });
  const rows = (await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY];
  rows[0].status = "pending";
  for (const [tabId, leaseId] of [[81, "foreign"], [82, null]]) {
    chrome.addTab(1, "https://private.example/", tabId);
    rows.push({ ...rows[0], tabId, windowId: 999, leaseId, ownerGeneration: null });
  }
  await chrome.storage.local.set({ [CLEANUP_JOURNAL_KEY]: rows });
  await assert.rejects(runtime.prepare("linkedin", { leaseId: "current" }), error => {
    const value = error.details.cleanupDiagnostics;
    assert.equal(value.firstReason, "prior_pending_unresolved");
    assert.deepEqual(value.reasonCounts, { prior_pending_unresolved: 1, record_generation_missing: 2, window_mismatch: 2, url_not_owned: 2 });
    assert.equal(value.sameLease, 1);
    assert.equal(value.otherLease, 1);
    assert.equal(value.unscopedLease, 1);
    assert.equal(value.currentLeaseMatches, true);
    return true;
  });
});

test("release distinguishes a late runtime lease mismatch even with an empty complete receipt", async () => {
  const chrome = fakeChrome();
  await createManagedCaptureWindowRuntime(chrome).prepare("linkedin", { leaseId: "current" });
  // No records belong to the requested lease. The singleton can change after
  // the journal precheck; simulate the guarded operation refusing that change.
  const value = await createSurfaceCleanupJournal(chrome).release("current", "x", async () => ({
    released: false, reason: "lease_mismatch", runtimeLeaseMatches: false,
  }));
  assert.equal(value.cleanup.expected, 0);
  assert.equal(value.cleanup.complete, true);
  assert.equal(isVerifiedSurfaceCleanupReceipt(value, "current", "x"), false);
  const diagnostic = value.events.at(-1).detail.cleanupDiagnostics;
  assert.equal(diagnostic.phase, "release");
  assert.equal(diagnostic.firstReason, "runtime_lease_mismatch");
  assert.equal(diagnostic.currentLeaseMatches, true);
  assert.equal(diagnostic.runtimeLeaseMatches, false);
  assert.equal(value.events.at(-1).outcome, "cleanup_pending");
});

test("prepare failure keeps admission diagnostics before separate cleanup events and serializes the original cause", async (t) => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const tab = (await runtime.prepare("linkedin", { leaseId: "old" })).tab;
  await chrome.tabs.update(tab.id, { url: "https://www.linkedin.com/in/user-owned" });
  const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const find = worker.slice(worker.indexOf("async function findOrOpenSourceTab("), worker.indexOf("async function findReadyReusableSourceTab("));
  const posted = [];
  const executingPolicy = await captureSurfacePolicyIdentity();
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    posted.push(JSON.parse(options.body));
    return { ok: true };
  });
  const reporter = createCaptureSurfaceReporter({ bridgeHeaders: () => ({}), responseError: async () => "unused" });
  const realm = vm.createContext({ chrome, managedCaptureWindow: runtime, AkuBridgeError,
    planCaptureVisibility: () => ({ initialMode: "managed_window" }),
    captureRequiresVisualHydration: () => false, findReadyReusableSourceTab: async () => null,
    captureSurfaceEvent: (event, source, detail) => ({ event, source, detail }),
    postCaptureSurfaceEvents: reporter.postCaptureSurfaceEvents,
  });
  vm.runInContext(find, realm);
  let original;
  await assert.rejects(vm.runInContext('findOrOpenSourceTab("linkedin", "catch_up", true, "quiet", "new")', realm), error => {
    original = error;
    assert.equal(error.code, "visible_recovery_required");
    const value = serializeBridgeError(error);
    assert.equal(value.details.causeCode, "cleanup_pending");
    assert.equal(value.details.causeDetails.cleanupDiagnostics.firstReason, "url_not_owned");
    const events = error.captureSurfaceLifecycle;
    assert.equal(events[0].detail.cleanupDiagnostics.phase, "admission");
    assert.equal(events.at(-1).detail.cleanupDiagnostics.phase, "release");
    assert.equal(events[0].detail.cleanupDiagnostics.firstReason, "url_not_owned");
    assert.equal(JSON.stringify(events).includes("user-owned"), false);
    return true;
  });
  await realm.postCaptureSurfaceEvents("http://fixture.invalid", "unused-fixture", "new", "run", "linkedin", original.captureSurfaceLifecycle);
  assert.equal(posted.length, 1);
  const wire = posted[0].events;
  assert.equal(wire[0].detail.cleanupDiagnostics.phase, "admission");
  assert.equal(wire.at(-1).detail.cleanupDiagnostics.phase, "release");
  assert.equal(wire[0].source, "linkedin");
  assert.ok(wire.every(event => event.detail.captureSurfacePolicy.fingerprint === executingPolicy.fingerprint));
  assert.ok(Buffer.byteLength(JSON.stringify(wire[0].detail)) < 8192);
  assert.deepEqual(chrome.removedTabIds, []);
});

test("split recovery retires only an interrupted action from the same host without replay", async t => {
  const chrome = fakeChrome();
  chrome.storage.session.remove = async () => {};
  const key = "a".repeat(64), token = "t".repeat(48), endpoint = "http://127.0.0.1:11122";
  const url = endpoint + "/split-capture-host#" + key;
  const host = chrome.windowsById.get(1).tabs[0];
  host.url = url;
  const leaseId = "session-test", runId = "run-cold", id = "split_" + "b".repeat(32);
  const config = { activeLeaseId: leaseId, token, endpoint };
  await chrome.storage.local.set({ config });
  const results = [];
  let claimed = false, dispatches = 0, tab, ack = false;
  let started;
  const inFlight = new Promise(resolve => { started = resolve; });
  const response = (status, value) => ({ ok: status < 300, status, json: async () => value });
  function worker(epoch) {
    const timing = createBridgeTiming({ storage: chrome.storage.session, owner: () => client.recoveryOwner(), emit() {} });
    const guard = createReloadCoordinator({ storage: chrome.storage.session, owner: () => client.recoveryOwner() });
    const run = (op, scope) => guard.run(op, scope);
    const managed = createManagedCaptureWindowRuntime(chrome, run);
    const client = createSplitCaptureClient({
      chrome, run, measureBridge: timing.measure, setInterval: () => 1, clearInterval() {}, diagnostic() {},
      handlers: {
        configure_background: async () => {},
        dispatch: async () => {
          dispatches++;
          ({ tab } = await managed.prepare("linkedin", { leaseId, windowIsolation: "per_source" }));
          await run(() => { started(); return new Promise(() => {}); }, { kind: "content", tabId: tab.id, leaseId });
        },
      },
      fetch: async (path, options) => {
        if (path.endsWith("/bootstrap")) return response(200, { token, instanceEpoch: epoch });
        if (path.endsWith("/next")) {
          if (claimed) return new Promise(resolve => { t.after(() => resolve(response(410))); });
          claimed = true;
          return response(200, { instanceEpoch: epoch, action: { id, type: "dispatch", runId } });
        }
        assert.ok(path.endsWith("/results/" + id));
        results.push(JSON.parse(options.body));
        return ack ? response(204) : response(409, { error: "capture_instance_mismatch" });
      },
    });
    return { guard, client, managed, timing };
  }
  const old = worker("first");
  await old.client.connect({ key }, { url, tab: { id: 11 } });
  await inFlight;
  const saved = (await chrome.storage.session.get("akuBridgeReloadCoordinatorV1")).akuBridgeReloadCoordinatorV1;
  assert.deepEqual(saved.batch.map(op => op.kind), ["dispatch", "content"]);
  assert.doesNotMatch(JSON.stringify(saved), /https?:|a{64}|t{48}/);
  const next = worker("first");
  assert.equal(await next.client.restore(), true);
  const telemetry = [];
  const release = createBackgroundLeaseReleaser({
    chrome, managedCaptureWindow: next.managed, configKey: "config", reloadCoordinator: next.guard,
    splitCaptureClient: next.client, bridgeHeaders: () => ({}), previousBridgeTiming: next.timing.previous,
    measureBridge: next.timing.measure, captureSurfaceEvent: (event, source, detail) => ({ event, source, detail }),
    postCaptureSurfaceEvents: async (...args) => telemetry.push(...args.at(-1)),
    request: async () => response(200, { session: { id: leaseId, status: "completed",
      runs: [{ id: runId, sessionId: leaseId, source: "linkedin", status: "completed", bridgeCommandStatus: "failed" }] } }),
  });
  host.pendingUrl = "https://example.org/";
  assert.equal(await release(config), null);
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.equal(results.length, 0);
  delete host.pendingUrl;
  assert.equal(await release(config), null);
  await assert.rejects(next.guard.run(() => true), { code: "reload_busy" });
  ack = true;
  assert.equal((await release(config)).activeLeaseId, undefined);
  assert.equal(await next.guard.run(() => "ping"), "ping");
  assert.equal(dispatches, 1);
  assert.equal(results.length, 2);
  const detail = telemetry.find(e => e.event === "reconciled" && e.detail?.outcome === "worker_interruption").detail;
  assert.ok(detail.bridgeTiming.some(e => e.phase === "split_poll" && e.outcome === "pending"));
  assert.ok(detail.bridgeTiming.some(e => e.phase === "split_body" && e.outcome === "read"));
  assert.doesNotMatch(JSON.stringify(detail), /https?:|a{64}|t{48}|split_[a-f0-9]{32}/);
  assert.ok(results.every(result => result.ok === false));
  assert.deepEqual(chrome.removedWindowIds, [tab.windowId]);
  assert.ok(chrome.windowsById.has(1));
});

async function beforeLeaseFixture(kind = "background") {
  const chrome = fakeChrome();
  const config = { endpoint: "fixture", token: "local" };
  await chrome.storage.local.set({ config });
  const run = { id: "run_" + "a".repeat(32), sessionId: "session_" + "b".repeat(32),
    source: "x", status: "failed", captureCollector: "bridge", bridgeCommandStatus: "failed" };
  const session = { id: run.sessionId, status: "failed", runs: [{ ...run }] };
  const actionId = "split_" + "c".repeat(32);
  const scope = { kind, runId: run.id, ...(kind === "dispatch" && { actionId }) };
  const owner = () => "same-host";
  const storage = chrome.storage.session;
  // Suspend the original worker inside dispatch, before rememberBackgroundLease.
  const started = Promise.withResolvers();
  void createReloadCoordinator({ storage, owner }).run(async () => {
    started.resolve();
    await new Promise(() => {});
  }, scope);
  await started.promise;
  const coordinator = createReloadCoordinator({ storage, owner });
  const runtime = createManagedCaptureWindowRuntime(chrome, (op, scope) => coordinator.run(op, scope));
  const retired = [], reads = [];
  const host = {
    verifyRecoveryHost: async () => true,
    retireInterrupted: async ids => { retired.push(...ids); return true; },
  };
  const release = createBackgroundLeaseReleaser({
    chrome, configKey: "config", reloadCoordinator: coordinator, managedCaptureWindow: runtime,
    splitCaptureClient: host, bridgeHeaders: () => ({}),
    request: async (url, options) => {
      assert.ok(options.signal instanceof AbortSignal);
      reads.push(url);
      if (url === "fixture/api/runs/" + scope.runId) return { ok: true, json: async () => ({ run }) };
      if (url === "fixture/api/sessions/" + run.sessionId) return { ok: true, json: async () => ({ session }) };
      assert.fail("unexpected recovery request");
    },
  });
  return { chrome, config, run, session, coordinator, release, host, reads, retired, actionId };
}

test("restart before lease storage admits the next batch without replaying the interrupted run", async () => {
  const f = await beforeLeaseFixture();
  const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const code = worker.slice(worker.indexOf("async function pollBackgroundDispatch("),
    worker.indexOf("async function releaseCaptureSurfaceWithTelemetry("));
  const dispatched = [], failures = [];
  const realm = vm.createContext({
    chrome: f.chrome, BACKGROUND_DISPATCH_CONFIG_KEY: "config", BACKGROUND_RELEASE_PUMP_MS: 55_000,
    backgroundDispatching: false, bridgeHeaders: () => ({}), refreshBackgroundHeartbeat: async () => "recorded",
    splitCaptureClient: { headers: () => ({}) }, createSingleFlightSessionPump, AbortSignal,
    reloadCoordinator: f.coordinator, releaseTerminalBackgroundLease: f.release,
    reportDispatch() {}, reportWorkerIssue: (...args) => failures.push(args), measureBridge: (_, call) => call(),
    fetch: async url => {
      assert.equal(url, "fixture/api/bridge/commands/pending");
      return { ok: true, json: async () => ({ runId: "next" }) };
    },
    dispatchRun: async message => dispatched.push(message.runId),
  });
  vm.runInContext(code, realm);
  await Promise.all([realm.pollBackgroundDispatch(), realm.pollBackgroundDispatch()]);
  assert.deepEqual(dispatched, ["next"]);
  assert.deepEqual(failures, []);
  assert.equal(f.reads.length, 2);
  assert.deepEqual(f.chrome.removedTabIds, []);
  assert.deepEqual(f.chrome.removedWindowIds, []);
});

test("restart before lease storage waits for terminal proof then retires only the interrupted split action", async () => {
  const f = await beforeLeaseFixture("dispatch");
  f.session.status = "running";
  assert.equal(await f.release(f.config), null);
  await assert.rejects(f.coordinator.run(() => true), { code: "reload_busy" });
  assert.deepEqual(f.retired, []);
  f.session.status = "failed";
  assert.deepEqual(await f.release(f.config), f.config);
  assert.equal(await f.coordinator.run(() => "ping"), "ping");
  assert.deepEqual(await f.release(f.config), f.config);
  assert.deepEqual(f.retired, [f.actionId]);
  assert.equal(f.reads.length, 4);
});

test("restart before lease storage preserves the guard on missing, conflicting or live evidence", async () => {
  for (const change of [
    f => { f.run.id = "another"; },
    f => { f.run.sessionId = "unknown"; },
    f => { f.run.bridgeCommandStatus = "claimed"; },
    f => { f.run.captureCollector = "headless"; },
    f => { f.session.id = "another"; },
    f => { f.session.runs[0].captureCollector = "unknown"; },
    f => { f.session.runs[0].bridgeCommandStatus = "completed"; },
    f => { f.session.runs[0].id = "other"; },
    f => { f.session.runs.push({ ...f.run }); },
    f => { f.session.runs.push({ ...f.run, id: "other", bridgeCommandStatus: "queued" }); },
    f => { f.host.verifyRecoveryHost = async () => false; },
    f => { f.host.verifyRecoveryHost = async () => {
      f.host.verifyRecoveryHost = async () => false;
      return true;
    }; },
    f => f.chrome.storage.local.set({ config: { ...f.config, activeLeaseId: "new" } }),
    f => f.chrome.storage.local.set({ config: { ...f.config, token: "new" } }),
    f => f.chrome.storage.local.remove("config"),
  ]) {
    const f = await beforeLeaseFixture("dispatch");
    await change(f);
    assert.equal(await f.release(f.config), null, String(change));
    await assert.rejects(f.coordinator.run(() => true), { code: "reload_busy" });
    assert.deepEqual(f.retired, []);
    assert.deepEqual(f.chrome.removedTabIds, []);
    assert.deepEqual(f.chrome.removedWindowIds, []);
  }
});

test("restart before lease storage never closes a live surface or admits work after a failed checkpoint", async () => {
  const f = await beforeLeaseFixture("dispatch");
  const { tab } = await createManagedCaptureWindowRuntime(f.chrome).prepare("x", { leaseId: f.run.sessionId });
  await assert.rejects(f.release(f.config), { code: "cleanup_pending" });
  assert.equal((await f.chrome.tabs.get(tab.id)).id, tab.id);
  assert.deepEqual(f.chrome.removedTabIds, []);
  assert.deepEqual(f.chrome.removedWindowIds, []);
  assert.deepEqual(f.retired, []);
  await assert.rejects(f.coordinator.run(() => true), { code: "reload_busy" });

  const g = await beforeLeaseFixture();
  g.chrome.storage.session.set = async () => { throw Error("write failed"); };
  await assert.rejects(g.release(g.config), { code: "reload_state_unavailable" });
  await assert.rejects(g.coordinator.run(() => true), { code: "reload_busy" });
});

test("restart before lease storage rechecks configuration after action retirement", async () => {
  const f = await beforeLeaseFixture("dispatch");
  const replacement = { ...f.config, activeLeaseId: "replacement" };
  f.host.retireInterrupted = async () => {
    await f.chrome.storage.local.set({ config: replacement });
    return true;
  };
  assert.equal(await f.release(f.config), null);
  await assert.rejects(f.coordinator.run(() => true), { code: "reload_busy" });
  assert.deepEqual((await f.chrome.storage.local.get("config")).config, replacement);
});

async function interruptedBatchFixture(extra = []) {
  const chrome = fakeChrome();
  const leaseId = "session-cold";
  const config = { activeLeaseId: leaseId, endpoint: "fixture", token: "local" };
  const linkedin = await createManagedCaptureWindowRuntime(chrome).prepare("linkedin", { leaseId, windowIsolation: "per_source" });
  const tab = chrome.windowsById.get(linkedin.tab.windowId).tabs[0];
  tab.url = "https://www.linkedin.com/feed/foryou/";
  const session = { id: leaseId, status: "completed", runs: [
    { id: "run-cold", sessionId: leaseId, source: "linkedin", status: "completed", bridgeCommandStatus: "failed" },
    { id: "run-other", sessionId: leaseId, source: "x", status: "completed", bridgeCommandStatus: "completed" },
  ] };
  const actionId = "split_" + "a".repeat(32);
  const batch = [{ kind: "dispatch", actionId, runId: "run-cold" }, { kind: "content", tabId: tab.id, leaseId }, ...extra];
  const state = { active: batch.length, fenced: false, uncertain: false, batch, owner: "same-host" };
  await chrome.storage.session.set({ akuBridgeReloadCoordinatorV1: state });
  await chrome.storage.local.set({ config });
  const coordinator = createReloadCoordinator({ storage: chrome.storage.session, owner: () => "same-host" });
  const runtime = createManagedCaptureWindowRuntime(chrome, (op, scope) => coordinator.run(op, scope));
  const retired = [], events = [];
  const release = createBackgroundLeaseReleaser({
    chrome, managedCaptureWindow: runtime, configKey: "config", reloadCoordinator: coordinator,
    request: async () => ({ ok: true, status: 200, json: async () => ({ session }) }),
    bridgeHeaders: () => ({}), captureSurfaceEvent: event => ({ event }),
    postCaptureSurfaceEvents: async (...args) => events.push(...args.at(-1)),
    splitCaptureClient: { verifyRecoveryHost: async () => true, retireInterrupted: async ids => { retired.push(...ids); return true; } },
  });
  return { chrome, tab, config, session, batch, coordinator, retired, actionId, events, release: () => release(config) };
}

test("only terminal batch proof and verified cleanup unlock the restarted worker", async () => {
  const f = await interruptedBatchFixture();
  f.session.status = "running";
  assert.equal(await f.release(), null);
  await assert.rejects(f.coordinator.run(() => true), { code: "reload_busy" });
  assert.ok(f.chrome.windowsById.has(f.tab.windowId));
  f.session.status = "completed";
  const result = await f.release();
  assert.equal(result.activeLeaseId, undefined);
  assert.deepEqual(f.retired, [f.actionId]);
  const receipt = f.events.find(e => e.outcome === "cleanup_verified");
  assert.equal(receipt.detail.interruptedOperations, 2);
  assert.deepEqual(receipt.detail.interruptedKinds, ["content", "dispatch"]);
  assert.deepEqual(f.chrome.removedWindowIds, [f.tab.windowId]);
  assert.ok(f.chrome.windowsById.has(1));
  assert.equal(await f.coordinator.run(() => "ping"), "ping");
});

test("a completed session with failed follow-ups settles a mixed batch only after every command ends", async () => {
  const extra = ["ping", "release", "probe_source_sessions", "dispatch"].map((kind, i) => ({
    kind, actionId: "split_" + String(i).repeat(32),
    ...(kind === "dispatch" && { runId: "run-other" }),
    ...(kind === "release" && { leaseId: "session-cold" }),
  }));
  const f = await interruptedBatchFixture(extra);
  f.session.runs[1].bridgeCommandStatus = "queued";
  assert.equal(await f.release(), null);
  assert.deepEqual(f.retired, []);
  assert.ok(f.chrome.windowsById.has(f.tab.windowId));
  f.session.runs[1].bridgeCommandStatus = "failed";
  assert.equal((await f.release()).activeLeaseId, undefined);
  assert.deepEqual(f.retired, [f.actionId, ...extra.map(op => op.actionId)]);
  assert.equal(await f.coordinator.run(() => "ready"), "ready");
});

test("recovery preserves foreign sessions, unrelated runs, user navigation and unproved ownership", async () => {
  for (const change of [
    f => { f.session.id = "other"; },
    f => { f.session.runs[0].id = "other"; },
    f => { f.session.runs[0].status = "waiting_for_bridge"; },
    f => { f.session.runs[0].bridgeCommandStatus = "claimed"; },
    f => { f.session.runs[0].bridgeCommandStatus = "unknown"; },
    f => { delete f.session.runs[0].bridgeCommandStatus; },
    f => { delete f.session.runs[0].sessionId; },
    f => { f.session.runs[0].sessionId = "other"; },
    f => { f.session.runs[0].captureCollector = "headless"; },
    f => { f.tab.pendingUrl = "https://www.linkedin.com/in/new/"; },
    f => { f.tab.url = "https://www.linkedin.com/in/person/"; },
    f => { f.chrome.tabs.query = async () => { throw Error("no inventory"); }; },
  ]) {
    const f = await interruptedBatchFixture();
    await change(f);
    await f.release().catch(() => null);
    await assert.rejects(f.coordinator.run(() => true), { code: "reload_busy" });
    assert.deepEqual(f.retired, []);
    assert.deepEqual(f.chrome.removedWindowIds, []);
    assert.deepEqual(f.chrome.removedTabIds, []);
  }
});

test("managed readiness requires a live lease and a single unfocused, owned feed tab", async () => {
  for (const windowIsolation of ["shared", "per_source"]) {
    const chrome = fakeChrome();
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const { tab } = await runtime.prepare("x", { leaseId: "cold", windowIsolation });
    const win = chrome.windowsById.get(tab.windowId);
    const current = win.tabs.find(t => t.id === tab.id);
    current.status = "complete";
    const check = () => runtime.withManagedFeed("x", "cold", tab.id, t => t.id);
    assert.equal(await check(), tab.id);
    const reloadOwner = () => runtime.withManagedFeed("x", "cold", tab.id, t => t.id, { minimizedOnly: true });
    win.state = "normal";
    assert.equal(await reloadOwner(), null);
    assert.equal(await check(), tab.id);
    win.state = "minimized";
    assert.equal(await reloadOwner(), tab.id);
    assert.equal(await runtime.withManagedFeed("x", "wrong", tab.id, assert.fail), null);
    assert.equal(await runtime.withManagedFeed("x", "cold", 11, assert.fail), null);
    chrome.focusedWindowId = win.id;
    assert.equal(await check(), null);
    assert.equal(await reloadOwner(), null);
    chrome.focusedWindowId = 1;
    chrome.addTab(win.id, "https://example.com/", 999);
    assert.equal(await check(), null);
    await chrome.tabs.remove(999);
    current.pendingUrl = "https://x.com/other";
    await assert.rejects(check(), { code: "cleanup_pending" });
  }
});

function adaptiveRound(chrome, source, round, leaseId = "batch", overrides = {}, policy = "adaptive_fidelity") {
  const worker = readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const context = vm.createContext({
    chrome, sourceDefinition, sourceHydrationTimeout, matchPatternsFor, chooseSourceTab,
    expectedFeedUrl, isCanonicalFeedUrl, planCaptureVisibility, captureRequiresVisualHydration,
    createTabLease, validateTabLease, AkuBridgeError,
    ...createCaptureSurfaceReporter({}),
    // Recreate the worker between rounds. Only the browser and its stored state survive.
    managedCaptureWindow: createManagedCaptureWindowRuntime(chrome),
    readerWindow: { currentWindowId: async () => null },
    waitForTabComplete: async id => {
      const { windowId } = await chrome.tabs.get(id);
      chrome.windowsById.get(windowId).tabs.find(tab => tab.id === id).status = "complete";
      return { reason: "complete" };
    },
    waitForSourceReady: async () => ({ state: "feed_ready", visualHydrationReady: true }),
    ...overrides,
  });
  vm.runInContext(worker.slice(worker.indexOf("async function findOrOpenSourceTab("),
    worker.indexOf("async function deliverStructuredMediaEvidence(")) +
    worker.slice(worker.indexOf("async function completeFeedDocumentId("),
      worker.indexOf("async function waitForSourceReady(")), context);
  if (overrides.probeSourceReadiness) {
    vm.runInContext(worker.slice(worker.indexOf("async function waitForSourceReady("),
      worker.indexOf("async function recoverSourceReadiness(")), context);
  }
  return context.findOrOpenSourceTab(source, "catch_up", round === 1, policy,
    leaseId, null, false, 18000, round, null, null, overrides.layoutDeadline ?? null);
}

function instagramShell() {
  return {
    state: "selector_mismatch", diagnosis: "feed_state_unverified", feedRootPresent: true,
    documentReadyState: "complete", loadingIndicator: false, structuralCandidateCount: 0,
    selectorCandidateCount: 0, visibleSelectorCandidateCount: 0,
    instagramDOM: { articles: 0, permalinkLinks: 0, visibility: "hidden", focused: false },
    pageSample: { complete: true, route: "feed", notice: null,
      documentNavigation: { route: "feed", matchesCurrent: true, httpStatus: 200 } },
  };
}

function instagramRound(chrome, probe, documentId = () => "stable", policy = "adaptive_fidelity") {
  let now = 0;
  chrome.scripting = { executeScript: async () => [{ frameId: 0, result: true, documentId: documentId() }] };
  return adaptiveRound(chrome, "instagram", 1, "batch", {
    Date: { now: () => now }, delay: async ms => { now += ms; },
    probeSourceReadiness: async () => probe(now),
    bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { instagram: "test" } }),
    shouldUseInstagramStructuredFeedFallback: () => false,
    sourceLabel: () => "Instagram",
  }, policy);
}

test("Instagram times only the existing minimize request and confirmed readback on a fresh managed Home", async () => {
  for (const owner of ["external", "chrome", "already_minimized"]) {
    const chrome = fakeChrome();
    if (owner !== "already_minimized") normalFeedWindow(chrome, owner === "chrome");
    const prepared = await instagramRound(chrome, () => ({ state: "feed_ready", visualHydrationReady: true }));
    const marks = prepared.instagramWindowTiming(prepared.lease);
    assert.equal(marks.first.initialState, owner === "already_minimized" ? "unknown" : "normal");
    assert.equal(!!marks.first.foundMinimizedAt, owner === "already_minimized");
    assert.equal(marks.moved, undefined);
    if (owner === "external") {
      assert.ok(marks.first.requestAt >= marks.startedAt);
      assert.ok(marks.first.confirmedAt >= marks.first.requestAt);
    } else {
      assert.equal(marks.first.requestAt, undefined);
      assert.equal(marks.first.confirmedAt, undefined);
    }
    assert.equal(chrome.windowUpdates.length, Number(owner === "external"));
    assert.equal(chrome.focusedWindowId, 1);
    assert.doesNotMatch(JSON.stringify([prepared.lifecycleEvents, await chrome.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY),
      await chrome.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY)]),
      /instagramTiming|requestAt|confirmedAt|paintStart/);
    await createManagedCaptureWindowRuntime(chrome).release("batch");
  }
});

test("Instagram observes transient cards only during the pinned paint interval", async () => {
  const chrome = fakeChrome();
  let calls = 0;
  const requests = [];
  chrome.tabs.sendMessage = async (tabId, message, target) => {
    const visible = ++calls === 2;
    const { windowId } = await chrome.tabs.get(tabId);
    requests.push({ tabId, message, target, state: chrome.windowsById.get(windowId).state });
    return { ok: true, sampledAt: Date.now(), readiness: {
      ...instagramShell(), selectorCandidateCount: Number(visible), visibleSelectorCandidateCount: Number(visible),
      structuralCandidateCount: Number(visible), instagramDOM: {
        visibility: visible ? "visible" : "hidden", focused: false, articles: Number(visible),
        permalinkLinks: Number(visible), raw: "private-marker",
      },
    } };
  };
  await assert.rejects(instagramRound(chrome, instagramShell), error => {
    assert.equal(error.code, "source_readiness_failed");
    const summary = error.details.readiness.instagramDOMReadiness;
    assert.equal(summary.recovery.before.last.candidates, 0);
    assert.equal(summary.last.candidates, 0);
    const { attempts, samples } = summary.recovery.during;
    assert.equal(attempts, 3);
    assert.deepEqual(Array.from(samples, s => s.visibleCandidates), [0, 1, 0]);
    assert.equal(samples[1].visibility, "visible");
    assert.equal(samples[1].permalinkLinks, 1);
    assert.ok(samples.every(s => s.elapsedMs >= 0 && s.elapsedMs < 300));
    assert.doesNotMatch(JSON.stringify(summary), /private-marker|documentId|https?:\/\//);
    return true;
  });
  assert.equal(requests.length, 3);
  for (const { tabId, message, target, state } of requests) {
    assert.equal(tabId, chrome.createdWindowOptionsList[1].tabId);
    assert.equal(message.type, "AKU_BROWSER_INSTAGRAM_PAINT_SAMPLE");
    assert.equal(target.documentId, "stable");
    assert.equal(state, "normal");
  }
  assert.equal(chrome.windowUpdates.at(-1).state, "minimized");
  assert.equal(chrome.focusedWindowId, 1);
  await createManagedCaptureWindowRuntime(chrome).release("batch");
});

test("Instagram paint messages cannot delay minimization or mutate a completed summary", { timeout: 4000 }, async () => {
  const chrome = fakeChrome();
  const pending = [];
  chrome.tabs.sendMessage = (_tab, message) => {
    if (pending.length === 1) return Promise.reject(new Error("not available"));
    return new Promise(resolve => pending.push(() =>
      resolve({ ok: true, sampledAt: message.deadline - 1, readiness: instagramShell() })));
  };
  const prepared = await instagramRound(chrome, ms => ms <= 3000 ? instagramShell()
    : { state: "feed_ready", visualHydrationReady: true });
  const during = prepared.readiness.instagramDOMReadiness.recovery.during;
  assert.equal(during.attempts, 3);
  assert.equal(chrome.windowUpdates.at(-1).state, "minimized");
  for (const finish of pending) finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(during.samples.length, 0);
  assert.equal(prepared.readiness.state, "feed_ready");
  await createManagedCaptureWindowRuntime(chrome).release("batch");
});

test("Quiet Instagram isolates a new feed and leaves the working window alone", async () => {
  const chrome = fakeChrome();
  const prepared = await instagramRound(chrome, ms => ms <= 3000 ? instagramShell()
    : { state: "feed_ready", visualHydrationReady: true }, undefined, "quiet");
  assert.equal(prepared.captureVisibilityMode, "managed_window");
  assert.equal(prepared.lifecycleEvents.find(e => e.event === "created").detail.isolation, "per_source");
  assert.equal(chrome.createdWindowOptionsList.length, 2);
  assert.equal(chrome.focusedWindowId, 1);
  assert.equal((await chrome.tabs.get(11)).windowId, 1);
  await createManagedCaptureWindowRuntime(chrome).release("batch");
});

for (const initial of ["normal", "minimized"]) {
  test("Instagram moves an isolated " + initial + " feed once and retains the original document", async () => {
    const chrome = fakeChrome();
    if (initial === "normal") normalFeedWindow(chrome);
    const prepared = await instagramRound(chrome, ms => ms < 10_500
      ? { ...instagramShell(), ...(ms > 3000 ? { instagramDOM: {
        visibility: "visible", focused: false, articles: 0, permalinkLinks: 0,
      } } : {}) }
      : { ...instagramShell(), state: "feed_ready", visualHydrationReady: true,
        selectorCandidateCount: 1, visibleSelectorCandidateCount: 1, structuralCandidateCount: 1 });
    const diagnostic = prepared.readiness.instagramDOMReadiness;
    assert.equal(diagnostic.recovery.before.waitMs, 1500);
    assert.equal(diagnostic.recovery.totalWaitMs, 10_500);
    assert.equal(diagnostic.recovery.outcome, "moved");
    assert.equal(diagnostic.timeoutMs, 13_500);
    assert.equal(prepared.lease.feedDocumentId, "stable");
    const { first, moved } = prepared.instagramWindowTiming(prepared.lease);
    if (initial === "minimized") assert.ok(first.foundMinimizedAt);
    else assert.equal(first.initialState, "normal");
    assert.equal(moved.paintEnd - moved.paintStart, 300);
    assert.ok(moved.requestAt >= moved.paintStart);
    assert.ok(moved.confirmedAt >= moved.requestAt);
    assert.equal(prepared.structuredFeedFallback, null);
    assert.equal(chrome.createdWindowOptionsList.length, 2);
    assert.equal(chrome.createdWindowOptionsList[1].tabId, prepared.tab.id);
    assert.equal(chrome.focusedWindowId, 1);
    assert.equal(chrome.windowUpdates.some(update => update.focused), false);
    const runtime = createManagedCaptureWindowRuntime(chrome);
    assert.equal((await runtime.retainedFeed("instagram", "batch")).id, prepared.tab.id);
    assert.equal((await runtime.releaseSource("instagram", "batch")).released, true);
  });
}

function instagramStall() {
  return {
    before: { reason: "dialog", dialogDiagnostic: { category: "notifications" }, dialogOwnsFocus: true },
    notificationPrompt: "unverified",
    notificationDiagnostic: { phase: "prompt", clickAttempted: false, reason: "not_rendered",
      obstruction: { depth: 5, reason: "transparent" } },
    notificationTiming: { status: "observed", documentHidden: true, first: { phase: "after" } },
    notificationVisibility: { probes: 6, samples: 7, spanMs: 1461, first: "transparent", last: "transparent",
      comparison: "unchanged", opacity: "unchanged", clock: "unchanged",
      rendering: { documentClock: "unchanged", animationClock: "unchanged", opacityAnimation: "running", depth: 5,
        profile: { kind: "css_animation", properties: "mixed", path: "rise", effects: "single", duration: "up_to_500ms",
          delay: "none", direction: "normal", fill: "none", iterations: "single", rate: "unit", controls: "inside" } } },
  };
}

test("IG10 rejects partial, progressing, previously moved and unrelated prompts", () => {
  for (const change of [
    s => s.before.dialogOwnsFocus = false, s => s.before.dialogDiagnostic.category = "login",
    s => s.notificationDiagnostic.clickAttempted = true, s => s.notificationTiming.first.phase = "before",
    s => s.notificationTiming.moved = {}, s => s.notificationVisibility.samples--,
    s => s.notificationVisibility.rendering.documentClock = "moved",
    s => s.notificationVisibility.rendering.animationClock = "moved",
    s => s.notificationVisibility.rendering.profile.controls = "changed",
    s => s.notificationVisibility.rendering.profile.fill = "both",
  ]) {
    const s = instagramStall();
    change(s);
    assert.ok(!stalledPrompt(s));
  }
});

for (const fault of ["none", "deadline", "focus", "cancel", "document", "new_document", "user_restore", "late_focus"]) {
  test("IG10 one managed move, document pin and release · " + fault, async () => {
    const chrome = fakeChrome();
    normalFeedWindow(chrome, false);
    const prepared = await instagramRound(chrome, () => ({ state: "feed_ready", visualHydrationReady: true }));
    const managed = createManagedCaptureWindowRuntime(chrome);
    const original = prepared.lease;
    const selection = instagramStall();
    let listener, valid = true;
    const probes = [];
    chrome.windows.onFocusChanged = {
      addListener(fn) { listener = fn; },
      removeListener(fn) { assert.equal(listener, fn); listener = undefined; },
    };
    chrome.scripting.executeScript = async ({ target, args }) => {
      assert.deepEqual(target, { tabId: original.tabId, documentIds: ["private-doc"] });
      assert.equal(args[0], "private-id");
      probes.push(args[1]);
      if (fault === "focus" || (fault === "late_focus" && args[1] === "after")) listener(99);
      if (fault === "cancel") valid = false;
      if (fault === "user_restore") chrome.windowsById.get(original.windowId).state = "normal";
      return [{ frameId: 0, documentId: "private-doc", result: args[1] === "before" ? "ready" : "eligible" }];
    };
    prepared.renderBinding = { attempt: "private-id", documentId: "private-doc" };
    prepared.renderTrial = { valid: () => valid };
    const now = Date.now();
    const run = () => checkInstagramRendering({
      chrome, managed, prepared, allowed: () => true,
      pin: async tab => ({ ...original, windowId: tab.windowId, feedDocumentId:
        fault === "document" || (fault === "new_document" && tab.windowId !== original.windowId) ? "changed" : "private-doc" }),
      request: { captureLeaseId: "batch", instagramCommandStartMs: now,
        adapterGrant: { browserMs: 18000, deadlineMs: now + 18000 },
        adapterDelivery: { usedMs: 0, expiresAtMs: now + (fault === "deadline" ? 2800 : 18000) } },
      coverage: { instagramScrollSelection: selection, performedScrolls: 0 },
    });
    if (fault === "new_document") await assert.rejects(run(), { code: "visible_recovery_required" });
    else await run();
    const report = selection.notificationRenderPilot;
    const moved = ["none", "new_document", "late_focus"].includes(fault);
    assert.equal(report.moved, moved);
    assert.equal(chrome.createdWindowOptionsList.length, moved ? 2 : 1);
    assert.equal(listener, undefined);
    if (moved) {
      assert.deepEqual(chrome.createdWindowOptionsList[1], { tabId: original.tabId, type: "normal", focused: false, state: "minimized" });
      assert.equal(chrome.windowUpdates.at(-1).state, "minimized");
      assert.equal(await prepared.recoverInstagramPrompt(() => "private-doc"), null);
      assert.equal(chrome.createdWindowOptionsList.length, 2);
    }
    if (fault === "none") {
      assert.equal(report.status, "eligible");
      assert.deepEqual(probes, ["before", "after"]);
      assert.notEqual(prepared.lease.windowId, original.windowId);
    } else assert.notEqual(report.status, "eligible");
    if (fault.includes("focus")) assert.equal(report.status, "focus_changed");
    assert.doesNotMatch(JSON.stringify(report), /private|windowId|tabId|https/);
    assert.equal(chrome.windowUpdates.some(update => update.focused), false);
    assert.equal((await managed.releaseSource("instagram", "batch")).released, true);
    assert.equal((await chrome.tabs.get(11)).windowId, 1);
  });
}

test("Instagram keeps the original surface if the feed becomes ready at the move threshold", async () => {
  const chrome = fakeChrome();
  const prepared = await instagramRound(chrome, ms => ms < 1500 ? instagramShell()
    : { state: "feed_ready", visualHydrationReady: true });
  assert.equal(prepared.readiness.waitMs, 1500);
  assert.equal(chrome.createdWindowOptionsList.length, 1);
  await createManagedCaptureWindowRuntime(chrome).release("batch");
});

test("Instagram refuses a changed feed document after moving the tab", async () => {
  const chrome = fakeChrome();
  let pins = 0;
  await assert.rejects(instagramRound(chrome, instagramShell, () => String(++pins)), { code: "wrong_page" });
  assert.equal(pins, 2);
  assert.equal(chrome.createdWindowOptionsList.length, 2);
});

test("Instagram refuses a move when the original tab gains focus during pinning", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const surface = await runtime.prepare("instagram", { leaseId: "batch", windowIsolation: "per_source" });
  chrome.windowsById.get(surface.tab.windowId).tabs[0].status = "complete";
  const moved = await surface.recoverHiddenFeed(async tab => {
    chrome.focusedWindowId = tab.windowId;
    return "document";
  });
  assert.equal(moved, null);
  assert.equal(surface.lifecycleEvents.at(-1).detail.reason, "window_focused");
  assert.equal(chrome.createdWindowOptionsList.length, 1);
});

test("Instagram only moves a continuously hidden, verified empty shell", async () => {
  for (const patch of [
    { loadingIndicator: true }, { structuralCandidateCount: 1 }, { feedRootPresent: false },
    { instagramDOM: { ...instagramShell().instagramDOM, permalinkLinks: 1 } },
    { instagramDOM: { ...instagramShell().instagramDOM, focused: true } },
    { pageSample: { ...instagramShell().pageSample, notice: "login" } },
    { pageSample: null }, { pageSample: { ...instagramShell().pageSample, documentNavigation: { httpStatus: 403 } } },
  ]) {
    const chrome = fakeChrome();
    await instagramRound(chrome, ms => ms >= 4000 ? { state: "feed_ready", visualHydrationReady: true }
      : { ...instagramShell(), ...patch });
    assert.equal(chrome.createdWindowOptionsList.length, 1);
  }
  const chrome = fakeChrome();
  const prepared = await instagramRound(chrome, ms => ms >= 2750 ? { state: "feed_ready", visualHydrationReady: true }
    : ms === 1250 ? { ...instagramShell(), instagramDOM: { visibility: "visible" } } : instagramShell());
  assert.equal(chrome.createdWindowOptionsList.length, 1);
  assert.equal(prepared.readiness.waitMs, 2750);
});

for (const source of ["x", "instagram"]) {
  test(`Adaptive ${source} retains the same managed feed ahead of a newer user tab`, async () => {
    const chrome = fakeChrome();
    const first = await adaptiveRound(chrome, source, 1);
    assert.equal(first.ownership, "managed");
    const user = chrome.addTab(1, expectedFeedUrl(source), 999);
    user.lastAccessed = 9999;
    chrome.scripting = { executeScript: async ({ target }) => {
      assert.equal(target.tabId, first.tab.id);
      return [{ frameId: 0, result: true, documentId: "retained" }];
    } };
    const next = await adaptiveRound(chrome, source, 2);
    assert.equal(next.tab.id, first.tab.id);
    assert.equal(next.ownership, "managed");
    assert.equal(next.captureVisibilityMode, "managed_window_adaptive");
    assert.equal(next.lease.feedDocumentId, "retained");
    assert.equal(next.opened, false);
    assert.equal(next.openedTabDisposition, "close_after_session");
    assert.equal(next.lifecycleEvents[0].outcome, "managed_feed_retained");
    assert.equal(chrome.createdWindowOptionsList.length, 1);
    assert.equal(chrome.focusedWindowId, 1);
    await createManagedCaptureWindowRuntime(chrome).release("batch");
    await assert.rejects(chrome.tabs.get(first.tab.id), /No tab/);
    assert.equal((await chrome.tabs.get(user.id)).url, user.url);
  });
}

test("Adaptive X keeps managed ownership on the only available feed", async () => {
  const chrome = fakeChrome();
  const first = await adaptiveRound(chrome, "x", 1);
  chrome.scripting = { executeScript: async () => [{ frameId: 0, result: true, documentId: "same" }] };
  const second = await adaptiveRound(chrome, "x", 2);
  assert.equal(second.tab.id, first.tab.id);
  assert.equal(second.ownership, "managed");
  assert.equal(second.captureVisibilityMode, first.captureVisibilityMode);
  assert.equal(second.workingTabPreserved, true);
  assert.equal(second.opened, false);
});

test("Adaptive follow-up preserves a working tab even beside a transient tab", async () => {
  const chrome = fakeChrome();
  const user = chrome.addTab(1, expectedFeedUrl("x"), 999);
  const transient = chrome.addTab(1, expectedFeedUrl("instagram"), 998);
  await createManagedCaptureWindowRuntime(chrome).trackOpenedTab("instagram", transient.id, "batch");
  for (const round of [1, 2]) {
    const prepared = await adaptiveRound(chrome, "x", round);
    assert.equal(prepared.tab.id, user.id);
    assert.equal(prepared.ownership, "shared");
    assert.equal(prepared.openedTabDisposition, "preserve");
    assert.equal(prepared.captureVisibilityMode, "same_window");
  }
  assert.equal(chrome.createdWindowOptionsList.length, 0);
});

test("Adaptive follow-up never borrows a managed window from another lease", async () => {
  const chrome = fakeChrome();
  const first = await adaptiveRound(chrome, "x", 1);
  await assert.rejects(adaptiveRound(chrome, "x", 2, "other"), /No open, rendered/);
  assert.equal((await chrome.tabs.get(first.tab.id)).url, first.tab.url);
});

test("Adaptive follow-up refuses stale ownership without switching to the user's feed", async () => {
  for (const [change, code] of [
    [({ chrome, tab }) => { chrome.focusedWindowId = tab.windowId; }, "visible_recovery_required"],
    [({ chrome, tab }) => chrome.addTab(tab.windowId, "https://example.org/", 998), "visible_recovery_required"],
    [({ chrome }) => chrome.storage.local.remove(CAPTURE_SURFACE_LEDGER_STORAGE_KEY), "visible_recovery_required"],
    [({ chrome }) => chrome.storage.local.remove(CAPTURE_WINDOW_STORAGE_KEY), "visible_recovery_required"],
    [async ({ chrome }) => {
      const journal = await chrome.storage.local.get(CLEANUP_JOURNAL_KEY);
      journal[CLEANUP_JOURNAL_KEY][0].status = "isolated";
      await chrome.storage.local.set(journal);
    }, "visible_recovery_required"],
    [({ chrome }) => chrome.storage.session.clear(), "cleanup_pending"],
    [({ chrome, tab }) => chrome.windows.create({ tabId: tab.id, focused: false }), "cleanup_pending"],
    [({ chrome, tab }) => chrome.setPendingUrl(tab.id, "https://x.com/other"), "cleanup_pending"],
  ]) {
    const chrome = fakeChrome();
    const { tab } = await adaptiveRound(chrome, "x", 1);
    const user = chrome.addTab(1, expectedFeedUrl("x"), 999);
    user.lastAccessed = 9999;
    await change({ chrome, tab });
    await assert.rejects(adaptiveRound(chrome, "x", 2), { code });
    assert.deepEqual(chrome.removedTabIds, []);
    assert.deepEqual(chrome.removedWindowIds, []);
    assert.equal((await chrome.tabs.get(user.id)).url, user.url);
  }
});

test("Managed follow-up reports bounded binding reasons without touching a user feed", async () => {
  for (const [reason, change] of [
    ["tab_absent", (c, t) => c.windows.remove(t.windowId)],
    ["window_unavailable", c => { c.windows.get = async () => { throw Error("private marker"); }; }],
    ["window_shared", (c, t) => c.addTab(t.windowId, "https://example.org/private", 997)],
    ["window_focused", (c, t) => { c.focusedWindowId = t.windowId; }],
    ["tab_discarded", (c, t) => { c.windowsById.get(t.windowId).tabs[0].discarded = true; }],
    ["navigation_pending", (c, t) => c.setPendingUrl(t.id, t.url)],
    ["owner_mismatch", c => c.storage.local.remove(CAPTURE_WINDOW_STORAGE_KEY)],
    ["ledger_missing", c => c.storage.local.remove(CAPTURE_SURFACE_LEDGER_STORAGE_KEY)],
    ["journal_mismatch", async c => {
      const entries = await c.storage.local.get(CLEANUP_JOURNAL_KEY);
      entries[CLEANUP_JOURNAL_KEY][0].status = "isolated";
      await c.storage.local.set(entries);
    }],
  ]) {
    const chrome = fakeChrome();
    const { tab } = await adaptiveRound(chrome, "x", 1);
    const user = chrome.addTab(1, expectedFeedUrl("x"), 999);
    await change(chrome, tab);
    const removed = [...chrome.removedWindowIds];
    await assert.rejects(adaptiveRound(chrome, "x", 2), error => {
      const failure = serializeBridgeError(error);
      assert.equal(failure.code, "visible_recovery_required");
      assert.equal(failure.stage, "capture_visibility");
      assert.deepEqual(failure.details, {
        source: "x", reason: "managed_binding_changed", bindingPhase: "continuation", bindingReason: reason,
      });
      assert.doesNotMatch(JSON.stringify(failure), /private|https?:/);
      return true;
    });
    assert.deepEqual(chrome.removedWindowIds, removed);
    assert.deepEqual(chrome.removedTabIds, []);
    assert.equal((await chrome.tabs.get(user.id)).url, user.url);
  }
});

test("Background recovery reports lost isolation after a move", async () => {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const surface = await runtime.prepare("instagram", { leaseId: "batch", windowIsolation: "per_source" });
  chrome.windowsById.get(surface.tab.windowId).tabs[0].status = "complete";
  const create = chrome.windows.create.bind(chrome.windows);
  chrome.windows.create = async options => {
    const moved = await create(options);
    chrome.addTab(moved.id, "https://example.org/private", 998);
    return moved;
  };
  await assert.rejects(surface.recoverHiddenFeed(async () => "document"), {
    code: "visible_recovery_required",
    details: { source: "instagram", reason: "managed_binding_changed",
      bindingPhase: "background_recovery", bindingReason: "window_shared" },
  });
});

test("Adaptive follow-up rejects a document replaced during readiness", async () => {
  const chrome = fakeChrome();
  await adaptiveRound(chrome, "x", 1);
  let document = 0;
  chrome.scripting = { executeScript: async () => [{ frameId: 0, result: true, documentId: String(++document) }] };
  await assert.rejects(adaptiveRound(chrome, "x", 2), error => {
    assert.equal(error.code, "wrong_page");
    assert.equal(error.stage, "readiness");
    assert.deepEqual(Array.from(error.captureSurfaceLifecycle, e => e.outcome),
      ["managed_feed_retained", "preparation_failed"]);
    return true;
  });
  assert.equal(document, 2);
});

test("Adaptive navigation failure retains creation and existing evidence once and keeps the original error", async () => {
  const chrome = fakeChrome();
  const original = Object.assign(new Error("private marker"), { code: "tab_load_timeout" });
  const nested = { event: "reconciled", source: "instagram", outcome: "nested" };
  original.captureSurfaceLifecycle = [nested];
  await assert.rejects(adaptiveRound(chrome, "instagram", 1, "batch", {
    waitForTabComplete: async () => { throw original; },
  }), error => error === original);
  const events = original.captureSurfaceLifecycle;
  assert.equal(events.filter(e => e.event === "created").length, 1);
  assert.equal(events.filter(e => e === nested).length, 1);
  assert.equal(events.at(-1).detail.phase, "navigation");
  assert.equal(events.at(-1).detail.recovery, "not_attempted");
  assert.doesNotMatch(JSON.stringify(events), /private marker/);
  assert.deepEqual(chrome.removedTabIds, []);
});

// Chrome can initially return a normal, unfocused window even when asked
// to create it minimized. A different initial focus owner changes containment.
function normalFeedWindow(chrome, chromeFocused = true) {
  chrome.chromeFocused = chromeFocused;
  const create = chrome.windows.create;
  chrome.windows.create = async options => {
    const win = await create(options);
    if (options.tabId) return win;
    assert.equal(options.state, "minimized");
    chrome.windowsById.get(win.id).state = "normal";
    return { ...win, state: "normal", focused: false };
  };
}

for (const [context, original] of [["chrome", "normal"], ["external", "minimized"]]) {
  test("Adaptive recovers a hidden isolated feed with focus in " + context, async () => {
    const chrome = fakeChrome();
    normalFeedWindow(chrome, context === "chrome");
    let probes = 0;
    chrome.scripting = { executeScript: async () => [{ frameId: 0, result: true, documentId: "stable" }] };
    const prepared = await adaptiveRound(chrome, "linkedin", 1, "batch", {
      hiddenFeedNeedsRender, linkedInMoveProbe,
      bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { linkedin: "test" } }),
      waitForTabComplete: async id => {
        const { windowId } = await chrome.tabs.get(id);
        Object.assign(chrome.windowsById.get(windowId).tabs[0],
          { url: "https://www.linkedin.com/feed/foryou/", status: "complete" });
      },
      waitForSourceReady: async () => ++probes === 1 ? {
        state: "feed_not_visible", documentReadyState: "complete", feedRootPresent: true,
        selectorCandidateCount: 4, visibleSelectorCandidateCount: 0, windowVisibleSelectorCandidateCount: 0,
        pageContext: { end: { route: "feed_variant", documentNavigation: { route: "feed", httpStatus: 200 } } },
        layout: { samples: [{ layoutAncestors: { suppressed: { reason: "display_none" } } }] },
      } : { state: "feed_ready", visualHydrationReady: true },
    });
    assert.equal(probes, 2);
    assert.equal(prepared.lease.feedDocumentId, "stable");
    const move = prepared.lifecycleEvents.find(e => e.outcome === "hidden_feed_window_moved");
    assert.equal(move.detail.previousWindowState, original);
    assert.equal(chrome.createdWindowOptionsList.length, 2);
    assert.equal(chrome.focusedWindowId, 1);
    assert.equal(chrome.chromeFocused, context === "chrome");
    assert.equal(chrome.windowUpdates.some(update => update.focused), false);
    const runtime = createManagedCaptureWindowRuntime(chrome);
    assert.equal((await runtime.retainedFeed("linkedin", "batch")).id, prepared.tab.id);
    assert.equal((await runtime.releaseSource("linkedin", "batch")).released, true);
  });
}

test("normal recovery rechecks the tab after the document probe and records bounded decisions", async () => {
  for (const [reason, change] of [
    ["window_focused", (c, tab) => { c.focusedWindowId = tab.windowId; }],
    ["window_shared", (c, tab) => c.addTab(tab.windowId, "https://example.org/private", 303)],
    ["navigation_pending", (_, tab) => { tab.pendingUrl = "https://example.org/private"; }],
    ["route_changed", (_, tab) => { tab.url = "https://www.linkedin.com/in/private"; }],
    ["binding_changed", (c, tab) => { c.windowsById.get(tab.windowId).state = "maximized"; }],
    ["document_unverified", () => {}],
  ]) {
    const chrome = fakeChrome();
    normalFeedWindow(chrome);
    const runtime = createManagedCaptureWindowRuntime(chrome);
    const surface = await runtime.prepare("linkedin", {windowIsolation: "per_source", leaseId: "cold"});
    const tab = chrome.windowsById.get(surface.tab.windowId).tabs[0];
    Object.assign(tab, {url:"https://www.linkedin.com/feed/foryou/", status:"complete"});
    const result = await surface.recoverHiddenFeed(async () => {
      change(chrome, tab);
      return reason === "document_unverified" ? null : "private-document";
    });
    assert.equal(result, null);
    const event = surface.lifecycleEvents.at(-1);
    assert.equal(event.outcome, "hidden_feed_window_declined");
    assert.equal(event.detail.reason, reason);
    assert.doesNotMatch(JSON.stringify(event), /private|tabId|documentId|https?:/);
    assert.equal(chrome.createdWindowOptionsList.length, 1);
    assert.equal(await surface.recoverHiddenFeed(), null);
    assert.equal(surface.lifecycleEvents.at(-1).detail.reason, "already_attempted");
  }
});

test("a new top document after a normal feed move aborts before retrying readiness", async () => {
  const chrome = fakeChrome();
  normalFeedWindow(chrome);
  let documents = 0, checks = 0;
  chrome.scripting = { executeScript: async () => [{ frameId: 0, result: true, documentId: String(++documents) }] };
  await assert.rejects(adaptiveRound(chrome, "linkedin", 1, "batch", {
    hiddenFeedNeedsRender: () => true,
    bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { linkedin: "test" } }),
    waitForTabComplete: async id => {
      const { windowId } = await chrome.tabs.get(id);
      Object.assign(chrome.windowsById.get(windowId).tabs[0],
        { url: "https://www.linkedin.com/feed/foryou/", status: "complete" });
    },
    waitForSourceReady: async () => { checks++; return { state: "feed_not_visible" }; },
  }), { code: "wrong_page", stage: "readiness" });
  assert.equal(documents, 2);
  assert.equal(checks, 1);
  assert.equal(chrome.focusedWindowId, 1);
  const result = await createManagedCaptureWindowRuntime(chrome).releaseSource("linkedin", "batch");
  assert.equal(result.released, true);
});

async function runHiddenReplacement({ budget = 18000, permission = true, final = "feed_ready", enablePilot = false } = {}) {
  const chrome = fakeChrome();
  const checkedTabs = [];
  let checks = 0;
  const hidden = {
    state: "feed_not_visible", documentReadyState: "complete", loadingIndicator: false,
    feedRootPresent: true, selectorCandidateCount: 3, visibleStructuralCandidateCount: 0,
    visibleSelectorCandidateCount: 0, windowVisibleSelectorCandidateCount: 0,
    pageContext: { end: { route: "feed_variant", documentNavigation: { route: "feed", httpStatus: 200 } } },
    layout: { samples: [{ layoutAncestors: { suppressed: { reason: "display_none" } } }] },
  };
  chrome.scripting = { executeScript: async ({ target }) =>
    [{ frameId: 0, result: true, documentId: "doc-" + target.tabId }] };
  chrome.tabs.sendMessage = async (id, msg, opts) => {
    assert.equal(opts.documentId, "doc-" + id);
    return { ok: true, visible: false, resizeDispatched: msg.requestLayout,
      sample: { ...hidden, pageSample: hidden.pageContext.end } };
  };
  const promise = adaptiveRound(chrome, "linkedin", 1, "batch", {
    ...(enablePilot && { sourceDefinition: source => {
      const definition = sourceDefinition(source);
      return { ...definition, captureRecovery: { ...definition.captureRecovery, hiddenFeedReplacement: true } };
    } }),
    hiddenFeedNeedsRender, linkedInStallProbe: () => () => {}, setTimeout, clearTimeout,
    layoutDeadline: Date.now() + budget, delay: async () => {},
    sourceAccessGranted: async () => permission,
    sourceLabel: () => "LinkedIn", shouldUseInstagramStructuredFeedFallback: () => false,
    bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { linkedin: "test" } }),
    waitForTabComplete: async id => {
      const tab = await chrome.tabs.get(id);
      Object.assign(chrome.windowsById.get(tab.windowId).tabs[0],
        { url: "https://www.linkedin.com/feed/foryou/", status: "complete" });
    },
    waitForSourceReady: async (id, source, timeout) => {
      checkedTabs.push(id);
      checks++;
      if (checks === 1) return { ...hidden };
      if (checks === 2) return { ...hidden, earlyReturn: { reason: "persistent_hidden_feed" } };
      assert.ok(timeout > 0 && timeout <= budget - 2000);
      return { state: final, visualHydrationReady: true };
    },
  });
  return { chrome, promise, checkedTabs };
}

test("F7 keeps the original LinkedIn tab after move and resize fail, then uses ordinary cleanup", async () => {
  const { chrome, promise, checkedTabs } = await runHiddenReplacement();
  await assert.rejects(promise, error => {
    assert.equal(error.code, "source_readiness_failed");
    const readiness = error.details.readiness;
    assert.equal(readiness.linkedInReadiness.path, "moved");
    assert.equal(readiness.linkedInPaint.layoutEvidence.reason, "still_hidden");
    assert.equal(readiness.linkedInPaint.layoutEvidence.replies, 3);
    assert.equal(readiness.linkedInReadiness.replacement.outcome, "skipped");
    assert.equal(readiness.linkedInReadiness.replacement.reason, "disabled");
    return true;
  });
  assert.equal(checkedTabs.length, 2);
  assert.equal(checkedTabs[0], checkedTabs[1]);
  assert.deepEqual(chrome.removedTabIds, []);
  assert.equal(chrome.focusedWindowId, 1);
  const runtime = createManagedCaptureWindowRuntime(chrome);
  assert.equal((await runtime.retainedFeed("linkedin", "batch")).id, checkedTabs[0]);
  assert.equal((await runtime.releaseSource("linkedin", "batch")).released, true);
});

test("F7b opt-in fixture replaces only the pinned managed tab once, then retains the new document", async () => {
  const { chrome, promise } = await runHiddenReplacement({ enablePilot: true });
  const result = await promise;
  const evidence = result.readiness.linkedInReadiness.replacement;
  assert.equal(evidence.outcome, "ready");
  assert.equal(evidence.layout.reason, "still_hidden");
  assert.equal(evidence.layout.replies, 3);
  assert.equal(chrome.removedTabIds.length, 1);
  assert.notEqual(result.tab.id, chrome.removedTabIds[0]);
  assert.equal(result.lease.feedDocumentId, "doc-" + result.tab.id);
  assert.equal(chrome.focusedWindowId, 1);
  const runtime = createManagedCaptureWindowRuntime(chrome);
  assert.equal((await runtime.retainedFeed("linkedin", "batch")).id, result.tab.id);
  assert.equal((await runtime.releaseSource("linkedin", "batch")).released, true);
});

test("F7b declines insufficient budget or permission and never recycles a second failure", async () => {
  for (const args of [{ budget: 6000 }, { permission: false }, { final: "feed_not_visible" }]) {
    const { chrome, promise } = await runHiddenReplacement({ ...args, enablePilot: true });
    await assert.rejects(promise, error => {
      assert.equal(error.code, "source_readiness_failed");
      if (args.final) assert.equal(error.details.linkedInReplacement.outcome, "failed");
      else assert.equal(error.details.readiness.linkedInReadiness.replacement.outcome, "skipped");
      return true;
    });
    assert.equal(chrome.removedTabIds.length, args.final ? 1 : 0);
  }
});

test("F7b refuses focused, shared, changed or stale managed bindings", async () => {
  for (const change of [
    ({ chrome, tab }) => chrome.addTab(tab.windowId, "https://example.org/", 88),
    ({ chrome, tab }) => { chrome.focusedWindowId = tab.windowId; },
    ({ tab }) => { tab.pendingUrl = "https://www.linkedin.com/posts/example"; },
    () => {},
  ]) {
    const data = await isolatedLinkedIn();
    const moved = await data.surface.recoverHiddenFeed();
    change(data);
    const { runtime, chrome } = data;
    const release = (id, verify) => runtime.releaseHiddenLinkedIn("cold", id, verify);
    await release(moved.id + 1, assert.fail).catch(e => assert.equal(e.code, "cleanup_pending"));
    await release(moved.id, async () => {
      assert.equal(chrome.focusedWindowId, 1);
      assert.equal(chrome.windowsById.get(moved.windowId).tabs.length, 1);
      return false;
    }).catch(e => assert.equal(e.code, "cleanup_pending"));
    assert.equal(chrome.removedTabIds.length, 0);
    assert.ok(chrome.windowsById.has(moved.windowId));
  }
});

async function isolatedLinkedIn() {
  const chrome = fakeChrome();
  const runtime = createManagedCaptureWindowRuntime(chrome);
  const surface = await runtime.prepare("linkedin", { windowIsolation: "per_source", leaseId: "cold" });
  const tab = chrome.windowsById.get(surface.tab.windowId).tabs[0];
  tab.url = "https://www.linkedin.com/feed/foryou/";
  tab.status = "complete";
  return { chrome, runtime, surface, tab };
}

test("Adaptive failure reports the move and final hidden state before failure without repeating release", async t => {
  const chrome = fakeChrome();
  chrome.scripting = { executeScript: async () => [{ frameId: 0, result: true, documentId: "pinned" }] };
  const order = [], wire = [];
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    order.push("post");
    wire.push(...JSON.parse(options.body).events);
    return { ok: true };
  });
  const reporter = createCaptureSurfaceReporter({ bridgeHeaders: () => ({}) });
  const operation = createRetainedOperationFixture({
    ...reporter, assertEndpoint() {}, rememberBackgroundLease() {},
    claimCommand: async () => ({ id: "command", type: "collect_visible",
      payload: { browserAdapter: "aku-bridge", source: "linkedin", captureLeaseId: "batch" } }),
    commandGuard: { begin: () => true, finish: () => order.push("finish") },
    captureWithSourceTabRecovery: () => adaptiveRound(chrome, "linkedin", 1, "batch", {
      ...reporter, hiddenFeedNeedsRender, linkedInMoveProbe, sourceLabel: () => "LinkedIn",
      bridgeCapabilities: () => ({ runtimeRevision: "test", adapterVersions: { linkedin: "test" } }),
      shouldUseInstagramStructuredFeedFallback: () => false,
      waitForTabComplete: async id => {
        const tab = await chrome.tabs.get(id);
        Object.assign(chrome.windowsById.get(tab.windowId).tabs[0],
          { url: "https://www.linkedin.com/feed/foryou/?private=fixture", status: "complete" });
      },
      waitForSourceReady: async () => {
        checks++;
        return { state: "feed_not_visible", documentReadyState: "complete", feedRootPresent: true,
          selectorCandidateCount: 3, visibleSelectorCandidateCount: 0, windowVisibleSelectorCandidateCount: 0,
          pageContext: { end: { route: "feed_variant", documentNavigation: { route: "feed", httpStatus: 200 } } },
          layout: { samples: Array.from({ length: 3 }, () => ({
            layoutAncestors: { suppressed: { depth: 18, reason: "display_none" } },
          })) } };
      },
    }),
    serializeBridgeError,
    postBridgeResult: async (_endpoint, _token, _id, kind, payload) => {
      order.push(kind);
      assert.equal(payload.error.code, "source_readiness_failed");
      assert.equal(payload.error.details.readiness.state, "feed_not_visible");
    },
  });
  await assert.rejects(operation.dispatchRun({ endpoint: "http://fixture.invalid", token: "test", runId: "r" }),
    { code: "source_readiness_failed", stage: "readiness" });
  assert.equal(checks, 2);
  assert.equal(chrome.createdWindowOptionsList.length, 2);
  assert.deepEqual(order, ["post", "failure", "finish"]);
  assert.equal(wire.filter(e => e.event === "created").length, 1);
  const moves = wire.filter(e => e.outcome === "hidden_feed_window_moved");
  assert.equal(moves.length, 1);
  assert.equal(moves[0].detail.paintWaitRequestedMs, 300);
  assert.equal(moves[0].detail.windowStateAfterWait, "normal");
  assert.equal(moves[0].detail.minimizeRequested, true);
  assert.equal(wire.at(-1).outcome, "preparation_failed");
  assert.equal(wire.at(-1).detail.phase, "retry_readiness");
  assert.equal(wire.at(-1).detail.recovery, "moved");
  assert.equal(wire.at(-1).detail.surface.windowState, "minimized");
  assert.ok(wire.every(e => e.sessionId === "batch" && e.runId === "r" && e.source === "linkedin"));
  assert.doesNotMatch(JSON.stringify(wire), /private=fixture|documentId|https?:\/\//);
  assert.deepEqual(chrome.removedWindowIds, []);
  assert.equal(chrome.focusedWindowId, 1);
  const receipt = await createManagedCaptureWindowRuntime(chrome).releaseSource("linkedin", "batch");
  assert.equal(receipt.cleanup.pending, 0);
  assert.equal(chrome.removedWindowIds.length, 1);
});

test("a move returned minimized records no paint wait or extra minimize request", async () => {
  const { chrome, surface } = await isolatedLinkedIn();
  const create = chrome.windows.create;
  chrome.windows.create = async options => {
    const win = await create(options);
    chrome.windowsById.get(win.id).state = "minimized";
    return { ...win, state: "minimized" };
  };
  const count = chrome.windowUpdates.length;
  const moved = await surface.recoverHiddenFeed();
  assert.ok(moved);
  const event = surface.lifecycleEvents.find(e => e.outcome === "hidden_feed_window_moved");
  assert.equal(event.detail.returnedWindowState, "minimized");
  assert.equal(event.detail.paintWaitRequestedMs, 0);
  assert.equal(event.detail.windowStateAfterWait, "minimized");
  assert.equal(event.detail.minimizeRequested, false);
  assert.equal(chrome.windowUpdates.length, count);
  assert.equal(chrome.focusedWindowId, 1);
});

test("a hidden feed moves once without focus and its new lease survives follow-up and release", async () => {
  const { chrome, runtime, surface, tab } = await isolatedLinkedIn();
  const previous = tab.windowId;
  const moved = await surface.recoverHiddenFeed();
  assert.equal(moved.id, tab.id);
  assert.notEqual(moved.windowId, previous);
  assert.equal(chrome.windowsById.has(previous), false);
  assert.deepEqual(chrome.createdWindowOptions, { tabId: tab.id, focused: false, state: "minimized", type: "normal" });
  assert.equal(await surface.recoverHiddenFeed(), null);
  assert.equal(await runtime.retainedFeed("linkedin", "other"), null);
  assert.equal((await runtime.retainedFeed("linkedin", "cold")).id, tab.id);
  assert.equal((await surface.verifyFocus()).preserved, true);
  const rows = (await chrome.storage.local.get(CLEANUP_JOURNAL_KEY))[CLEANUP_JOURNAL_KEY];
  assert.equal(rows.find(r => r.tabId === tab.id).windowId, moved.windowId);
  assert.equal((await runtime.releaseSource("linkedin", "cold")).released, true);
  assert.equal(chrome.windowsById.has(moved.windowId), false);
  assert.equal(chrome.focusedWindowId, 1);
  assert.deepEqual(chrome.removedWindowIds, [moved.windowId]);
});

test("loading subframes allow the same isolated tab to be checked by the document guard", async () => {
  const { chrome, runtime, surface, tab } = await isolatedLinkedIn();
  tab.status = "loading";
  const create = chrome.windows.create;
  chrome.windows.create = async options => {
    const win = await create(options);
    delete win.tabs;
    return win;
  };
  assert.equal((await surface.recoverHiddenFeed()).id, tab.id);
  assert.equal((await runtime.retainedFeed("linkedin", "cold")).id, tab.id);
  tab.status = "complete";
  assert.equal((await runtime.retainedFeed("linkedin", "cold")).id, tab.id);
});

test("recovery does not move user-owned, navigated, focused, shared or stale tabs", async () => {
  for (const change of [
    ({chrome,tab}) => chrome.addTab(tab.windowId, "https://example.org/", 88),
    ({tab}) => { tab.url = "https://www.linkedin.com/in/profile/"; },
    ({tab}) => { tab.pendingUrl = "https://www.linkedin.com/posts/example"; },
    ({chrome,tab}) => { chrome.focusedWindowId = tab.windowId; },
    ({chrome,tab}) => { chrome.windowsById.get(tab.windowId).state = "normal"; },
    ({chrome}) => chrome.storage.session.clear(),
    ({runtime}) => runtime.releaseSource("linkedin", "cold"),
  ]) {
    const sample = await isolatedLinkedIn();
    await change(sample);
    assert.equal(await sample.surface.recoverHiddenFeed(), null);
    assert.equal(sample.chrome.createdWindowOptionsList.length, 1);
  }
  const runtime = createManagedCaptureWindowRuntime(fakeChrome());
  assert.equal((await runtime.prepare("linkedin", { leaseId: "shared" })).recoverHiddenFeed, null);
  assert.equal((await runtime.prepare("x", { leaseId: "shared", windowIsolation: "per_source" })).recoverHiddenFeed, null);
});

function fakeChrome() {
  const storage = {};
  const sessionStorage = {};
  // Generated identities stay unique within this browser session. Tests that
  // simulate a reused identity install it explicitly through addTab/storage.
  let lastCreatedWindowId = 1;
  let lastCreatedTabId = 11;
  const windows = new Map([[1, {
    id: 1,
    tabs: [{ id: 11, windowId: 1, active: true, url: "http://127.0.0.1:11122/" }],
  }]]);
  const tabs = new Map([[11, windows.get(1).tabs[0]]]);
  const activeByWindow = new Map([[1, 11]]);
  const state = {
    focusedWindowId: 1,
    chromeFocused: true,
    windowUpdates: [],
    afterTabUpdate: null,
    afterWindowUpdate: null,
    activeByWindow,
    createdWindowOptions: null,
    createdWindowOptionsList: [],
    windowsById: windows,
    removedWindowIds: [],
    removedTabIds: [],
    createdTabOptions: [],
    focusManagedWindowOnTabActivation: false,
    failFocusRestore: false,
    beforeWindowRemove: null,
    beforeTabRemove: null,
    addTab(windowId, url, id) {
      const tab = { id, windowId, active: false, url };
      tabs.set(id, tab);
      windows.get(windowId).tabs.push(tab);
      return tab;
    },
    setPendingUrl(tabId, pendingUrl) {
      const tab = tabs.get(tabId);
      if (tab) tab.pendingUrl = pendingUrl;
    },
    runtime: { getURL: (path) => `chrome-extension://test-bridge/${path}` },
    storage: { session: {
      async get(key) { return { [key]: sessionStorage[key] }; },
      async set(value) { Object.assign(sessionStorage, value); },
      async clear() { for (const key of Object.keys(sessionStorage)) delete sessionStorage[key]; },
    }, local: {
      async get(key) { return { [key]: storage[key] }; },
      async set(value) { Object.assign(storage, value); },
      async remove(key) { delete storage[key]; },
    } },
    windows: {
      async getLastFocused() { return { id: state.focusedWindowId, focused: state.chromeFocused }; },
      async get(id, { populate } = {}) {
        const window = windows.get(id);
        if (!window) throw new Error("No window");
        return { ...window, ...(populate ? { tabs: [...window.tabs] } : {}), focused: state.chromeFocused && state.focusedWindowId === id };
      },
      async create(options) {
        if (options.focused !== false) backgroundFocusViolations += 1;
        state.createdWindowOptions = options;
        state.createdWindowOptionsList.push({ ...options });
        const windowId = lastCreatedWindowId = Math.max(lastCreatedWindowId, ...windows.keys()) + 1;
        if (Number.isInteger(options.tabId)) {
          const tab = tabs.get(options.tabId);
          assert.equal(windows.get(tab.windowId).tabs.length, 1);
          windows.delete(tab.windowId);
          activeByWindow.delete(tab.windowId);
          tab.windowId = windowId;
          activeByWindow.set(windowId, tab.id);
          windows.set(windowId, { id: windowId, tabs: [tab], state: "normal" });
          return { id: windowId, state: "normal", focused: false, tabs: [{ ...tab }] };
        }
        const tabId = lastCreatedTabId = Math.max(lastCreatedTabId, ...tabs.keys()) + 10;
        const tab = { id: tabId, windowId, active: true, url: options.url };
        tabs.set(tab.id, tab);
        activeByWindow.set(windowId, tab.id);
        windows.set(windowId, { id: windowId, tabs: [tab], state: options.state ?? "normal" });
        if (state.focusOnCreate) {
          state.focusedWindowId = windowId;
          state.chromeFocused = true;
          windows.get(windowId).state = "normal";
        }
        return { id: windowId, tabs: [tab] };
      },
      async update(id, options) {
        if (options.focused === true && !state.allowFocusedWrites) backgroundFocusViolations += 1;
        state.windowUpdates.push({ id, ...options });
        if (options.state && !state.failMinimize) windows.get(id).state = options.state;
        if (options.state === "minimized" && !state.failMinimize && state.focusedWindowId === id) state.chromeFocused = false;
        if (options.focused && state.failFocusRestore) throw new Error("Focus restore blocked");
        if (options.focused) state.focusedWindowId = id;
        if (options.focused) state.chromeFocused = true;
        if (state.afterWindowUpdate) state.afterWindowUpdate();
        return { id };
      },
      async remove(id) {
        const window = windows.get(id);
        if (!window) throw new Error("No window");
        if (state.beforeWindowRemove) await state.beforeWindowRemove(id);
        state.removedWindowIds.push(id);
        for (const tab of window.tabs) tabs.delete(tab.id);
        windows.delete(id);
        activeByWindow.delete(id);
      },
    },
    tabs: {
      async get(id) {
        const tab = tabs.get(id);
        if (!tab) throw new Error("No tab");
        return { ...tab, active: activeByWindow.get(tab.windowId) === id };
      },
      async query({ active, windowId }) {
        if (!active) return [...tabs.values()].map(tab => ({ ...tab }));
        const id = activeByWindow.get(windowId);
        return id ? [{ ...tabs.get(id), active: true }] : [];
      },
      async update(id, options) {
        const tab = tabs.get(id);
        if (typeof options.url === "string") tab.url = options.url;
        if (options.active) {
          activeByWindow.set(tab.windowId, id);
          if (state.focusManagedWindowOnTabActivation) {
            state.focusedWindowId = tab.windowId;
            state.chromeFocused = true;
            windows.get(tab.windowId).state = "normal";
          }
        }
        if (state.afterTabUpdate) state.afterTabUpdate();
        return {
          ...tab,
          active: activeByWindow.get(tab.windowId) === id,
        };
      },
      async create(options) {
        state.createdTabOptions.push({ ...options });
        const id = lastCreatedTabId = Math.max(lastCreatedTabId, ...tabs.keys()) + 1;
        const tab = state.addTab(options.windowId, options.url, id);
        if (options.active) activeByWindow.set(options.windowId, id);
        return { ...tab, active: options.active === true };
      },
      async remove(ids) {
        const removeIds = Array.isArray(ids) ? ids : [ids];
        if (state.beforeTabRemove) await state.beforeTabRemove(removeIds);
        for (const id of removeIds) {
          const tab = tabs.get(id);
          if (!tab) continue;
          state.removedTabIds.push(id);
          tabs.delete(id);
          const window = windows.get(tab.windowId);
          window.tabs = window.tabs.filter((candidate) => candidate.id !== id);
        }
      },
    },
  };
  return state;
}
