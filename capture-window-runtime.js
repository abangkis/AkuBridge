import {
  expectedFeedUrl,
  isBridgeOwnedFeedUrl,
  isCanonicalFeedUrl,
} from "./source-tab-policy.js";
import { sourceDefinition, sourceIds } from "./source-catalog.js";
import { focusPolicyEvidence } from "./capture-surface-telemetry.js";
import { createSurfaceCleanupJournal } from "./surface-cleanup-journal.js";
import { instagramWindowTiming } from "./diagnostics/instagram-window-timing.js";

export const CAPTURE_WINDOW_STORAGE_KEY = "akuBridgeManagedCaptureWindowV1";
export const CAPTURE_SURFACE_LEDGER_STORAGE_KEY = "akuBridgeManagedCaptureSurfaceLedgerV2";
const MAX_LEDGER_RECEIPTS = 100;
const FOCUS_SETTLE_CHECKS = 2;
const FOCUS_SETTLE_INTERVAL_MS = 50;
const CAPTURE_WINDOW_RUNTIME_REVISION = "managed-window-lease-reuse-v2";
const MANAGED_WINDOW_PLACEHOLDER_PATH = "capture-placeholder.html";

export function captureWindowPolicyDescriptor() {
  return Object.freeze({ revision: "surface-lifecycle-terminal-isolation-v3", cleanupSchema: "aku.surface-cleanup.v1" });
}

export function createManagedCaptureWindowRuntime(chromeApi, run = operation => operation()) {
  const runtime = createUnserializedManagedCaptureWindowRuntime(chromeApi);
  const cleanup = createSurfaceCleanupJournal(chromeApi);
  // One-shot observations must not displace retained feed bindings or be
  // selected as reader windows. Their owner releases only the original tab.
  const observations = new Set();
  let operationTail = Promise.resolve();
  const enqueue = (operation) => {
    const result = operationTail.then(operation, operation);
    operationTail = result.catch(() => undefined);
    return result;
  };
  const serialize = (operation, scope = { kind: "surface" }) => run(() => enqueue(operation), scope);
  const releaseLease = leaseId => cleanup.release(leaseId, null, () => runtime.release(leaseId));
  // Both window layouts record managed feeds. A continuation with a recorded
  // owner must never fall through to URL-based selection if that owner changed.
  async function resolveManagedFeed(source, leaseId, { expectedTabId, continuation = false, minimizedOnly = false } = {}) {
    if (!leaseId) return null;
    const state = await loadState(chromeApi);
    const ledger = await loadLedger(chromeApi);
    const surfaces = managedSurfaces(state).filter(s => Number.isInteger(s.bindings[source]));
    const records = ledger.surfaces.filter(s => s.kind === "managed_window" &&
      s.leaseId === leaseId && Number.isInteger(s.bindings[source]));
    const claimed = state.leaseId === leaseId && surfaces.length > 0;
    if (!claimed && !records.length) return null;

    const surface = surfaces[0];
    const tabId = surface?.bindings[source];
    const saved = records[0];
    const refuse = bindingReason => {
      if (!continuation) return null;
      throw visibilityError("The managed feed could not be verified for the next round.",
        { source, reason: "managed_binding_changed", bindingPhase: "continuation", bindingReason });
    };
    if (!claimed || !state.ownedByBridge) return refuse("owner_mismatch");
    if (surfaces.length !== 1) return refuse("ambiguous_surface");
    if (records.length !== 1) return refuse(records.length ? "ambiguous_ledger" : "ledger_missing");
    if (saved.windowId !== surface.windowId || saved.bindings[source] !== tabId) return refuse("ledger_mismatch");
    if (saved.isolation !== (state.sourceWindows[source] ? "per_source" : "shared")) return refuse("isolation_mismatch");
    if (expectedTabId !== undefined && expectedTabId !== tabId) return refuse("tab_mismatch");
    const binding = { windowId: surface.windowId, tabId };
    let absent = false;
    if (!await cleanup.assertReady(source, leaseId, binding, () => { absent = true; })) {
      return refuse(absent ? "tab_absent" : "journal_mismatch");
    }
    const current = await inspectIsolatedFeed(chromeApi, source, binding);
    if (current.reason) return refuse(current.reason);
    if (minimizedOnly && current.state !== "minimized") return refuse("window_state");
    return current.tab;
  }
  return Object.freeze({
    assertReloadReady: () => enqueue(() => cleanup.assertReloadReady()),
    // The coordinator still blocks ordinary admission during recovery. Use
    // the same serialized journal and ownership checks as normal cleanup.
    reconcileInterrupted: (leaseId, sameOwner) => enqueue(async () => {
      if (!leaseId || !sameOwner()) return null;
      const state = await loadState(chromeApi);
      if (state.leaseId && state.leaseId !== leaseId) return null;
      if (!sameOwner()) return null;
      return releaseLease(leaseId);
    }),
    journalStatus: () => serialize(() => cleanup.maintenanceStatus()),
    releaseHiddenLinkedIn: (leaseId, tabId, verify) => serialize(async () => {
      if (!leaseId || !Number.isInteger(tabId)) return null;
      const source = "linkedin";
      const current = await resolveManagedFeed(source, leaseId, { expectedTabId: tabId });
      if (!current || !await verify(current)) return null;
      return cleanup.release(leaseId, source, () => runtime.releaseSource(source, leaseId, {
        retainWindow: false, hiddenFeed: { tabId, windowId: current.windowId, verify },
      }));
    }),
    withManagedFeed: (source, leaseId, tabId, operation, { minimizedOnly = false } = {}) => serialize(async () => {
      if (!leaseId || !Number.isInteger(tabId)) return null;
      const tab = await resolveManagedFeed(source, leaseId, { expectedTabId: tabId, minimizedOnly });
      return tab ? operation(tab) : null;
    }),
    journalPreview: () => serialize(() => cleanup.maintenancePreview()),
    archiveJournal: token => serialize(() => cleanup.archiveClosed(token)),
    prepare: (...args) => serialize(async () => {
      await cleanup.assertReady(args[0], args[1]?.leaseId);
      const result = await runtime.prepare(...args);
      await cleanup.capture();
      if (result.recoverHiddenFeed) {
        const recover = result.recoverHiddenFeed;
        result.recoverHiddenFeed = (pinDocument, observePaint, canMove) =>
          serialize(() => recover(cleanup, pinDocument, observePaint, canMove));
      }
      return result;
    }),
    retainedFeed: (source, leaseId) => serialize(() =>
      resolveManagedFeed(source, leaseId, { continuation: true })),
    reconcile: (...args) => serialize(async () => { await cleanup.assertReady(); return runtime.reconcile(...args); }),
    trackOpenedTab: (...args) => serialize(async () => {
      await cleanup.assertReady(args[0], args[2]);
      const result = await runtime.trackOpenedTab(...args);
      await cleanup.capture();
      return result;
    }),
    isTrackedTab: (...args) => serialize(() => runtime.isTrackedTab(...args)),
    isObservationWindow: id => observations.has(id),
    openObservation: (url, stopped) => serialize(async () => {
      if (stopped()) return null;
      const window = await createBackgroundWindow(chromeApi, url);
      if (Number.isInteger(window?.id)) observations.add(window.id);
      return { window, release: () => observations.delete(window?.id) };
    }),
    windowIds: (...args) => serialize(async () => [
      ...await runtime.windowIds(...args), ...observations,
    ]),
    closeBackgroundTabsForHandoff: (...args) => serialize(async () => {
      await cleanup.assertReady();
      const result = await runtime.closeBackgroundTabsForHandoff(...args);
      await cleanup.assertReady();
      return result;
    }),
    releaseSource: (source, leaseId, options) => serialize(() => cleanup.release(leaseId, source,
      () => runtime.releaseSource(source, leaseId, options)), { kind: "cleanup", leaseId }),
    release: leaseId => serialize(() => releaseLease(leaseId), { kind: "cleanup", leaseId }),
  });
}

function createUnserializedManagedCaptureWindowRuntime(chromeApi) {
  return Object.freeze({
    async prepare(
      source,
      { openIfMissing = true, leaseId = null, windowIsolation = "shared", freshUntil = null } = {},
    ) {
      const focusSnapshot = await captureWorkingFocus(chromeApi);
      focusSnapshot.source = source;
      const state = await loadState(chromeApi);
      const isolation = normalizeWindowIsolation(windowIsolation);
      const reconciliationEvents = await reconcileLedger(
        chromeApi,
        state,
        normalizeLeaseId(leaseId),
      );
      if (freshUntil !== null && (Date.now() >= freshUntil || state.sourceWindows[source] ||
          Number.isInteger(state.tabs[source]) || Number.isInteger(state.transientTabs[source]))) {
        throw visibilityError("Replacement feed unavailable.", { source, reason: "replacement_blocked" });
      }
      let binding = await validateBinding(chromeApi, state, source, isolation, focusSnapshot);
      let opened = false;
      let reset = binding?.reset === true;

      if (!binding) {
        if (!openIfMissing) {
          throw visibilityError(
            `Quiet capture has no managed ${source} feed tab and opening one is disabled.`,
            { source, reason: "managed_tab_missing" },
          );
        }
        if (freshUntil !== null && Date.now() >= freshUntil) {
          throw visibilityError("Replacement feed expired.", { source, reason: "replacement_expired" });
        }
        binding = await createBinding(chromeApi, state, source, isolation, focusSnapshot);
        opened = true;
        reset = false;
      }

      const claimedState = normalizeManagedCaptureState(binding.state ?? state);
      if (isolation === "per_source") {
        claimedState.sourceWindows[source] = {
          windowId: binding.windowId,
          tabId: binding.tabId,
        };
      } else {
        claimedState.windowId = binding.windowId;
        claimedState.tabs[source] = binding.tabId;
      }
      claimedState.ownedByBridge = true;
      claimedState.leaseId = normalizeLeaseId(leaseId);
      await saveState(chromeApi, claimedState);
      await recordLedgerSurface(chromeApi, {
        windowId: binding.windowId,
        isolation,
        bindings: isolation === "per_source"
          ? { [source]: binding.tabId }
          : claimedState.tabs,
        placeholderTabId: isolation === "shared" ? claimedState.placeholderTabId : null,
        leaseId: claimedState.leaseId,
        created: opened,
      });

      let focusOutcome;
      try {
        if (isolation === "shared" && Number.isInteger(claimedState.placeholderTabId) &&
            claimedState.placeholderTabId !== binding.tabId) {
          await removeManagedPlaceholder(
            chromeApi,
            binding.windowId,
            claimedState.placeholderTabId,
          );
          claimedState.placeholderTabId = null;
          await saveState(chromeApi, claimedState);
          await recordLedgerSurface(chromeApi, {
            windowId: binding.windowId,
            isolation,
            bindings: claimedState.tabs,
            placeholderTabId: null,
            leaseId: claimedState.leaseId,
          });
        }
        const current = await chromeApi.tabs.get(binding.tabId);
        if (current.active !== true) await chromeApi.tabs.update(binding.tabId, { active: true });
        focusOutcome = await requirePreservedFocus(chromeApi, focusSnapshot, binding.windowId, {
          source,
          reason: "managed_window_took_focus",
          phase: "prepare",
        }, binding.instagramTiming);
      } catch (error) {
        if (opened) {
          try {
            const cleanup = await this.releaseSource(source, claimedState.leaseId, {
              retainWindow: false,
            });
            focusSnapshot.events.push(...(cleanup.events ?? []));
          } catch (cleanupError) {
            focusSnapshot.events.push(lifecycleEvent("release_requested", source, {
              outcome: "prepare_cleanup_failed",
              reason: String(cleanupError?.message ?? cleanupError).slice(0, 200),
            }));
          }
        }
        error.captureSurfaceLifecycle = [...focusSnapshot.events];
        throw error;
      }
      const lifecycleEvents = [
        ...focusSnapshot.events,
        ...reconciliationEvents,
        lifecycleEvent(opened ? "created" : "reused", source, {
          ...(binding.creationEvidence ?? {}),
          isolation,
          windowReused: binding.windowReused === true,
          reset,
          focusIntervention: focusOutcome.changed === true,
          focusRestored: focusOutcome.restored === true,
          focusContext: focusSnapshot.kind,
          focusContained: focusOutcome.contained ?? null,
          containmentApplied: focusOutcome.containmentApplied === true,
        }),
      ];
      focusSnapshot.events = lifecycleEvents;

      let foregroundGrantUsed = false;
      let renderAttempted = false;
      return {
        tab: await chromeApi.tabs.get(binding.tabId),
        opened,
        reset,
        focusSnapshot,
        lifecycleEvents,
        ...(binding.instagramTiming && { instagramWindowTiming: binding.instagramTiming.read }),
        recoverHiddenFeed: opened && isolation === "per_source" &&
          sourceDefinition(source)?.captureRecovery?.hiddenFeed === "move_isolated_once" ? async (cleanup, pinDocument, observePaint, canMove) => {
          const decline = (reason, state) => {
            lifecycleEvents.push(lifecycleEvent("reconciled", source, {
              outcome: "hidden_feed_window_declined", reason, previousWindowState: diagnosticWindowState(state),
            }));
            return null;
          };
          if (renderAttempted) return decline("already_attempted");
          renderAttempted = true;
          const allowNormal = binding.createdUnfocusedNormal && !focusOutcome.changed && focusSnapshot.kind === "chrome";
          const verify = pinDocument && (async tab => {
            try { return await pinDocument(tab); }
            catch (error) {
              decline("document_unverified", "normal");
              throw error;
            }
          });
          const moved = await moveHiddenFeed(chromeApi, cleanup, source, leaseId, binding, allowNormal && !canMove, verify, observePaint, canMove);
          if (moved.reason) return decline(moved.reason, moved.state);
          lifecycleEvents.push(lifecycleEvent("reused", source, {
            outcome: "hidden_feed_window_moved", isolation, previousWindowState: moved.previousState, requestedWindowState: "minimized",
            requestedWindowFocused: false, returnedWindowState: diagnosticWindowState(moved.state),
            returnedWindowFocused: moved.focused,
            paintWaitRequestedMs: moved.paintWaitRequestedMs,
            windowStateAfterWait: diagnosticWindowState(moved.stateAfterWait),
            minimizeRequested: moved.minimizeRequested,
          }));
          await requirePreservedFocus(chromeApi, focusSnapshot, binding.windowId, {
            source, phase: "hidden_feed_window_moved", reason: "managed_window_took_focus",
          }, binding.instagramTiming);
          return moved.tab;
        } : null,
        openTargetTab: (url) => openManagedTargetTab(
          chromeApi,
          url,
          focusSnapshot,
          binding.windowId,
          source,
          lifecycleEvents,
        ),
        showForeground: async ({ userAuthorized = false } = {}) => {
          if (!userAuthorized || foregroundGrantUsed) {
            throw visibilityError("Foreground capture requires a fresh explicit user action.", { source, reason: "foreground_not_authorized" });
          }
          foregroundGrantUsed = true;
          lifecycleEvents.push(lifecycleEvent("focus_intervention", source, {
            phase: "foreground_authorized", focusPolicyMode: "explicit_user_foreground",
            focusedWriteAttempted: true, restorationSuppressed: false, userAuthorized: true,
          }));
          const result = await chromeApi.windows.update(binding.windowId, { state: "normal", focused: true });
          return result;
        },
        verifyFocus: () => preserveWorkingFocus(
          chromeApi,
          focusSnapshot,
          binding.windowId,
          binding.instagramTiming,
        ),
        requireFocus: async (phase) => {
          const outcome = await requirePreservedFocus(
            chromeApi,
            focusSnapshot,
            binding.windowId,
            { source, reason: "managed_window_took_focus", phase },
            binding.instagramTiming,
          );
          return outcome;
        },
      };
    },
    async reconcile() {
      const state = await loadState(chromeApi);
      return { events: await reconcileLedger(chromeApi, state) };
    },
    async trackOpenedTab(source, tabId, leaseId) {
      if (!Number.isInteger(tabId) || !sourceIds().includes(source)) {
        throw visibilityError("Bridge-created source tab tracking received an invalid binding.", {
          source,
          reason: "transient_tab_invalid",
        });
      }
      const tab = await chromeApi.tabs.get(tabId);
      if (!isCanonicalFeedUrl(tab.url, source)) {
        throw visibilityError("Bridge-created source tab left its canonical feed before tracking.", {
          source,
          reason: "transient_tab_wrong_page",
        });
      }
      const state = await loadState(chromeApi);
      const requestedLeaseId = normalizeLeaseId(leaseId);
      if (state.leaseId && state.leaseId !== requestedLeaseId) {
        throw visibilityError("A different capture lease already owns the transient source tabs.", {
          source,
          reason: "transient_tab_lease_conflict",
        });
      }
      state.transientTabs[source] = tabId;
      state.ownedByBridge = true;
      state.leaseId = requestedLeaseId;
      await saveState(chromeApi, state);
      await recordLedgerSurface(chromeApi, {
        surfaceId: `transient-tab:${tabId}`,
        windowId: tab.windowId,
        kind: "transient_tab",
        isolation: "shared",
        bindings: { [source]: tabId },
        leaseId: requestedLeaseId,
        created: true,
      });
      return { tracked: true, source };
    },
    async isTrackedTab(source, tabId, leaseId) {
      const state = await loadState(chromeApi);
      return state.leaseId === normalizeLeaseId(leaseId) &&
        state.transientTabs[source] === tabId;
    },
    async windowIds({ includeTransient = true } = {}) {
      const state = await loadState(chromeApi);
      const ids = new Set(managedSurfaces(state).map((surface) => surface.windowId));
      if (!includeTransient) return [...ids];
      for (const tabId of Object.values(state.transientTabs)) {
        try {
          const tab = await chromeApi.tabs.get(tabId);
          if (Number.isInteger(tab?.windowId)) ids.add(tab.windowId);
        } catch {
          // Stale transient bindings are reconciled by the normal release path.
        }
      }
      return [...ids];
    },
    async closeBackgroundTabsForHandoff(hostTabId) {
      const stored = await chromeApi.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY);
      if (stored[CAPTURE_WINDOW_STORAGE_KEY]?.ownedByBridge !== true) {
        return { closedTabs: 0, preservedTabs: 0, skippedSurfaces: 0 };
      }
      const state = await loadState(chromeApi);
      if (!state.ownedByBridge) {
        return { closedTabs: 0, preservedTabs: 0, skippedSurfaces: 0 };
      }

      let closedTabs = 0;
      let preservedTabs = 0;
      let skippedSurfaces = 0;
      for (const surface of managedSurfaces(state)) {
        const initialWindow = await getHandoffWindow(chromeApi, surface.windowId);
        if (!isHandoffWindowQuiescent(initialWindow)) {
          skippedSurfaces += 1;
          preservedTabs += Object.keys(surface.bindings).length +
            (Number.isInteger(surface.placeholderTabId) ? 1 : 0);
          continue;
        }

        const candidates = sourceIds().flatMap((source) => {
          const tabId = surface.bindings[source];
          if (!Number.isInteger(tabId) || tabId === hostTabId) return [];
          const tab = initialWindow.tabs?.find((candidate) => candidate.id === tabId);
          return tab && isHandoffFeedTab(tab, source) ? [{ source, tabId }] : [];
        });
        const candidateIds = new Set(candidates.map(({ tabId }) => tabId));
        const placeholder = Number.isInteger(surface.placeholderTabId) &&
          surface.placeholderTabId !== hostTabId
          ? managedPlaceholderInWindow(chromeApi, initialWindow, surface.placeholderTabId)
          : null;
        preservedTabs += Object.keys(surface.bindings).filter((source) => {
          const tabId = surface.bindings[source];
          return Number.isInteger(tabId) && tabId !== hostTabId && !candidateIds.has(tabId);
        }).length;
        if (Number.isInteger(surface.placeholderTabId) &&
            surface.placeholderTabId !== hostTabId && !placeholder) preservedTabs += 1;

        let windowBecameUnsafe = false;
        for (const candidate of candidates) {
          const currentWindow = await getHandoffWindow(chromeApi, surface.windowId);
          if (!isHandoffWindowQuiescent(currentWindow)) {
            skippedSurfaces += 1;
            preservedTabs += candidates.filter(({ source, tabId }) =>
              state.tabs[source] === tabId || state.sourceWindows[source]?.tabId === tabId,
            ).length + (placeholder && state.placeholderTabId === placeholder.id ? 1 : 0);
            windowBecameUnsafe = true;
            break;
          }
          const currentTab = await getHandoffTab(chromeApi, candidate.tabId);
          if (!currentTab || currentTab.windowId !== surface.windowId ||
              !isHandoffFeedTab(currentTab, candidate.source) ||
              (currentWindow.tabs ?? []).every((tab) => tab.id !== candidate.tabId ||
                !isHandoffFeedTab(tab, candidate.source))) {
            preservedTabs += 1;
            continue;
          }
          // Chrome has no conditional close operation. Re-read both the exact
          // tab and its minimized, unfocused window immediately before removal.
          await chromeApi.tabs.remove(candidate.tabId);
          closedTabs += 1;
          if (state.tabs[candidate.source] === candidate.tabId) delete state.tabs[candidate.source];
          if (state.sourceWindows[candidate.source]?.tabId === candidate.tabId) {
            delete state.sourceWindows[candidate.source];
          }
          await recordLedgerRelease(
            chromeApi, surface.windowId, candidate.source,
            "capture_host_handoff_tab_closed", candidate.tabId,
          );
          await persistRemainingState(chromeApi, state);
        }

        if (!placeholder || windowBecameUnsafe) continue;
        const currentWindow = await getHandoffWindow(chromeApi, surface.windowId);
        const currentPlaceholder = isHandoffWindowQuiescent(currentWindow)
          ? managedPlaceholderInWindow(chromeApi, currentWindow, placeholder.id)
          : null;
        if (!currentPlaceholder) {
          skippedSurfaces += 1;
          continue;
        }
        await chromeApi.tabs.remove(currentPlaceholder.id);
        closedTabs += 1;
        if (state.placeholderTabId === currentPlaceholder.id) state.placeholderTabId = null;
        await clearLedgerPlaceholder(
          chromeApi, surface.windowId, currentPlaceholder.id,
        );
        await persistRemainingState(chromeApi, state);
      }
      return { closedTabs, preservedTabs, skippedSurfaces };
    },
    async releaseSource(source, leaseId, { retainWindow = true, hiddenFeed = null } = {}) {
      if (!sourceIds().includes(source)) {
        return { released: false, reason: "unknown_source" };
      }
      const state = await loadState(chromeApi);
      const requestedLeaseId = normalizeLeaseId(leaseId);
      if (state.leaseId && state.leaseId !== requestedLeaseId) {
        return { released: false, reason: "lease_mismatch", runtimeLeaseMatches: false };
      }
      if (hiddenFeed && (!requestedLeaseId || state.leaseId !== requestedLeaseId ||
          state.sourceWindows[source]?.tabId !== hiddenFeed.tabId ||
          state.sourceWindows[source]?.windowId !== hiddenFeed.windowId ||
          Number.isInteger(state.transientTabs[source]))) return { released: false, reason: "binding_changed" };
      const transientTabId = state.transientTabs[source];
      if (Number.isInteger(transientTabId)) {
        let transientTab = null;
        try {
          transientTab = await chromeApi.tabs.get(transientTabId);
        } catch {
          // The tab was already closed by Chrome or by the user.
        }
        delete state.transientTabs[source];
        await persistRemainingState(chromeApi, state);
        const stillBridgeOwned = Boolean(
          transientTab && isBridgeOwnedFeedUrl(transientTab.url, source),
        );
        if (stillBridgeOwned) {
          await chromeApi.tabs.remove(transientTabId);
        }
        const outcome = stillBridgeOwned
          ? "owned_transient_tab_closed"
          : transientTab
            ? "transient_tab_adopted_by_user"
            : "transient_tab_already_closed";
        const events = [];
        if (transientTab && !stillBridgeOwned) {
          events.push(lifecycleEvent("preserved_user_owned", source, {
            outcome,
            preservedUserTabs: 1,
          }));
        }
        events.push(lifecycleEvent("released", source, {
          outcome,
          closedTabs: stillBridgeOwned ? 1 : 0,
          preservedUserTabs: transientTab && !stillBridgeOwned ? 1 : 0,
        }));
        await recordLedgerRelease(
          chromeApi,
          transientTab?.windowId ?? null,
          source,
          outcome,
          transientTabId,
        );
        return {
          released: stillBridgeOwned,
          mode: outcome,
          closedTabs: stillBridgeOwned ? 1 : 0,
          preservedUserTabs: transientTab && !stillBridgeOwned ? 1 : 0,
          events,
        };
      }
      const isolatedBinding = state.sourceWindows[source] ?? null;
      const surfaceWindowId = isolatedBinding?.windowId ?? state.windowId;
      const tabId = isolatedBinding?.tabId ?? state.tabs[source];
      if (!Number.isInteger(tabId) || !state.ownedByBridge) {
        return { released: false, reason: "no_owned_source_surface" };
      }

      let window;
      try {
        window = await chromeApi.windows.get(surfaceWindowId, { populate: true });
      } catch {
        removeSourceBinding(state, source, isolatedBinding !== null);
        if (!isolatedBinding) state.placeholderTabId = null;
        await persistRemainingState(chromeApi, state);
        const events = [lifecycleEvent("released", source, { outcome: "surface_already_closed" })];
        await recordLedgerRelease(chromeApi, surfaceWindowId, source, "surface_already_closed");
        await forgetLedgerSurface(chromeApi, surfaceWindowId);
        return { released: false, reason: "surface_already_closed", events };
      }
      const bindings = isolatedBinding
        ? { [source]: isolatedBinding.tabId }
        : state.tabs;
      const ownedTabs = ownedTabsInWindow(window.tabs ?? [], bindings);
      const placeholderTab = isolatedBinding
        ? null
        : managedPlaceholderInWindow(chromeApi, window, state.placeholderTabId);
      const ownedIds = new Set([
        ...ownedTabs.map((tab) => tab.id),
        ...(placeholderTab ? [placeholderTab.id] : []),
      ]);
      const userTabs = (window.tabs ?? []).filter((tab) => !ownedIds.has(tab.id));
      const targetOwned = ownedTabs.some((tab) => tab.id === tabId);
      const remainingManagedTabs = ownedTabs.filter((tab) => tab.id !== tabId).length;

      let windowRetained = false;
      const retainManagedWindow = !isolatedBinding && retainWindow &&
        remainingManagedTabs === 0 && userTabs.length === 0;
      const closeManagedWindow = remainingManagedTabs === 0 && userTabs.length === 0 &&
        !retainManagedWindow && (targetOwned || placeholderTab !== null);
      if (hiddenFeed) {
        const current = await isolatedFeedTab(chromeApi, source, isolatedBinding);
        if (!closeManagedWindow || !current || current.state !== "minimized" ||
            !await hiddenFeed.verify(current.tab)) return { released: false, reason: "ownership_changed" };
      }
      if (retainManagedWindow) {
        let placeholderId = placeholderTab?.id ?? null;
        if (!Number.isInteger(placeholderId)) {
          const placeholder = await chromeApi.tabs.create({
            windowId: surfaceWindowId,
            url: chromeApi.runtime.getURL(MANAGED_WINDOW_PLACEHOLDER_PATH),
            active: false,
          });
          placeholderId = placeholder.id;
        }
        state.placeholderTabId = placeholderId;
        await saveState(chromeApi, state);
        await recordLedgerSurface(chromeApi, {
          windowId: surfaceWindowId,
          isolation: "shared",
          bindings: state.tabs,
          placeholderTabId: placeholderId,
          leaseId: state.leaseId,
        });
        if (targetOwned) await chromeApi.tabs.remove(tabId);
        windowRetained = true;
      } else {
        if (closeManagedWindow) {
          // Close only the verified tab even if another tab joins the window.
          if (hiddenFeed) await chromeApi.tabs.remove(tabId);
          else await chromeApi.windows.remove(surfaceWindowId);
          if (isolatedBinding) {
            delete state.sourceWindows[source];
          } else {
            state.windowId = null;
            state.tabs = {};
            state.placeholderTabId = null;
          }
        } else {
          if (placeholderTab) await chromeApi.tabs.remove(placeholderTab.id);
          if (targetOwned) await chromeApi.tabs.remove(tabId);
          if (!isolatedBinding && Number.isInteger(state.placeholderTabId)) {
            state.placeholderTabId = null;
          }
        }
      }
      removeSourceBinding(state, source, isolatedBinding !== null);
      await persistRemainingState(chromeApi, state);
      if (!isolatedBinding && state.windowId === surfaceWindowId) {
        await recordLedgerSurface(chromeApi, {
          windowId: surfaceWindowId,
          isolation: "shared",
          bindings: state.tabs,
          placeholderTabId: state.placeholderTabId,
          leaseId: state.leaseId,
        });
      }
      const events = [];
      if (userTabs.length > 0) {
        events.push(lifecycleEvent("preserved_user_owned", source, {
          preservedUserTabs: userTabs.length,
        }));
      }
      events.push(lifecycleEvent("released", source, {
        outcome: targetOwned ? "owned_source_surface_closed" : "source_surface_already_closed",
        closedTabs: targetOwned ? 1 : 0,
        preservedUserTabs: userTabs.length,
        windowRetained,
      }));
      await recordLedgerRelease(
        chromeApi,
        surfaceWindowId,
        source,
        targetOwned ? "owned_source_surface_closed" : "source_surface_already_closed",
      );
      if (!windowRetained && (!isolatedBinding || closeManagedWindow)) {
        const current = await loadLedger(chromeApi);
        if (!current.surfaces.some((surface) => surface.windowId === surfaceWindowId &&
            Object.keys(surface.bindings).length > 0)) {
          await forgetLedgerSurface(chromeApi, surfaceWindowId);
        }
      }
      return {
        released: targetOwned,
        mode: targetOwned ? "owned_source_surface_closed" : "source_surface_already_closed",
        closedTabs: targetOwned ? 1 : 0,
        remainingManagedTabs,
        preservedUserTabs: userTabs.length,
        ...(windowRetained ? { windowRetained: true } : {}),
        events,
      };
    },
    async release(leaseId) {
      const state = await loadState(chromeApi);
      const requestedLeaseId = normalizeLeaseId(leaseId);
      const hasTransientTabs = Object.keys(state.transientTabs).length > 0;
      const hasManagedWindows = state.windowId !== null ||
        Object.keys(state.sourceWindows).length > 0;
      if ((!hasManagedWindows && !hasTransientTabs) || !state.ownedByBridge) {
        return { released: false, reason: "no_owned_surface" };
      }
      if (state.leaseId && state.leaseId !== requestedLeaseId) {
        return { released: false, reason: "lease_mismatch", runtimeLeaseMatches: false };
      }
      const transientBindings = { ...state.transientTabs };
      const transient = await closeTrackedTabs(chromeApi, transientBindings);
      for (const [source, tabId] of Object.entries(transientBindings)) {
        await recordLedgerRelease(
          chromeApi,
          null,
          source,
          transient.closedBySource[source]
            ? "owned_transient_tab_closed"
            : "transient_tab_preserved",
          tabId,
        );
      }
      const transientEvents = Object.keys(transientBindings).flatMap((source) => {
        const closed = transient.closedBySource[source] === true;
        return [
          ...(!closed ? [lifecycleEvent("preserved_user_owned", source, {
            outcome: "transient_tab_preserved",
            preservedUserTabs: 1,
          })] : []),
          lifecycleEvent("released", source, {
            outcome: closed ? "owned_transient_tab_closed" : "transient_tab_preserved",
            closedTabs: closed ? 1 : 0,
            preservedUserTabs: closed ? 0 : 1,
          }),
        ];
      });
      if (!hasManagedWindows) {
        await clearState(chromeApi);
        return {
          released: transient.closedTabs > 0,
          mode: "owned_transient_tabs_closed",
          closedTabs: transient.closedTabs,
          preservedUserTabs: transient.preservedTabs,
          events: transientEvents,
        };
      }
      const surfaces = managedSurfaces(state);
      let closedManagedTabs = 0;
      let closedPlaceholders = 0;
      let preservedUserTabs = transient.preservedTabs;
      let closedWindows = 0;
      const placeholderReleaseEvents = [];
      for (const surface of surfaces) {
        let window;
        try {
          window = await chromeApi.windows.get(surface.windowId, { populate: true });
        } catch {
          continue;
        }
        const ownedTabs = ownedTabsInWindow(window.tabs ?? [], surface.bindings);
        const placeholderTab = managedPlaceholderInWindow(chromeApi, window, surface.placeholderTabId);
        const ownedIds = new Set([
          ...ownedTabs.map((tab) => tab.id),
          ...(placeholderTab ? [placeholderTab.id] : []),
        ]);
        const managedIds = [...ownedIds];
        const userTabs = (window.tabs ?? []).filter((tab) => !ownedIds.has(tab.id));
        preservedUserTabs += userTabs.length;
        if (managedIds.length > 0 && userTabs.length === 0) {
          await chromeApi.windows.remove(surface.windowId);
          closedWindows += 1;
        } else if (managedIds.length > 0) {
          await chromeApi.tabs.remove(managedIds);
        }
        closedManagedTabs += ownedTabs.length;
        closedPlaceholders += placeholderTab ? 1 : 0;
        if (placeholderTab && Object.keys(surface.bindings).length === 0) {
          const outcome = "managed_placeholder_closed";
          await recordPlaceholderReceipt(chromeApi, outcome);
          placeholderReleaseEvents.push(lifecycleEvent("released", null, {
            outcome,
            placeholderTabClosed: true,
            preservedUserTabs: userTabs.length,
            windowRetained: false,
          }));
        }
        for (const source of Object.keys(surface.bindings)) {
          await recordLedgerRelease(chromeApi, surface.windowId, source, userTabs.length > 0
            ? "owned_tabs_closed_user_window_preserved"
            : "owned_window_closed");
        }
        await forgetLedgerSurface(chromeApi, surface.windowId);
      }
      await clearState(chromeApi);
      const released = closedManagedTabs > 0 || closedPlaceholders > 0 || transient.closedTabs > 0;
      const mode = closedWindows === surfaces.length && surfaces.length > 0
        ? (surfaces.length === 1 ? "owned_window_closed" : "owned_windows_closed")
        : "owned_tabs_closed_user_window_preserved";
      return {
        released,
        mode,
        closedTabs: closedManagedTabs + transient.closedTabs,
        closedManagedTabs,
        closedTransientTabs: transient.closedTabs,
        preservedUserTabs,
        events: [
          ...transientEvents,
          ...placeholderReleaseEvents,
          ...surfaces.flatMap((surface) => Object.keys(surface.bindings).map((source) =>
            lifecycleEvent("released", source, {
              outcome: mode,
              preservedUserTabs,
            }))),
        ],
      };
    },
  });
}

async function openManagedTargetTab(
  chromeApi,
  url,
  focusSnapshot,
  managedWindowId,
  source,
  lifecycleEvents = [],
) {
  let targetTab = null;
  try {
    // Creating the target inactive avoids the most common Chrome foreground
    // transition. It is activated only inside the already-unfocused managed
    // window so the native post can hydrate without replacing the user's tab.
    targetTab = await chromeApi.tabs.create({
      windowId: managedWindowId,
      url,
      active: false,
    });
    await requirePreservedFocus(chromeApi, focusSnapshot, managedWindowId, {
      source,
      reason: "managed_target_creation_took_focus",
      phase: "target_created",
    });
    await chromeApi.tabs.update(targetTab.id, { active: true });
    await requirePreservedFocus(chromeApi, focusSnapshot, managedWindowId, {
      source,
      reason: "managed_target_activation_took_focus",
      phase: "target_activated",
    });
    return chromeApi.tabs.get(targetTab.id);
  } catch (error) {
    if (Number.isInteger(targetTab?.id)) {
      await chromeApi.tabs.remove(targetTab.id).catch(() => undefined);
    }
    await preserveWorkingFocus(chromeApi, focusSnapshot, managedWindowId).catch(() => undefined);
    throw error;
  }
}

export function normalizeManagedCaptureState(value) {
  const windowId = Number.isInteger(value?.windowId) ? value.windowId : null;
  const placeholderTabId = Number.isInteger(value?.placeholderTabId)
    ? value.placeholderTabId
    : null;
  const tabs = Object.fromEntries(
    sourceIds().flatMap((source) =>
      Number.isInteger(value?.tabs?.[source]) ? [[source, value.tabs[source]]] : [],
    ),
  );
  const transientTabs = Object.fromEntries(
    sourceIds().flatMap((source) =>
      Number.isInteger(value?.transientTabs?.[source])
        ? [[source, value.transientTabs[source]]]
        : [],
    ),
  );
  const sourceWindows = Object.fromEntries(
    sourceIds().flatMap((source) => {
      const binding = value?.sourceWindows?.[source];
      return Number.isInteger(binding?.windowId) && Number.isInteger(binding?.tabId)
        ? [[source, { windowId: binding.windowId, tabId: binding.tabId }]]
        : [];
    }),
  );
  return {
    windowId,
    placeholderTabId,
    tabs,
    sourceWindows,
    transientTabs,
    ownedByBridge:
      value?.ownedByBridge === true ||
      windowId !== null ||
      placeholderTabId !== null ||
      Object.keys(sourceWindows).length > 0 ||
      Object.keys(transientTabs).length > 0,
    leaseId: normalizeLeaseId(value?.leaseId),
  };
}

async function loadState(chromeApi) {
  const stored = await chromeApi.storage.local.get(CAPTURE_WINDOW_STORAGE_KEY);
  return normalizeManagedCaptureState(stored[CAPTURE_WINDOW_STORAGE_KEY]);
}

async function saveState(chromeApi, state) {
  await chromeApi.storage.local.set({
    [CAPTURE_WINDOW_STORAGE_KEY]: normalizeManagedCaptureState(state),
  });
}

async function clearState(chromeApi) {
  await chromeApi.storage.local.remove(CAPTURE_WINDOW_STORAGE_KEY);
}

async function loadLedger(chromeApi) {
  const stored = await chromeApi.storage.local.get(CAPTURE_SURFACE_LEDGER_STORAGE_KEY);
  return normalizeSurfaceLedger(stored[CAPTURE_SURFACE_LEDGER_STORAGE_KEY]);
}

async function saveLedger(chromeApi, ledger) {
  await chromeApi.storage.local.set({
    [CAPTURE_SURFACE_LEDGER_STORAGE_KEY]: normalizeSurfaceLedger(ledger),
  });
}

export function normalizeSurfaceLedger(value) {
  const surfaces = Array.isArray(value?.surfaces)
    ? value.surfaces.flatMap((surface) => {
        const kind = surface?.kind === "transient_tab"
          ? "transient_tab"
          : "managed_window";
        if (!Number.isInteger(surface?.windowId)) return [];
        const bindings = Object.fromEntries(sourceIds().flatMap((source) =>
          Number.isInteger(surface?.bindings?.[source])
            ? [[source, surface.bindings[source]]]
            : [],
        ));
        const placeholderTabId = Number.isInteger(surface?.placeholderTabId)
          ? surface.placeholderTabId
          : null;
        if (Object.keys(bindings).length === 0 && placeholderTabId === null) return [];
        const fallbackSurfaceId = kind === "transient_tab"
          ? `transient-tab:${Object.values(bindings)[0]}`
          : `managed-window:${surface.windowId}`;
        const storedSurfaceId = typeof surface.surfaceId === "string"
          ? surface.surfaceId
          : "";
        return [{
          surfaceId: storedSurfaceId && !storedSurfaceId.startsWith("window:")
            ? storedSurfaceId
            : fallbackSurfaceId,
          windowId: surface.windowId,
          kind,
          isolation: surface.isolation === "per_source" ? "per_source" : "shared",
          bindings,
          ...(placeholderTabId !== null ? { placeholderTabId } : {}),
          leaseId: normalizeLeaseId(surface.leaseId),
          createdAt: normalizeLedgerTimestamp(surface.createdAt),
          updatedAt: normalizeLedgerTimestamp(surface.updatedAt),
        }];
      })
    : [];
  const receipts = Array.isArray(value?.receipts)
    ? value.receipts.slice(-MAX_LEDGER_RECEIPTS).flatMap((receipt) =>
        typeof receipt?.event === "string" && typeof receipt?.occurredAt === "string"
          ? [{
              event: receipt.event,
              source: sourceIds().includes(receipt.source) ? receipt.source : null,
              outcome: String(receipt.outcome ?? "").slice(0, 120),
              occurredAt: receipt.occurredAt,
            }]
          : [],
      )
    : [];
  return { version: 2, surfaces, receipts };
}

async function recordLedgerSurface(chromeApi, value) {
  const ledger = await loadLedger(chromeApi);
  const surfaceId = typeof value.surfaceId === "string" && value.surfaceId
    ? value.surfaceId
    : `managed-window:${value.windowId}`;
  const existing = ledger.surfaces.find((surface) => surface.surfaceId === surfaceId);
  const timestamp = new Date().toISOString();
  if (existing) {
    existing.bindings = { ...existing.bindings, ...value.bindings };
    existing.isolation = value.isolation;
    existing.leaseId = normalizeLeaseId(value.leaseId);
    if (Number.isInteger(value.placeholderTabId)) {
      existing.placeholderTabId = value.placeholderTabId;
    } else if (value.placeholderTabId === null) {
      delete existing.placeholderTabId;
    }
    existing.updatedAt = timestamp;
  } else {
    ledger.surfaces.push({
      surfaceId,
      windowId: value.windowId,
      kind: value.kind === "transient_tab" ? "transient_tab" : "managed_window",
      isolation: value.isolation,
      bindings: { ...value.bindings },
      ...(Number.isInteger(value.placeholderTabId)
        ? { placeholderTabId: value.placeholderTabId }
        : {}),
      leaseId: normalizeLeaseId(value.leaseId),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }
  await saveLedger(chromeApi, ledger);
}

async function recordLedgerRelease(chromeApi, windowId, source, outcome, tabId = null) {
  const ledger = await loadLedger(chromeApi);
  const surface = ledger.surfaces.find((candidate) =>
    candidate.bindings[source] === tabId ||
    (tabId === null && candidate.windowId === windowId && candidate.kind !== "transient_tab")
  );
  if (surface) {
    delete surface.bindings[source];
    surface.updatedAt = new Date().toISOString();
    if (Object.keys(surface.bindings).length === 0 && !Number.isInteger(surface.placeholderTabId)) {
      ledger.surfaces = ledger.surfaces.filter((candidate) => candidate !== surface);
    }
  }
  appendLedgerReceipt(ledger, "released", source, outcome);
  await saveLedger(chromeApi, ledger);
}

async function forgetLedgerSurface(chromeApi, windowId) {
  if (!Number.isInteger(windowId)) return;
  const ledger = await loadLedger(chromeApi);
  ledger.surfaces = ledger.surfaces.filter((surface) => surface.windowId !== windowId);
  await saveLedger(chromeApi, ledger);
}

async function recordPlaceholderReceipt(chromeApi, outcome) {
  const ledger = await loadLedger(chromeApi);
  appendLedgerReceipt(ledger, "released", null, outcome);
  await saveLedger(chromeApi, ledger);
}

async function reconcileLedger(chromeApi, state, incomingLeaseId = null) {
  const ledger = await loadLedger(chromeApi);
  await migrateStateIntoLedger(chromeApi, ledger, state);
  const priorLeaseMustRelease = Boolean(
    incomingLeaseId &&
    state.leaseId &&
    state.leaseId !== incomingLeaseId,
  );
  const currentSurfaceIds = priorLeaseMustRelease
    ? new Set()
    : new Set([
        ...managedSurfaces(state).map((surface) => `managed-window:${surface.windowId}`),
        ...Object.values(state.transientTabs).map((tabId) => `transient-tab:${tabId}`),
      ]);
  const events = [];
  for (const surface of [...ledger.surfaces]) {
    let window;
    try {
      window = await chromeApi.windows.get(surface.windowId, { populate: true });
    } catch {
      for (const source of Object.keys(surface.bindings)) {
        appendLedgerReceipt(ledger, "released", source, "surface_already_closed");
        events.push(lifecycleEvent("reconciled", source, { outcome: "surface_already_closed" }));
      }
      ledger.surfaces = ledger.surfaces.filter((candidate) => candidate !== surface);
      continue;
    }

    const ownedTabs = [];
    for (const [source, tabId] of Object.entries({ ...surface.bindings })) {
      const tab = (window.tabs ?? []).find((candidate) => candidate.id === tabId);
      if (!tab) {
        delete surface.bindings[source];
        appendLedgerReceipt(ledger, "released", source, "owned_tab_already_closed");
        events.push(lifecycleEvent("reconciled", source, { outcome: "owned_tab_already_closed" }));
        continue;
      }
      if (!isBridgeOwnedFeedUrl(tab.url, source)) {
        delete surface.bindings[source];
        appendLedgerReceipt(ledger, "preserved_user_owned", source, "navigation_adopted_by_user");
        events.push(lifecycleEvent("preserved_user_owned", source, {
          outcome: "navigation_adopted_by_user",
        }));
        continue;
      }
      ownedTabs.push(tab);
    }

    const placeholderTab = managedPlaceholderInWindow(chromeApi, window, surface.placeholderTabId);
    if (Number.isInteger(surface.placeholderTabId) && !placeholderTab) {
      delete surface.placeholderTabId;
    }

    if (!currentSurfaceIds.has(surface.surfaceId) && (ownedTabs.length > 0 || placeholderTab)) {
      const ownedIds = new Set([
        ...ownedTabs.map((tab) => tab.id),
        ...(placeholderTab ? [placeholderTab.id] : []),
      ]);
      const userTabs = (window.tabs ?? []).filter((tab) => !ownedIds.has(tab.id));
      if (userTabs.length === 0) {
        await chromeApi.windows.remove(surface.windowId);
      } else {
        await chromeApi.tabs.remove([...ownedIds]);
      }
      for (const source of Object.keys(surface.bindings)) {
        appendLedgerReceipt(
          ledger,
          "released",
          source,
          userTabs.length === 0 ? "orphan_window_reconciled" : "orphan_tabs_reconciled",
        );
        events.push(lifecycleEvent("reconciled", source, {
          outcome: userTabs.length === 0 ? "orphan_window_reconciled" : "orphan_tabs_reconciled",
          preservedUserTabs: userTabs.length,
        }));
        if (userTabs.length > 0) {
          events.push(lifecycleEvent("preserved_user_owned", source, {
            outcome: "orphan_user_tabs_preserved",
            preservedUserTabs: userTabs.length,
          }));
        }
      }
      if (placeholderTab && Object.keys(surface.bindings).length === 0) {
        const outcome = userTabs.length === 0
          ? "orphan_placeholder_reconciled"
          : "orphan_placeholder_tabs_reconciled";
        appendLedgerReceipt(ledger, "released", null, outcome);
        events.push(lifecycleEvent("reconciled", null, {
          outcome,
          placeholderTabClosed: true,
          preservedUserTabs: userTabs.length,
        }));
      }
      ledger.surfaces = ledger.surfaces.filter((candidate) => candidate !== surface);
      continue;
    }

    if (Object.keys(surface.bindings).length === 0 && !Number.isInteger(surface.placeholderTabId)) {
      ledger.surfaces = ledger.surfaces.filter((candidate) => candidate !== surface);
    } else {
      surface.updatedAt = new Date().toISOString();
    }
  }
  await saveLedger(chromeApi, ledger);
  if (priorLeaseMustRelease) {
    state.windowId = null;
    state.tabs = {};
    state.sourceWindows = {};
    state.transientTabs = {};
    state.placeholderTabId = null;
    state.ownedByBridge = false;
    state.leaseId = null;
    await clearState(chromeApi);
  }
  return events;
}

async function migrateStateIntoLedger(chromeApi, ledger, state) {
  const now = new Date().toISOString();
  for (const surface of managedSurfaces(state)) {
    const existing = ledger.surfaces.find((candidate) => candidate.windowId === surface.windowId);
    if (existing) {
      existing.bindings = { ...existing.bindings, ...surface.bindings };
      if (Number.isInteger(surface.placeholderTabId)) {
        existing.placeholderTabId = surface.placeholderTabId;
      } else {
        delete existing.placeholderTabId;
      }
      existing.leaseId = state.leaseId;
      existing.updatedAt = now;
      continue;
    }
    ledger.surfaces.push({
      surfaceId: `managed-window:${surface.windowId}`,
      windowId: surface.windowId,
      kind: "managed_window",
      isolation: Object.keys(surface.bindings).length === 1 &&
        Object.values(state.sourceWindows).some((binding) => binding.windowId === surface.windowId)
        ? "per_source"
        : "shared",
      bindings: { ...surface.bindings },
      ...(Number.isInteger(surface.placeholderTabId)
        ? { placeholderTabId: surface.placeholderTabId }
        : {}),
      leaseId: state.leaseId,
      createdAt: now,
      updatedAt: now,
    });
  }
  for (const [source, tabId] of Object.entries(state.transientTabs)) {
    const surfaceId = `transient-tab:${tabId}`;
    const existing = ledger.surfaces.find((candidate) => candidate.surfaceId === surfaceId);
    if (existing) {
      existing.bindings = { ...existing.bindings, [source]: tabId };
      existing.leaseId = state.leaseId;
      existing.updatedAt = now;
      continue;
    }
    let tab;
    try {
      tab = await chromeApi.tabs.get(tabId);
    } catch {
      continue;
    }
    ledger.surfaces.push({
      surfaceId,
      windowId: tab.windowId,
      kind: "transient_tab",
      isolation: "shared",
      bindings: { [source]: tabId },
      leaseId: state.leaseId,
      createdAt: now,
      updatedAt: now,
    });
  }
}

function appendLedgerReceipt(ledger, event, source, outcome) {
  ledger.receipts.push({
    event,
    source: sourceIds().includes(source) ? source : null,
    outcome: String(outcome ?? "").slice(0, 120),
    occurredAt: new Date().toISOString(),
  });
  ledger.receipts = ledger.receipts.slice(-MAX_LEDGER_RECEIPTS);
}

function lifecycleEvent(event, source, detail = {}) {
  return {
    event,
    source: sourceIds().includes(source) ? source : null,
    outcome: String(detail.outcome ?? "").slice(0, 120),
    detail: { ...focusPolicyEvidence(), ...detail, captureWindowRuntimeRevision: CAPTURE_WINDOW_RUNTIME_REVISION },
    occurredAt: new Date().toISOString(),
  };
}

function normalizeLedgerTimestamp(value) {
  return typeof value === "string" && value ? value : new Date().toISOString();
}

async function persistRemainingState(chromeApi, state) {
  const hasManagedTabs = Object.keys(state.tabs).length > 0;
  const hasSourceWindows = Object.keys(state.sourceWindows).length > 0;
  const hasTransientTabs = Object.keys(state.transientTabs).length > 0;
  if (!hasManagedTabs && !hasSourceWindows && !hasTransientTabs &&
      !Number.isInteger(state.placeholderTabId)) {
    await clearState(chromeApi);
    return;
  }
  await saveState(chromeApi, state);
}

async function validateBinding(chromeApi, state, source, isolation, focusSnapshot) {
  const isolatedBinding = isolation === "per_source"
    ? state.sourceWindows[source]
    : null;
  const windowId = isolation === "per_source"
    ? isolatedBinding?.windowId ?? null
    : state.windowId;
  if (!windowId) return null;
  let window;
  try {
    window = await chromeApi.windows.get(windowId, { populate: true });
  } catch {
    if (isolatedBinding) {
      delete state.sourceWindows[source];
    } else {
      state.windowId = null;
      state.tabs = {};
      state.placeholderTabId = null;
    }
    await persistRemainingState(chromeApi, state);
    return null;
  }
  const surfaceBindings = isolatedBinding
    ? { [source]: isolatedBinding.tabId }
    : state.tabs;
  const placeholderTab = isolatedBinding
    ? null
    : managedPlaceholderInWindow(chromeApi, window, state.placeholderTabId);
  if (!isolatedBinding && Number.isInteger(state.placeholderTabId) && !placeholderTab) {
    state.placeholderTabId = null;
  }
  const ownedIds = new Set([
    ...ownedTabsInWindow(window.tabs ?? [], surfaceBindings).map((tab) => tab.id),
    ...(placeholderTab ? [placeholderTab.id] : []),
  ]);
  const userTabs = (window.tabs ?? []).filter((tab) => !ownedIds.has(tab.id));
  if (userTabs.length > 0) {
    detachAdoptedSurface(state, source, isolatedBinding !== null);
    await persistRemainingState(chromeApi, state);
    return null;
  }
  const rememberedId = isolatedBinding?.tabId ?? state.tabs[source];
  const tab = (window.tabs ?? []).find((candidate) =>
    !candidate.discarded && candidate.id === rememberedId
  );
  if (!tab) {
    removeSourceBinding(state, source, isolatedBinding !== null);
    await persistRemainingState(chromeApi, state);
    return null;
  }
  if (isCanonicalFeedUrl(tab.url, source)) {
    if (focusSnapshot.kind !== "chrome") await requirePreservedFocus(chromeApi, focusSnapshot, window.id, { source, phase: "reuse" });
    return { windowId: window.id, tabId: tab.id, state, reset: false, windowReused: true };
  }
  if (isBridgeOwnedFeedUrl(tab.url, source)) {
    if (focusSnapshot.kind !== "chrome") await requirePreservedFocus(chromeApi, focusSnapshot, window.id, { source, phase: "reset" });
    await chromeApi.tabs.update(tab.id, {
      url: expectedFeedUrl(source),
      active: true,
    });
    return { windowId: window.id, tabId: tab.id, state, reset: true, windowReused: true };
  }
  detachAdoptedSurface(state, source, isolatedBinding !== null);
  await persistRemainingState(chromeApi, state);
  return null;
}

async function inspectIsolatedFeed(chromeApi, source, binding) {
  const win = await chromeApi.windows.get(binding.windowId, { populate: true }).catch(() => null);
  if (!win || win.id !== binding.windowId) return { reason: "window_unavailable" };
  const refuse = reason => ({ reason, state: win.state });
  if (win.tabs?.length !== 1) return refuse("window_shared");
  if (win.focused !== false) return refuse("window_focused");
  const tab = win.tabs[0];
  if (!tab || tab.id !== binding.tabId || tab.windowId !== win.id) return refuse("tab_mismatch");
  if (!tab.active) return refuse("tab_inactive");
  if (tab.discarded) return refuse("tab_discarded");
  if (tab.pendingUrl) return refuse("navigation_pending");
  if (!["loading", "complete"].includes(tab.status)) return refuse("tab_unavailable");
  if (!globalThis.AkuSourceFeedRoutes.matchesManagedFeed(source, tab.url)) return refuse("route_changed");
  return { tab, state: win.state, focused: win.focused };
}

async function isolatedFeedTab(chromeApi, source, binding) {
  const result = await inspectIsolatedFeed(chromeApi, source, binding);
  return result.reason ? null : result;
}

async function moveHiddenFeed(chromeApi, cleanup, source, leaseId, binding, allowNormal, pinDocument, observePaint, canMove) {
  const { windowId, tabId } = binding;
  const state = await loadState(chromeApi);
  const owned = state.sourceWindows[source];
  if (!leaseId || !state.ownedByBridge || state.leaseId !== leaseId ||
      owned?.tabId !== tabId || owned.windowId !== windowId) return { reason: "owner_mismatch" };
  const ledger = await loadLedger(chromeApi);
  const surface = ledger.surfaces.find(s => s.windowId === windowId);
  if (surface?.leaseId !== leaseId || surface.isolation !== "per_source" ||
      surface.bindings[source] !== tabId || Object.keys(surface.bindings).length !== 1) return { reason: "ledger_mismatch" };
  const commit = await cleanup.planWindowMove(source, leaseId, tabId, windowId);
  if (!commit) return { reason: "journal_unavailable" };
  const before = await inspectIsolatedFeed(chromeApi, source, binding);
  if (before.reason) return before;
  const refuse = reason => ({ reason, state: before.state });
  const instagram = source === "instagram";
  if (instagram && before.tab.url !== expectedFeedUrl(source)) return refuse("route_changed");
  if (!instagram && isCanonicalFeedUrl(before.tab.url, source)) return refuse("canonical_feed");
  // A window created minimized and later restored may now be under user control.
  if (before.state !== "minimized" && !(allowNormal && before.state === "normal")) return refuse("window_state");
  if (instagram || before.state === "normal" || typeof pinDocument === "function") {
    if (typeof pinDocument !== "function") return refuse("document_unverified");
    const documentId = await pinDocument(before.tab);
    if (typeof documentId !== "string" || !documentId) return refuse("document_unverified");
    // The document probe crosses a browser boundary. Check focus and isolation
    // again immediately before moving the original tab.
    const checked = await inspectIsolatedFeed(chromeApi, source, binding);
    if (checked.reason) return checked;
    if (checked.state !== before.state || checked.tab.url !== before.tab.url) {
      return { reason: "binding_changed", state: checked.state };
    }
  }
  // Reparent the loaded tab, never navigate it. Restoring a minimized Chrome
  // window directly can activate it even when focused:false is requested.
  if (canMove && !canMove()) return refuse("pilot_cancelled");
  const created = await chromeApi.windows.create({ tabId, type: "normal", focused: false, state: "minimized" });
  if (!Number.isInteger(created?.id) || created.id === windowId ||
      (await chromeApi.tabs.get(tabId)).windowId !== created.id) {
    throw visibilityError("Chrome did not confirm the moved feed.", { source, reason: "managed_binding_incomplete" });
  }
  binding.windowId = owned.windowId = surface.windowId = created.id;
  surface.surfaceId = `managed-window:${created.id}`;
  surface.updatedAt = new Date().toISOString();
  await commit(created.id, state, ledger);
  // Chrome may initially return a normal window. Allow a bounded paint, then
  // verify ownership again before minimizing only the isolated feed.
  const paintWaitRequestedMs = created.state === "normal" && !created.focused ? 300 : 0;
  binding.instagramTiming?.move(created.id, diagnosticWindowState(created.state), paintWaitRequestedMs);
  if (paintWaitRequestedMs) {
    const wait = new Promise(resolve => setTimeout(resolve, paintWaitRequestedMs));
    // The original timer owns minimization. Never wait for diagnostic messages.
    let open = true;
    const timers = [];
    if ((instagram || source === "linkedin") && observePaint) {
      const start = Date.now();
      const deadline = start + paintWaitRequestedMs;
      const inWindow = () => open && Date.now() < deadline;
      const sample = async () => {
        try {
          if (inWindow()) await observePaint(start, deadline, inWindow);
        } catch { /* A missing content script must not interrupt recovery. */ }
      };
      for (const offset of [0, 100, 200]) timers.push(setTimeout(sample, offset));
    }
    await wait;
    open = false;
    for (const timer of timers) clearTimeout(timer);
  }
  const current = await inspectIsolatedFeed(chromeApi, source, binding);
  if (current.reason || current.tab.url !== before.tab.url) {
    throw visibilityError("The feed changed during background recovery.", {
      source, reason: "managed_binding_changed", bindingPhase: "background_recovery",
      bindingReason: current.reason || "route_changed",
    });
  }
  const minimizeRequested = current.state !== "minimized";
  if (minimizeRequested) {
    binding.instagramTiming?.request(created.id);
    await chromeApi.windows.update(created.id, { state: "minimized" });
  }
  return { tab: current.tab, previousState: before.state, state: created.state, focused: created.focused,
    paintWaitRequestedMs, stateAfterWait: current.state, minimizeRequested };
}

// Avoid painting a normal window above the reader. Foreground recapture
// requires a separate one-use grant and is never used by observations.
function createBackgroundWindow(chromeApi, url) {
  return chromeApi.windows.create({ url, focused: false, type: "normal", state: "minimized" });
}

async function createBinding(chromeApi, state, source, isolation, focusSnapshot) {
  let windowId = isolation === "per_source" ? null : state.windowId;
  let tab;
  let creationEvidence;
  let instagramTiming;
  let createdUnfocusedNormal = false;
  if (!windowId) {
    const started = Date.now();
    const created = await createBackgroundWindow(chromeApi, expectedFeedUrl(source));
    windowId = created.id;
    tab = created.tabs?.[0] ?? null;
    createdUnfocusedNormal = created.state === "normal" && created.focused === false;
    if (source === "instagram" && isolation === "per_source") {
      instagramTiming = instagramWindowTiming({
        startedAt: started, tabId: tab?.id, windowId, initialState: diagnosticWindowState(created.state),
      });
    }
    creationEvidence = {
      requestedWindowState: "minimized",
      requestedWindowFocused: false,
      returnedWindowState: diagnosticWindowState(created.state),
      returnedWindowFocused: typeof created.focused === "boolean" ? created.focused : null,
      windowCreateElapsedMs: Math.max(0, Date.now() - started),
      windowReadbackAvailable: false,
      readbackWindowState: "unknown",
      readbackWindowFocused: null,
    };
    // Observe before tab activation or containment can change the result.
    // Diagnostic read failure must not change capture behavior.
    try {
      const observed = await chromeApi.windows.get(windowId);
      instagramTiming?.confirm(observed.id, observed.state, observed.focused);
      creationEvidence.windowReadbackAvailable = true;
      creationEvidence.readbackWindowState = diagnosticWindowState(observed.state);
      creationEvidence.readbackWindowFocused = typeof observed.focused === "boolean" ? observed.focused : null;
    } catch {}
  } else {
    if (focusSnapshot.kind !== "chrome") await requirePreservedFocus(chromeApi, focusSnapshot, windowId, { source, phase: "create_tab" });
    tab = await chromeApi.tabs.create({
      windowId,
      url: expectedFeedUrl(source),
      active: false,
    });
  }
  if (!Number.isInteger(windowId) || !Number.isInteger(tab?.id)) {
    throw visibilityError("Chrome did not return a complete managed capture binding.", {
      source,
      reason: "managed_binding_incomplete",
    });
  }
  const next = normalizeManagedCaptureState(state);
  if (isolation === "per_source") {
    next.sourceWindows[source] = { windowId, tabId: tab.id };
  } else {
    next.windowId = windowId;
    next.tabs[source] = tab.id;
  }
  await saveState(chromeApi, next);
  return {
    windowId,
    tabId: tab.id,
    state: next,
    creationEvidence,
    instagramTiming,
    createdUnfocusedNormal,
    windowReused: isolation === "shared" && Number.isInteger(state.windowId),
  };
}

function diagnosticWindowState(state) {
  return ["normal", "minimized", "maximized", "fullscreen", "locked-fullscreen"].includes(state) ? state : "unknown";
}

function ownedTabsInWindow(tabs, bindings) {
  return sourceIds().flatMap((source) => {
    const id = bindings[source];
    const tab = tabs.find((candidate) =>
      candidate.id === id && isBridgeOwnedFeedUrl(candidate.url, source)
    );
    return tab ? [tab] : [];
  });
}

function managedSurfaces(state) {
  const surfaces = [];
  if (Number.isInteger(state.windowId)) {
    surfaces.push({
      windowId: state.windowId,
      bindings: state.tabs,
      ...(Number.isInteger(state.placeholderTabId)
        ? { placeholderTabId: state.placeholderTabId }
        : {}),
    });
  }
  for (const [source, binding] of Object.entries(state.sourceWindows)) {
    surfaces.push({
      windowId: binding.windowId,
      bindings: { [source]: binding.tabId },
    });
  }
  return surfaces;
}

function removeSourceBinding(state, source, isolated) {
  if (isolated) {
    delete state.sourceWindows[source];
  } else {
    delete state.tabs[source];
  }
}

function detachAdoptedSurface(state, source, isolated) {
  if (isolated) {
    delete state.sourceWindows[source];
    return;
  }
  // A shared managed window becomes user-owned as soon as one of its bound
  // tabs leaves the bounded feed lane. Do not add another update tab to that
  // window or reset the adopted native post. A fresh capture window is created
  // for the current lease instead.
  state.windowId = null;
  state.tabs = {};
  state.placeholderTabId = null;
}

function managedPlaceholderInWindow(chromeApi, window, tabId) {
  if (!Number.isInteger(tabId)) return null;
  return (window?.tabs ?? []).find((tab) =>
    isManagedPlaceholderTab(chromeApi, tab, window.id, tabId)
  ) ?? null;
}

async function getHandoffWindow(chromeApi, windowId) {
  try {
    return await chromeApi.windows.get(windowId, { populate: true });
  } catch {
    return null;
  }
}

async function getHandoffTab(chromeApi, tabId) {
  try {
    return await chromeApi.tabs.get(tabId);
  } catch {
    return null;
  }
}

function isHandoffWindowQuiescent(window) {
  return window?.state === "minimized" && window.focused === false &&
    Array.isArray(window.tabs);
}

function isHandoffFeedTab(tab, source) {
  return isBridgeOwnedFeedUrl(tab?.url, source) &&
    (!tab.pendingUrl || isBridgeOwnedFeedUrl(tab.pendingUrl, source));
}

async function clearLedgerPlaceholder(chromeApi, windowId, tabId) {
  const ledger = await loadLedger(chromeApi);
  const surface = ledger.surfaces.find((candidate) =>
    candidate.windowId === windowId && candidate.placeholderTabId === tabId,
  );
  if (surface) {
    delete surface.placeholderTabId;
    surface.updatedAt = new Date().toISOString();
    if (Object.keys(surface.bindings).length === 0) {
      ledger.surfaces = ledger.surfaces.filter((candidate) => candidate !== surface);
    }
  }
  appendLedgerReceipt(ledger, "released", null, "capture_host_handoff_placeholder_closed");
  await saveLedger(chromeApi, ledger);
}

function isManagedPlaceholderTab(chromeApi, tab, windowId, tabId) {
  return tab?.id === tabId && tab.windowId === windowId &&
    tab.url === chromeApi.runtime.getURL(MANAGED_WINDOW_PLACEHOLDER_PATH) &&
    (!tab.pendingUrl || tab.pendingUrl === chromeApi.runtime.getURL(MANAGED_WINDOW_PLACEHOLDER_PATH));
}

async function removeManagedPlaceholder(chromeApi, windowId, tabId) {
  let tab;
  try {
    tab = await chromeApi.tabs.get(tabId);
  } catch {
    return false;
  }
  if (!isManagedPlaceholderTab(chromeApi, tab, windowId, tabId)) return false;
  await chromeApi.tabs.remove(tabId);
  return true;
}

function normalizeWindowIsolation(value) {
  return value === "per_source" ? "per_source" : "shared";
}

async function closeTrackedTabs(chromeApi, bindings) {
  const closeIds = [];
  const closedBySource = {};
  let preservedTabs = 0;
  for (const [source, id] of Object.entries(bindings)) {
    let tab;
    try {
      tab = await chromeApi.tabs.get(id);
    } catch {
      continue;
    }
    if (isBridgeOwnedFeedUrl(tab.url, source)) {
      closeIds.push(id);
      closedBySource[source] = true;
    } else {
      // Navigation is treated as user adoption. Never close an adopted tab.
      preservedTabs += 1;
    }
  }
  if (closeIds.length > 0) await chromeApi.tabs.remove(closeIds);
  return { closedTabs: closeIds.length, preservedTabs, closedBySource };
}

function normalizeLeaseId(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 200
    ? value
    : null;
}

async function captureWorkingFocus(chromeApi) {
  try {
    const window = await chromeApi.windows.getLastFocused();
    // getLastFocused also returns a Chrome window when another app owns focus.
    // Such a window is not a working surface we are authorized to foreground.
    if (!Number.isInteger(window?.id) || typeof window.focused !== "boolean") return { kind: "unknown", events: [] };
    if (window.focused !== true) return { kind: "external", events: [] };
    const activeTab = (await chromeApi.tabs.query({ active: true, windowId: window.id }))[0];
    return { kind: "chrome", windowId: window.id, tabId: activeTab?.id ?? null, events: [] };
  } catch {
    return { kind: "unknown", events: [] };
  }
}

async function preserveWorkingFocus(chromeApi, snapshot, managedWindowId, timing) {
  let changed = false;
  let contained = false;
  let focusKnown = false;
  let needsContainment = snapshot.kind !== "chrome";
  try {
    const focused = await chromeApi.windows.getLastFocused();
    revokeObservedFocusAuthority(snapshot, focused, managedWindowId);
    const window = await chromeApi.windows.get(managedWindowId);
    needsContainment = snapshot.kind !== "chrome" || window.focused === true ||
      (focused.focused === true && focused.id === managedWindowId);
    // Background work never restores a snapshot: an unobserved user switch
    // can precede capture activation, and a focus read/write cannot be atomic.
    // Retain the existing unfocused rendering surface until containment is
    // necessary; minimizing can affect hydration and is recorded in receipts.
    changed = needsContainment && (window.state !== "minimized" || window.focused === true);
    if (changed) {
      timing?.request(managedWindowId);
      await chromeApi.windows.update(managedWindowId, { state: "minimized" });
    }
    const verified = await chromeApi.windows.get(managedWindowId);
    timing?.confirm(verified.id, verified.state, verified.focused);
    const verifiedFocus = await chromeApi.windows.getLastFocused();
    focusKnown = typeof verifiedFocus.focused === "boolean";
    const managedFocused = verified.focused === true ||
      (verifiedFocus.focused === true && verifiedFocus.id === managedWindowId);
    contained = verified.state === "minimized" && !managedFocused;
    const preserved = focusKnown && !managedFocused && (!needsContainment || contained);
    const outcome = {
      changed, restored: false, preserved, contained, focusContext: snapshot.kind,
      ...focusPolicyEvidence(), containmentApplied: changed,
    };
    if (changed || !preserved) {
      snapshot.events.push(lifecycleEvent("focus_intervention", snapshot.source, { phase: "background_focus_containment", ...outcome }));
    }
    return outcome;
  } catch {
    if (snapshot.kind === "chrome") revokeFocusAuthority(snapshot, "unknown", "focus_unavailable");
    const outcome = {
      changed, restored: false, preserved: false, contained, focusContext: snapshot.kind,
      ...focusPolicyEvidence(), containmentApplied: changed,
    };
    snapshot.events.push(lifecycleEvent("focus_intervention", snapshot.source, { phase: "background_focus_unavailable", ...outcome }));
    return outcome;
  }
}

function revokeObservedFocusAuthority(snapshot, window, managedWindowId) {
  if (snapshot.kind !== "chrome") return false;
  if (typeof window?.focused !== "boolean" || !Number.isInteger(window?.id)) {
    revokeFocusAuthority(snapshot, "unknown", "focus_unavailable");
  } else if (!window.focused) {
    revokeFocusAuthority(snapshot, "external", "user_app_switch");
  } else if (window.id !== managedWindowId && window.id !== snapshot.windowId) {
    revokeFocusAuthority(snapshot, "external", "user_window_switch");
  } else {
    return false;
  }
  return true;
}

function revokeFocusAuthority(snapshot, kind, reason) {
  // This lease may never foreground the original snapshot again, even if a
  // later managed activation steals focus back from the user's chosen app.
  const previousFocusContext = snapshot.kind;
  snapshot.kind = kind;
  snapshot.events.push(lifecycleEvent("focus_intervention", snapshot.source, {
    phase: "focus_authority_revoked", previousFocusContext, focusContext: kind,
    reason, restorationAuthorized: false,
  }));
}

async function requirePreservedFocus(chromeApi, snapshot, managedWindowId, details, timing) {
  let focusOutcome = await preserveWorkingFocus(chromeApi, snapshot, managedWindowId, timing);
  // Chrome can resolve activation before the OS focus transition is visible.
  // Bound the guard to 100 ms; ordinary snapshot inspection remains immediate.
  for (let check = 0; check < FOCUS_SETTLE_CHECKS && focusOutcome.preserved === true; check += 1) {
    await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_INTERVAL_MS));
    const verified = await preserveWorkingFocus(chromeApi, snapshot, managedWindowId, timing);
    focusOutcome = {
      ...verified,
      changed: focusOutcome.changed || verified.changed,
      containmentApplied: focusOutcome.containmentApplied || verified.containmentApplied,
      restored: false,
    };
    if (verified.changed || !verified.preserved) {
      snapshot.events.push(lifecycleEvent("focus_intervention", snapshot.source, {
        phase: "delayed_focus_verification", triggerPhase: details?.phase,
        check: check + 1, ...verified,
      }));
    }
  }
  if (focusOutcome.preserved !== true) {
    throw visibilityError(
      "AkuBridge could not verify background capture containment. Explicit visible recovery may be required.",
      { ...details, focusOutcome },
    );
  }
  return focusOutcome;
}

function visibilityError(message, details) {
  const error = new Error(message);
  error.code = "visible_recovery_required";
  error.stage = "capture_visibility";
  error.details = details;
  return error;
}
