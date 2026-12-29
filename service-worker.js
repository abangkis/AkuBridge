import { createLinkedInCommentLookup } from "./linkedin-comment-lookup.js";
import { createBridgeTiming } from "./diagnostics/bridge-timing.js";
import { createBridgeCommandTransport } from "./bridge-command-transport.js";
import { createReadinessScroll } from "./managed-readiness-scroll.js";
import { planFeedReload, reloadStalledFeed, xFeedStallProbe } from "./managed-feed-reload.js";
import { reportWorkerIssue } from "./diagnostics/worker-operations.js";
import { createHeartbeatDelivery } from "./heartbeat-delivery.js";
import { createCaptureSurfaceReporter } from "./capture-surface-reporting.js";
import { createSplitCaptureClient } from "./split-capture-client.js";
import { createReloadCoordinator } from "./reload-coordinator.js";
import "./diagnostics/state-core.js";
import "./diagnostics/recorder.js";
import "./diagnostics/bridge-contract.js";
import "./diagnostics/chrome-transport.js";
import "./diagnostics/x-reply.js";
import { openSourceWindow } from "./source-window-runtime.js";
import { isPassiveCaptureRequest, observeCapture } from "./diagnostics/passive-capture.js";
import { requestedStage, runForegroundStage } from "./diagnostics/foreground-stage.js";
import {
  chooseSourceTab,
  expectedFeedUrl,
  isCanonicalFeedUrl,
} from "./source-tab-policy.js";
import { shouldRetrySourceTab } from "./tab-recovery-policy.js";
import {
  emptyCaptureDiagnostics,
  adapterDeliveryFrame,
  linkedInCommandTiming,
  observationEvidenceBlockCount,
} from "./capture-observation-policy.js";
import {
  normalizeSourceTabLifecycle,
  shouldCloseOpenedSourceTab,
} from "./source-tab-lifecycle-policy.js";
import {
  AkuBridgeError,
  createCommandGuard,
  createTabLease,
  serializeBridgeError,
  validateTabLease,
} from "./bridge-runtime-policy.js";
import { recoverSourceFreshness } from "./source-freshness-recovery.js";
import {
  planCaptureVisibility,
} from "./capture-visibility-policy.js";
import { createManagedCaptureWindowRuntime } from "./capture-window-runtime.js";
import { captureSurfacePolicyIdentity } from "./capture-surface-policy.js";
import { createBackgroundLeaseReleaser } from "./background-lease-release.js";
import { createBackgroundDispatchStore } from "./background-dispatch-store.js";
import { waitForReaderContent } from "./reader-content.js";
import { createReaderWindowRuntime } from "./reader-window-runtime.js";
import { inspectCaptureSurface } from "./capture-surface-telemetry.js";
import {
  managedSurfaceReleaseAllowsRecreate,
  shouldRecoverManagedSurface,
  hiddenFeedNeedsRender,
  linkedInStallProbe,
  linkedInMoveProbe,
} from "./managed-load-recovery-policy.js";
import { navigationReadinessOutcome } from "./navigation-readiness-policy.js";
import {
  BRIDGE_CONTRACT_VERSION,
  BRIDGE_ID,
  bridgeCapabilitiesForProtocol,
  createBridgeCapabilities,
} from "./bridge-capabilities.js";
import { AKU_BROWSER_LOOPBACK_ORIGIN } from "./loopback-origin.js";
import { BRIDGE_DEPLOYMENT } from "./bridge-deployment.js";
import { createInstagramRenderPilot, checkInstagramRendering } from "./diagnostics/instagram-render-pilot.js";
import {
  AKU_BROWSER_INSTALL_RECOVERY_ALARM,
  AKU_BROWSER_INSTALL_RECOVERY_MAX_TABS,
  AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY,
  AKU_BROWSER_TAB_BRIDGE_FILES,
  AKU_BROWSER_LOOPBACK_URL_PATTERNS,
  createInstalledAkuBrowserTabRecovery,
  isCurrentInstalledAkuBrowserTabRecovery,
  isTrustedAkuBrowserTab,
  selectInstalledAkuBrowserTabs,
  retryInstalledAkuBrowserTabRecovery,
  AKU_BROWSER_INSTALL_RECOVERY_MAX_TOTAL_ATTEMPTS,
  shouldRecoverInstalledAkuBrowserTabs,
} from "./extension-install-recovery-policy.js";
import {
  reconcileRegisteredSourceScripts,
  revokeAllSourceAccess,
  sourceAccessGranted,
  sourceAccessReadiness,
} from "./source-access-policy.js";
import { verifiedSourceAccess } from "./source-registration-readiness.js";
import { resolveXStructuredMediaInMainWorld } from "./x-main-world-media-resolver.js";
import { resolveLinkedInStructuredMediaInMainWorld } from "./linkedin-main-world-media-resolver.js";
import { resolveFacebookStructuredMediaInMainWorld } from "./facebook-main-world-media-resolver.js";
import { resolveInstagramStructuredMediaInMainWorld } from "./instagram-main-world-media-resolver.js";
import {
  instagramStructuredFeedObservation,
  resolveInstagramStructuredFeedInMainWorld,
  shouldUseInstagramStructuredFeedFallback,
} from "./instagram-main-world-feed-resolver.js";
import {
  captureWithParallelStructuredMedia,
  collectStructuredMediaWithinBudget,
} from "./structured-media-collection-runtime.js";
import { createXMediaEvidenceStore } from "./x-media-evidence-store.js";
import { createXAvatarEvidenceStore } from "./x-avatar-evidence-store.js";
import {
  isNativePostUrl,
  matchPatternsFor,
  sourceRuntimeScripts,
  sourceDefinition,
  sourceIds,
  sourceForUrl,
  sourceRequiresVisualHydration,
  sourceHydrationTimeout,
} from "./source-catalog.js";
import {
  SOURCE_SESSION_MAX_TABS,
  createSourceSessionObservation,
  sourceSessionStateForTabs,
} from "./session-readiness-policy.js";
import { createSingleFlightSessionPump, createDispatchPacing, readDispatchDecision } from "./background-session-pump.js";
import { captureRequiresVisualHydration } from "./capture-readiness-policy.js";

const AKU_BROWSER_ORIGIN = AKU_BROWSER_LOOPBACK_ORIGIN;
const AKU_BROWSER_ORIGINS = new Set([
  AKU_BROWSER_ORIGIN,
  "http://localhost:11122",
]);
const CAPTURE_DELAY_MAX_MS = 2_000;
const ACCESS_CHALLENGE_MESSAGES = Object.freeze({
  cloudflare: "Cloudflare is asking for human verification in the source browser. Complete the check there, then start capture again.",
  x_human_verification: "X is asking for access verification in the source browser. Complete the check there, then start capture again.",
});
function accessChallengeCategory(value) {
  return Object.hasOwn(ACCESS_CHALLENGE_MESSAGES, value) ? value : null;
}
function accessChallengeMessage(category) {
  return ACCESS_CHALLENGE_MESSAGES[accessChallengeCategory(category)]
    ?? "The source page is asking for human verification in the source browser. Complete the check there, then start capture again.";
}
function throwAccessChallenge(response, source, stage) {
  if (response?.code !== "challenge_required") return;
  const challengeCategory = accessChallengeCategory(response.challengeCategory);
  throw new AkuBridgeError(
    "challenge_required",
    stage,
    accessChallengeMessage(challengeCategory),
    { source, challengeCategory },
  );
}
const STRUCTURED_MEDIA_COLLECTION_BUDGET_MS = 250;
const STRUCTURED_MEDIA_DELIVERY_WAIT_MS = 400;
const PENDING_SELF_RELOAD_KEY = "akuBridgePendingSelfReload";
const PENDING_SELF_RELOAD_MAX_AGE_MS = 30_000;
const BACKGROUND_DISPATCH_CONFIG_KEY = "akuBridgeBackgroundDispatch";
const BACKGROUND_DISPATCH_ALARM = "akuBridgeBackgroundDispatch";
const dispatchStore = createBackgroundDispatchStore(chrome, BACKGROUND_DISPATCH_CONFIG_KEY, BACKGROUND_DISPATCH_ALARM);
const BACKGROUND_RELEASE_PUMP_MS = 55_000;
const BACKGROUND_RELEASE_POLL_MS = 650;
const dispatchPacing = createDispatchPacing();
let backgroundDispatching = false;
const reportDispatch = globalThis.AkuCaptureDecisionDiagnostics.create("background_dispatch");
const deliverHeartbeat = createHeartbeatDelivery(sendBackgroundHeartbeat, attempt => {
  reportWorkerIssue(attempt === 1 ? "heartbeat_retry" : "heartbeat_exhausted", "heartbeat_timeout");
});
let sourceAccessReconciliation = Promise.resolve();
let sourceAccessRevision = 0;
let installedTabRecoveryQueue = Promise.resolve();
const commandGuard = createCommandGuard();
const instagramPilot = createInstagramRenderPilot({
  deployment: BRIDGE_DEPLOYMENT, chrome, owner: () => splitCaptureClient.recoveryOwner(),
});
const managedCaptureWindow = createManagedCaptureWindowRuntime(chrome, (operation, scope) => reloadCoordinator.run(operation, scope));
const reloadCoordinator = createReloadCoordinator({
  storage: chrome.storage.session,
  owner: () => splitCaptureClient.recoveryOwner(),
  inspect: () => managedCaptureWindow.assertReloadReady(),
  reload: () => chrome.runtime.reload(),
});
const captureDiagnostics = globalThis.AkuChromeDiagnostics.createAttemptCache({
  extensionId: chrome.runtime.id, sourceForUrl,
  project: globalThis.AkuBridgeDiagnostics.project,
  validAttempt: globalThis.AkuBridgeDiagnostics.validAttempt,
  now: () => performance.now(),
});
const readerWindow = createReaderWindowRuntime(chrome);
const xMediaEvidenceStore = createXMediaEvidenceStore(chrome.storage.local);
const xAvatarEvidenceStore = createXAvatarEvidenceStore(chrome.storage.local);
const structuredMediaCollectors = new Map([
  ["x_response", collectXStructuredMediaEvidence],
  ["linkedin_main_world", collectLinkedInStructuredMediaEvidence],
  ["facebook_structured", collectFacebookStructuredMediaEvidence],
  ["instagram_structured", collectInstagramStructuredMediaEvidence],
]);
const SOURCE_SCRIPT_FILES = [
  "capture-primitives.js",
  "bounded-capture-policy.js",
  "capture-quality-policy.js",
  "source-adapter-runtime.js",
  "media-post-processor.js",
  ...sourceRuntimeScripts().filter((file) => file !== "capture-primitives.js"),
  "source-freshness-runtime.js",
  "media-acquisition-engine.js",
  "content-script.js",
];

const { measure: measureBridge, previous: previousBridgeTiming } = createBridgeTiming({
  storage: chrome.storage.session, owner: () => splitCaptureClient.recoveryOwner(),
});
const splitCaptureClient = createSplitCaptureClient({ chrome, measureBridge, captureHostOnlyRetirement: true,
  startupReceipts: BRIDGE_DEPLOYMENT.mode === "development",
  run: (operation, scope) => reloadCoordinator.run(operation, scope),
  reload: { complete: id => reloadCoordinator.complete(id), cancel: id => reloadCoordinator.cancel(id) },
  onHostTick: async host => {
    if (backgroundDispatching) return;
    await pollBackgroundDispatch(null, host).catch(error => reportWorkerIssue("host_dispatch_poll", error));
  },
  handlers: {
  ping: async () => ({ capabilities: await bridgeCapabilitiesWithSourceAccess(), extensionOrigin: chrome.runtime.getURL("").replace(/\/$/, "") }),
  capture_journal: captureJournalOperation,
  linkedin_comment: createLinkedInCommentLookup({
    chrome, access: () => sourceAccessReadiness(chrome),
    managed: managedCaptureWindow, pinFeedDocument, assertTabLease,
  }),
  probe_source_sessions: async () => ({ sessions: await probeSourceSessions() }),
  open_source: async (action, context) => reloadCoordinator.run(async () => {
    const stage = requestedStage(action, BRIDGE_DEPLOYMENT);
    if (!stage && !isPassiveCaptureRequest(action, BRIDGE_DEPLOYMENT)) {
      return openSourceFeed(action.source, true, context.sourceIntent);
    }
    const source = action.source;
    const definition = sourceDefinition(source);
    if (!context.sourceIntent || !definition || !await sourceAccessGranted(chrome, source)) {
      throw new Error("Diagnostic capture requires a tracked source window and existing source access.");
    }
    const tab = await openSourceWindow(chrome, definition.feedUrl, {
      ...context.sourceIntent, startMinimized: !stage,
    });
    const diagnostic = await observeCapture(chrome, tab, source, stage
      ? (elapsed, exited) => runForegroundStage(chrome, tab, source, stage, elapsed, exited)
      : null);
    return { source, state: "source_opened", diagnostic };
  }),
  open_native_post: async (a, c) => reloadCoordinator.run(() => openNativePostInReaderWindow(a.source, a.url, c.readerIntent)),
  revoke_source_access: async () => ({ grantedSources: (await revokeAllSourceAccess(chrome))?.grantedSources ?? [] }),
  configure_background: async (_a, c) => {
    await configureBackgroundDispatch(c.endpoint, c.token, 2, c);
    return {};
  },
  release: async (a) => ({ outcome: await releaseCaptureSurfaceWithTelemetry({ leaseId: a.leaseId, source: a.source ?? null }) }),
  close_capture_host: async (a, c) => {
    if (a.hostOnly === true) return { retired: { hostOnly: true } };
    return { retired: await managedCaptureWindow.closeBackgroundTabsForHandoff(c.tabId) };
  },
  probe_linkedin_identity: a => reloadCoordinator.run(() => probeLinkedInDetail(a)),
  probe_linkedin_sidebar: a => reloadCoordinator.run(() => probeLinkedInDetail(a)),
  media_recapture: async (a, c) => reloadCoordinator.run(async () => ({ recapture: await dispatchMediaRecapture({ ...a, endpoint: c.endpoint, token: c.token }) })),
  media_evidence: async (a) => ({ evidence: await xMediaEvidenceStore.lookup(a.candidateIds) }),
  dispatch: async (a, c) => {
    await dispatchRun({ runId: a.runId, endpoint: c.endpoint, token: c.token });
    void queueBackgroundSessionPump(c.endpoint, c.token).catch(error => reportWorkerIssue("pump_after_dispatch", error));
    return {};
  },
  reload_self: async (a, c) => { await acceptReloadSelf({ actionId: a.actionId, endpoint: c.endpoint, token: c.token }, c.tabId); return { accepted: true }; },
} });

const commandTransport = createBridgeCommandTransport({ bridgeHeaders, measureBridge });
const { postCaptureSurfaceEvents, captureSurfaceEvent, recordPreparationFailure } = createCaptureSurfaceReporter({
  measureBridge, bridgeHeaders, responseError,
  report: globalThis.AkuCaptureDecisionDiagnostics.create("surface_delivery"),
  stillCurrent: async (endpoint, token, lease) => {
    const config = (await chrome.storage.local.get(BACKGROUND_DISPATCH_CONFIG_KEY))[BACKGROUND_DISPATCH_CONFIG_KEY];
    return config?.endpoint === endpoint && config.token === token && config.activeLeaseId === lease;
  },
});
const releaseTerminalBackgroundLease = createBackgroundLeaseReleaser({
  configStore: dispatchStore,
  measureBridge, previousBridgeTiming, reloadCoordinator, splitCaptureClient,
  chrome, managedCaptureWindow, bridgeHeaders, responseError, postCaptureSurfaceEvents, captureSurfaceEvent,
  configKey: BACKGROUND_DISPATCH_CONFIG_KEY,
  alarmName: BACKGROUND_DISPATCH_ALARM,
});

void resumePendingSelfReload().catch((error) => {
  reportWorkerIssue("resume_self_reload", error);
});
void splitCaptureClient.restore().catch(() => false).then(() => restoreBackgroundDispatch())
  .then((restored) => {
    if (!restored) return;
    void pollBackgroundDispatch(null, null, "startup").catch((error) => {
      reportWorkerIssue("startup_dispatch_poll", error);
    });
  })
  .catch((error) => {
    reportWorkerIssue("restore_dispatch", error);
  });
// Older Bridge workers persisted these independently of capture and tab recovery.
// Retry on each worker start so an interrupted extension update can recover.
void Promise.all([
  chrome.alarms.clear("akuBridgeNativeRuntimeCheck"),
  chrome.storage.local.remove([
    "akuBrowserNativeRuntimeSchedule",
    "akuBrowserNativeRuntimeState",
    "akuBrowserNativeCodexState",
  ]),
]).catch(() => reportWorkerIssue("remove_obsolete_schedule"));
void resumePendingInstalledAkuBrowserTabRecovery().catch((error) => {
  reportWorkerIssue("resume_install_recovery", error);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AKU_BROWSER_INSTALL_RECOVERY_ALARM) {
    void expireInstalledAkuBrowserTabRecovery().catch((error) => {
      reportWorkerIssue("expire_install_recovery", error);
    });
    return;
  }
  if (alarm.name !== BACKGROUND_DISPATCH_ALARM) return;
  void pollBackgroundDispatch().catch((error) => reportWorkerIssue("alarm_dispatch_poll", error));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  // The event's tab URL may be omitted without the broad `tabs` permission.
  // When it is available, reject foreign pages before touching storage; the
  // recovery query below remains restricted to the two loopback URL patterns.
  if (tab?.url && !isTrustedAkuBrowserTab({ ...tab, id: tabId })) return;
  void queueInstalledAkuBrowserTabRecovery(() => recoverPendingInstalledAkuBrowserTabs())
    .catch(error => reportWorkerIssue("recover_updated_tab", error));
});

chrome.runtime.onInstalled.addListener((details) => {
  void beginInstalledAkuBrowserTabRecovery(details).catch((error) => {
    reportWorkerIssue("recover_installed_tab", error);
  });
  void scheduleSourceAccessReconciliation().catch(() => {
    reportWorkerIssue("reconcile_install_permissions");
  });
});

chrome.runtime.onStartup.addListener(() => {
  void resumePendingInstalledAkuBrowserTabRecovery().catch((error) => {
    reportWorkerIssue("resume_startup_recovery", error);
  });
  void scheduleSourceAccessReconciliation().catch(() => {
    reportWorkerIssue("reconcile_startup_permissions");
  });
});

chrome.permissions.onAdded.addListener(() => {
  void reconcileSourceAccessAndRefreshHeartbeat().catch(error => reportWorkerIssue("reconcile_changed_permissions", error));
});

chrome.permissions.onRemoved.addListener(() => {
  void reconcileSourceAccessAndRefreshHeartbeat().catch(error => reportWorkerIssue("reconcile_changed_permissions", error));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "AKU_INSTAGRAM_RENDER_PILOT") {
    if (!isTrustedExtensionPage(sender)) return false;
    instagramPilot.control(sender, message.action).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (message?.type === globalThis.AkuCaptureDecisionDiagnostics.messageType) {
    let operation;
    if (sender.id === chrome.runtime.id && sender.frameId === 0 && Number.isInteger(sender.tab?.id)) {
      if (isTrustedXSourceContentSender(sender)) operation = "x_post_roots";
      else if (isAkuBrowserOrigin(sender.url) && new URL(sender.url).pathname === "/split-capture-host") operation = "capture_host";
    }
    sendResponse({ ok: globalThis.AkuCaptureDecisionDiagnostics.receive(message.event, operation) });
    return false;
  }
  if (message?.type === "AKU_BRIDGE_CAPTURE_JOURNAL") {
    if (sender.frameId !== 0 || !isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Capture journal request rejected: invalid AkuBrowser page." });
      return false;
    }
    captureJournalOperation(message)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(() => sendResponse({ ok: false, message: "AkuBridge could not verify the capture journal. Refresh its status before retrying." }));
    return true;
  }
  if (message?.type === "AKU_BROWSER_CAPTURE_PROGRESS") {
    sendResponse({ ok: captureDiagnostics.receive(message, sender) });
    return false;
  }
  if (message?.type === "AKU_BRIDGE_SPLIT_CAPTURE_CONNECT") {
    splitCaptureClient.connect(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error),
        ...(error?.code === "bootstrap_rejected" ? { reason: "bootstrap_rejected" } : {}) }));
    return true;
  }
  if (message?.type === "AKU_BROWSER_RECONCILE_SOURCE_ACCESS") {
    if (!isTrustedExtensionPage(sender)) {
      sendResponse({ ok: false, message: "Source access reconciliation rejected." });
      return false;
    }
    reconcileSourceAccessAndRefreshHeartbeat()
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_X_AVATAR_EVIDENCE_OBSERVED") {
    if (!isTrustedXSourceContentSender(sender)) {
      sendResponse({ ok: false, message: "X avatar evidence rejected: invalid source tab." });
      return false;
    }
    xAvatarEvidenceStore.put(message.keys, message.url)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_X_AVATAR_EVIDENCE_LOOKUP") {
    if (!isTrustedXSourceContentSender(sender)) {
      sendResponse({ ok: false, message: "X avatar evidence lookup rejected: invalid source tab." });
      return false;
    }
    xAvatarEvidenceStore.lookup(message.keys)
      .then((evidence) => sendResponse({ ok: true, evidence }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_X_MEDIA_EVIDENCE_OBSERVED") {
    if (!isTrustedXSourceContentSender(sender)) {
      sendResponse({ ok: false, message: "X media evidence rejected: invalid source tab." });
      return false;
    }
    xMediaEvidenceStore.put(message.candidateId, message.media)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BROWSER_X_MEDIA_EVIDENCE_LOOKUP") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "X media evidence lookup rejected: invalid AkuBrowser origin." });
      return false;
    }
    xMediaEvidenceStore.lookup(message.candidateIds)
      .then((evidence) => sendResponse({ ok: true, evidence }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_GET_CAPABILITIES") {
    bridgeCapabilitiesWithSourceAccess()
      .then((capabilities) => sendResponse({ ok: true, capabilities }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_PROBE_SOURCE_SESSIONS") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Source session probe rejected: invalid AkuBrowser origin." });
      return false;
    }
    reloadCoordinator.run(() => probeSourceSessions())
      .then((sessions) => sendResponse({ ok: true, sessions }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_OPEN_SOURCE") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Open source rejected: invalid AkuBrowser origin." });
      return false;
    }
    reloadCoordinator.run(() => openSourceFeed(message.source))
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_OPEN_NATIVE_POST") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Open native post rejected: invalid AkuBrowser origin." });
      return false;
    }
    reloadCoordinator.run(() => openNativePostInReaderWindow(message.source, message.url))
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_REVOKE_SOURCE_ACCESS") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Revoke rejected: invalid AkuBrowser origin." });
      return false;
    }
    revokeAllSourceAccess(chrome)
      .then((state) => sendResponse({ ok: true, grantedSources: state?.grantedSources ?? [] }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_CONFIGURE_BACKGROUND_DISPATCH") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Background dispatch configuration rejected: invalid AkuBrowser origin." });
      return false;
    }
    configureBackgroundDispatch(message.endpoint, message.token, message.protocolMajor)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_RELOAD_SELF") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ accepted: false, message: "reload_self rejected: invalid AkuBrowser origin." });
      return false;
    }
    acceptReloadSelf(message, sender.tab?.id)
      .then(() => reloadCoordinator.complete(message.actionId, () => sendResponse({ accepted: true })))
      .catch((error) => sendResponse({
        accepted: false,
        message: String(error?.message ?? error),
      }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_RELEASE_CAPTURE_SURFACE") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Capture-surface release rejected: invalid AkuBrowser origin." });
      return false;
    }
    releaseCaptureSurfaceWithTelemetry(message)
      .then((outcome) => sendResponse({ ok: true, outcome }))
      .catch((error) => sendResponse({
        ok: false,
        message: String(error?.message ?? error),
      }));
    return true;
  }
  if (message?.type === "AKU_BRIDGE_MEDIA_RECAPTURE") {
    if (!isAkuBrowserOrigin(sender.url)) {
      sendResponse({ ok: false, message: "Media recapture rejected: invalid AkuBrowser origin." });
      return false;
    }
    reloadCoordinator.run(() => dispatchMediaRecapture(message))
      .then((recapture) => sendResponse({ ok: true, recapture }))
      .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
    return true;
  }
  if (message?.type === "AKU_BROWSER_CAPTURE_DELAY") {
    if (!isTrustedSourceContentSender(sender)) {
      sendResponse({ ok: false, message: "Capture delay rejected: invalid source tab." });
      return false;
    }
    const milliseconds = Math.max(
      0,
      Math.min(CAPTURE_DELAY_MAX_MS, Math.trunc(Number(message.milliseconds) || 0)),
    );
    setTimeout(() => sendResponse({ ok: true }), milliseconds);
    return true;
  }
  if (message?.type === "AKU_LINKEDIN_COLLECT_STRUCTURED_MEDIA") {
    if (!isTrustedSourceContentSender(sender) || sourceForUrl(sender.url) !== "linkedin") {
      sendResponse({ ok: false, message: "LinkedIn media collection rejected: invalid source tab." });
      return false;
    }
    collectLinkedInStructuredMediaEvidence(sender.tab.id, {
      candidateIds: message.candidateIds,
      playerIds: message.playerIds,
    })
      .then((evidence) => sendResponse({ ok: true, evidence }))
      .catch((error) => sendResponse({
        ok: false,
        message: String(error?.message ?? error).slice(0, 300),
      }));
    return true;
  }
  if (message?.type !== "AKU_BROWSER_DISPATCH") return undefined;
  if (!isAkuBrowserOrigin(sender.url)) {
    sendResponse({ ok: false, message: "Dispatch rejected: invalid AkuBrowser origin." });
    return false;
  }
  reloadCoordinator.run(() => dispatchRun(message))
    .then(() => {
      void queueBackgroundSessionPump(message.endpoint, message.token).catch((error) => {
        reportWorkerIssue("pump_after_dispatch", error);
      });
      return bridgeCapabilitiesWithSourceAccess();
    })
    .then((capabilities) => sendResponse({ ok: true, capabilities }))
    .catch((error) => sendResponse({ ok: false, message: String(error?.message ?? error) }));
  return true;
});

function queueInstalledAkuBrowserTabRecovery(task) {
  installedTabRecoveryQueue = installedTabRecoveryQueue
    .catch(() => undefined)
    .then(task);
  return installedTabRecoveryQueue;
}

async function beginInstalledAkuBrowserTabRecovery(details = {}) {
  if (!shouldRecoverInstalledAkuBrowserTabs({
    mode: BRIDGE_DEPLOYMENT.mode,
    reason: details.reason,
  })) return;

  const version = String(chrome.runtime.getManifest().version);
  const existing = (await chrome.storage.local.get(AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY))?.[
    AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY
  ];
  const state = existing?.eventKey === `${details.reason}:${version}` &&
    isCurrentInstalledAkuBrowserTabRecovery(existing)
    ? existing
    : createInstalledAkuBrowserTabRecovery({ reason: details.reason, version });
  await chrome.storage.local.set({ [AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY]: state });
  await chrome.alarms.create(AKU_BROWSER_INSTALL_RECOVERY_ALARM, { when: state.expiresAt });
  await queueInstalledAkuBrowserTabRecovery(() => recoverPendingInstalledAkuBrowserTabs());
}

async function resumePendingInstalledAkuBrowserTabRecovery() {
  await queueInstalledAkuBrowserTabRecovery(() => recoverPendingInstalledAkuBrowserTabs());
}

async function recoverPendingInstalledAkuBrowserTabs() {
  const state = (await chrome.storage.local.get(AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY))?.[
    AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY
  ];
  if (!state) return;
  if (!isCurrentInstalledAkuBrowserTabRecovery(state)) {
    await clearInstalledAkuBrowserTabRecovery();
    return;
  }
  if (!shouldRecoverInstalledAkuBrowserTabs({
    mode: BRIDGE_DEPLOYMENT.mode,
    reason: state.reason,
  })) {
    await clearInstalledAkuBrowserTabRecovery();
    return;
  }

  const tabs = await chrome.tabs.query({ url: AKU_BROWSER_LOOPBACK_URL_PATTERNS });
  const attemptedTabIds = Array.isArray(state.attemptedTabIds)
    ? state.attemptedTabIds.filter((tabId) => Number.isInteger(tabId))
    : [];
  const attemptCounts = { ...(state.attemptCounts ?? {}) };
  const reservedTabIds = new Set([...attemptedTabIds, ...Object.keys(attemptCounts).map(Number)]);
  const exhaustedTabIds = Object.keys(attemptCounts)
    .filter((id) => attemptCounts[id] >= AKU_BROWSER_INSTALL_RECOVERY_MAX_TOTAL_ATTEMPTS)
    .map(Number);
  const eligibleTabs = reservedTabIds.size >= AKU_BROWSER_INSTALL_RECOVERY_MAX_TABS
    ? tabs.filter((tab) => reservedTabIds.has(tab.id))
    : tabs;
  const candidates = selectInstalledAkuBrowserTabs(eligibleTabs, {
    attemptedTabIds: [...attemptedTabIds, ...exhaustedTabIds],
  });
  if (candidates.length === 0) return;

  const persist = () => chrome.storage.local.set({
    [AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY]: {
      ...state,
      attemptedTabIds: [...attemptedTabIds],
      attemptCounts: { ...attemptCounts },
    },
  });

  for (const tab of candidates) {
    if (attemptedTabIds.includes(tab.id)) continue;
    if (!reservedTabIds.has(tab.id) && reservedTabIds.size >= AKU_BROWSER_INSTALL_RECOVERY_MAX_TABS) continue;
    const currentTab = await chrome.tabs.get(tab.id).catch(() => null);
    if (!isTrustedAkuBrowserTab(currentTab) ||
      (currentTab.status !== undefined && currentTab.status !== "complete")) continue;
    reservedTabIds.add(tab.id);
    try {
      const recovered = await retryInstalledAkuBrowserTabRecovery(async () => {
        const count = attemptCounts[tab.id] ?? 0;
        if (count >= AKU_BROWSER_INSTALL_RECOVERY_MAX_TOTAL_ATTEMPTS) return false;
        // Persist the bounded budget before async injection, but mark a tab
        // completed only after relay + ping succeeds. A later complete event
        // can recover transient navigation without restarting the app.
        attemptCounts[tab.id] = count + 1;
        await persist();
        const currentTab = await chrome.tabs.get(tab.id).catch(() => null);
        if (!isTrustedAkuBrowserTab(currentTab)) return false;
        if (currentTab.status !== undefined && currentTab.status !== "complete") {
          throw new Error("AkuBrowser tab is still navigating.");
        }
        await chrome.scripting.executeScript({
          target: { tabId: currentTab.id },
          world: "ISOLATED",
          files: AKU_BROWSER_TAB_BRIDGE_FILES,
        });
        const origin = new URL(currentTab.url).origin;
        const ping = await chrome.scripting.executeScript({
          target: { tabId: currentTab.id },
          world: "ISOLATED",
          func: postAkuBrowserBridgePing,
          args: [origin],
        });
        if (ping?.[0]?.result !== true) {
          throw new Error("AkuBridge relay ping was rejected by the trusted tab origin.");
        }
        return true;
      }, { expiresAt: state.expiresAt });
      if (recovered) {
        attemptedTabIds.push(tab.id);
        await persist();
      }
    } catch (error) {
      reportWorkerIssue("inject_tab_relay", error);
    }
  }
}

function postAkuBrowserBridgePing(expectedOrigin) {
  if (window.location.origin !== expectedOrigin) return false;
  window.postMessage({
    type: "AKU_BROWSER_BRIDGE_PING",
    protocolMajor: 2,
    protocolMinor: 0,
  }, expectedOrigin);
  return true;
}

async function expireInstalledAkuBrowserTabRecovery() {
  const state = (await chrome.storage.local.get(AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY))?.[
    AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY
  ];
  if (!state || !isCurrentInstalledAkuBrowserTabRecovery(state)) {
    await clearInstalledAkuBrowserTabRecovery();
  }
}

async function clearInstalledAkuBrowserTabRecovery() {
  await chrome.storage.local.remove(AKU_BROWSER_INSTALL_RECOVERY_STORAGE_KEY);
  await chrome.alarms.clear(AKU_BROWSER_INSTALL_RECOVERY_ALARM);
}

function isTrustedSourceContentSender(sender) {
  if (!Number.isInteger(sender.tab?.id) || typeof sender.url !== "string") return false;
  return sourceForUrl(sender.url) !== null;
}

async function captureJournalOperation({ journalOperation, previewToken }) {
  if (journalOperation === "status") return { journal: await managedCaptureWindow.journalStatus() };
  if (journalOperation === "preview") return { journal: await managedCaptureWindow.journalPreview() };
  if (journalOperation === "archive" && typeof previewToken === "string" && /^[a-f0-9]{64}$/.test(previewToken)) {
    return { journal: await managedCaptureWindow.archiveJournal(previewToken) };
  }
  throw new Error("Invalid capture journal operation or preview.");
}

function isAkuBrowserOrigin(value) {
  try {
    return AKU_BROWSER_ORIGINS.has(new URL(value).origin);
  } catch {
    return false;
  }
}

function isTrustedXSourceContentSender(sender) {
  if (!isTrustedSourceContentSender(sender)) return false;
  return sourceDefinition(sourceForUrl(sender.url))?.structuredMediaCollector === "x_response";
}

async function acceptReloadSelf(message, akuBrowserTabId) {
  assertEndpoint(message.endpoint);
  if (typeof message.actionId !== "string" || !message.actionId) {
    throw new Error("reload_self requires an action ID.");
  }
  if (!Number.isInteger(akuBrowserTabId)) {
    throw new Error("reload_self requires the originating AkuBrowser tab ID.");
  }
  await reloadCoordinator.prepare(message.actionId);
  try {
    await chrome.storage.local.set({
      [PENDING_SELF_RELOAD_KEY]: { tabId: akuBrowserTabId, requestedAt: Date.now() },
    });
    const response = await measureBridge("reload_accept", () => fetch(
      `${message.endpoint}/api/operations/bridge/actions/${encodeURIComponent(message.actionId)}/accept`,
      {
        method: "POST",
        signal: AbortSignal.timeout(5000),
        headers: bridgeHeaders(message.token),
      },
    ));
    if (!response.ok) {
      const payload = await measureBridge("error_body", () => response.json()).catch(() => ({}));
      throw new Error(payload.message || `reload_self acceptance failed with ${response.status}.`);
    }
  } catch (error) {
    await reloadCoordinator.cancel(message.actionId);
    await chrome.storage.local.remove(PENDING_SELF_RELOAD_KEY);
    throw error;
  }
}

async function resumePendingSelfReload() {
  const stored = await chrome.storage.local.get(PENDING_SELF_RELOAD_KEY);
  const pending = stored[PENDING_SELF_RELOAD_KEY];
  if (!pending) return;
  if (
    !Number.isInteger(pending.tabId) ||
    !Number.isFinite(pending.requestedAt) ||
    Date.now() - pending.requestedAt > PENDING_SELF_RELOAD_MAX_AGE_MS
  ) {
    await chrome.storage.local.remove(PENDING_SELF_RELOAD_KEY);
    return;
  }
  const tab = await chrome.tabs.get(pending.tabId).catch(() => null);
  if (!isTrustedAkuBrowserTab(tab)) {
    await chrome.storage.local.remove(PENDING_SELF_RELOAD_KEY);
    return;
  }
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "ISOLATED",
    files: AKU_BROWSER_TAB_BRIDGE_FILES,
  });
  const origin = new URL(tab.url).origin;
  const ping = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "ISOLATED",
    func: postAkuBrowserBridgePing,
    args: [origin],
  });
  if (ping?.[0]?.result !== true) {
    throw new Error("AkuBridge post-reload relay ping was rejected by the trusted tab origin.");
  }
  await chrome.storage.local.remove(PENDING_SELF_RELOAD_KEY);
}

async function dispatchRun(message) {
  assertEndpoint(message.endpoint);
  const owner = splitCaptureClient.headers()["X-Aku-Capture-Instance"];
  const command = await claimCommand(message.endpoint, message.token, message.runId, message.background);
  if (!command) throw new Error("No queued browser command was available for this run.");
  if (!commandGuard.begin(command.id)) {
    throw new AkuBridgeError("duplicate_command", "dispatch", `AkuBridge rejected duplicate command ${command.id}.`);
  }

  let submitting = false;
  try {
    if (typeof command.payload.captureLeaseId === "string") {
      await rememberBackgroundLease(message.endpoint, message.token, command.payload.captureLeaseId, owner);
    }
    if (owner !== splitCaptureClient.headers()["X-Aku-Capture-Instance"]) throw new Error("Capture owner changed.");
    if (command.type !== "collect_visible") {
      throw new Error(`Unsupported browser command: ${command.type}.`);
    }
    if (command.payload.browserAdapter !== "aku-bridge") {
      throw new Error("The browser command targeted an unsupported adapter.");
    }
    const captureStarted = Date.now();
    // Charge readiness and any tab recovery against the same browser allowance.
    const observation = await captureWithSourceTabRecovery(command.payload.source === "instagram"
      ? { ...command, instagramOwner: owner, payload: { ...command.payload, instagramCommandStartMs: captureStarted } }
      : command);
    if (command.payload.adapterGrant) {
      const now = Date.now();
      const commandMs = Math.max(0, now - captureStarted);
      const frame = adapterDeliveryFrame(command.payload, observation, commandMs, now);
      if (frame) {
        const { coverage } = observation;
        coverage.adapterFrame = frame;
        if (coverage.linkedInTiming?.version === 1) {
          Object.assign(coverage.linkedInTiming, linkedInCommandTiming(coverage, commandMs));
        }
      }
    }
    submitting = true;
    await postBridgeResult(
      message.endpoint,
      message.token,
      command.id,
      "observation",
      { runId: message.runId, observation },
      owner,
    );
    await postCaptureSurfaceEvents(
      message.endpoint,
      message.token,
      command.payload.captureLeaseId,
      message.runId,
      command.payload.source,
      observation.coverage?.captureSurfaceLifecycle ?? [],
    ).catch(() => undefined);
  } catch (error) {
    if (submitting && !error?.allowFailureReport) throw error;
    await postCaptureSurfaceEvents(
      message.endpoint,
      message.token,
      command.payload.captureLeaseId,
      message.runId,
      command.payload.source,
      error?.captureSurfaceLifecycle ?? [],
    ).catch(() => undefined);
    await postBridgeResult(
      message.endpoint,
      message.token,
      command.id,
      "failure",
      { runId: message.runId, error: serializeBridgeError(error) },
      owner,
    ).catch(() => undefined);
    throw error;
  } finally {
    commandGuard.finish(command.id);
  }
}

function scheduleSourceAccessReconciliation() {
  sourceAccessReconciliation = sourceAccessReconciliation
    .catch(() => undefined)
    .then(() => reconcileRegisteredSourceScripts(chrome));
  return sourceAccessReconciliation;
}

async function reconcileSourceAccessAndRefreshHeartbeat() {
  const state = await scheduleSourceAccessReconciliation();
  sourceAccessRevision++;
  const stored = await chrome.storage.local.get(BACKGROUND_DISPATCH_CONFIG_KEY).catch(() => ({}));
  const config = stored?.[BACKGROUND_DISPATCH_CONFIG_KEY];
  if (config) await refreshBackgroundHeartbeat(config).catch(() => undefined);
  return state;
}

function isTrustedExtensionPage(sender) {
  const extensionOrigin = chrome.runtime.getURL("");
  return sender?.id === chrome.runtime.id
    && typeof sender.url === "string"
    && sender.url.startsWith(extensionOrigin);
}

async function rememberBackgroundLease(endpoint, token, leaseId, owner) {
  return dispatchStore.remember({ endpoint, token }, leaseId,
    () => owner === splitCaptureClient.headers()["X-Aku-Capture-Instance"]);
}

async function refreshBackgroundHeartbeat(config, owner = splitCaptureClient.headers()["X-Aku-Capture-Instance"], epoch) {
  const receipt = await deliverHeartbeat(config, owner, sourceAccessRevision);
  if (owner !== splitCaptureClient.headers()["X-Aku-Capture-Instance"]) return "owner_changed";
  if (epoch && receipt.epoch && receipt.epoch !== epoch) return "owner_changed";
  return receipt.outcome;
}

async function sendBackgroundHeartbeat(config, owner, signal) {
  if (owner !== splitCaptureClient.headers()["X-Aku-Capture-Instance"]) return { outcome: "owner_changed" };
  const currentCapabilities = await bridgeCapabilitiesWithSourceAccess();
  // Chrome permission APIs cannot be aborted. A late result must never start an expired request.
  signal.throwIfAborted();
  if (owner !== splitCaptureClient.headers()["X-Aku-Capture-Instance"]) return { outcome: "owner_changed" };
  const capabilities = bridgeCapabilitiesForProtocol(
    currentCapabilities,
    config.sidecarProtocolMajor,
  );
  const response = await measureBridge("heartbeat", () => fetch(`${config.endpoint}/api/bridge/heartbeat`, {
    method: "POST", signal,
    headers: { ...bridgeHeaders(config.token, owner ? { "X-Aku-Capture-Instance": owner } : {}), "Content-Type": "application/json" },
    body: JSON.stringify({ capabilities }),
  }));
  if (response.status === 401 || response.status === 403) return { outcome: "authorization_rejected" };
  if (response.status === 409) return { outcome: "owner_changed" };
  if (!response.ok) throw new Error(await responseError(response, "Could not refresh background Bridge heartbeat"));
  const receipt = await measureBridge("heartbeat_body", () => response.json()).catch(() => null);
  if (typeof receipt?.instanceEpoch !== "string" || !receipt.instanceEpoch ||
      !["recorded", "status_only"].includes(receipt.heartbeatOutcome)) return { outcome: "unverified" };
  return { outcome: receipt.heartbeatOutcome, epoch: receipt.instanceEpoch };
}

async function configureBackgroundDispatch(endpoint, token, protocolMajor = 0, captureSession = null) {
  assertEndpoint(endpoint);
  if (typeof token !== "string" || token.length < 32 || token.length > 256) throw new Error("Background dispatch requires a valid Bridge token.");
  const next = {
    endpoint,
    token,
    sidecarProtocolMajor: protocolMajor === 2 ? 2 : 0,
  };
  const owner = captureSession?.key ?? splitCaptureClient.headers()["X-Aku-Capture-Instance"];
  const outcome = await refreshBackgroundHeartbeat(next, owner, captureSession?.instanceEpoch);
  if (outcome !== "recorded") throw new Error(`Background dispatch heartbeat: ${outcome}.`);
  const saved = await dispatchStore.configure(next,
    () => owner === splitCaptureClient.headers()["X-Aku-Capture-Instance"]);
  if (!saved) throw new Error("Background dispatch owner changed during configuration.");
  const poll = pollBackgroundDispatch({ endpoint, token, owner });
  if (captureSession) void poll.catch(error => reportWorkerIssue("startup_dispatch_poll", error));
  else await poll;
}

async function restoreBackgroundDispatch() {
  const owner = splitCaptureClient.headers()["X-Aku-Capture-Instance"];
  const stored = await chrome.storage.local.get(BACKGROUND_DISPATCH_CONFIG_KEY);
  const config = stored?.[BACKGROUND_DISPATCH_CONFIG_KEY];
  if (!config) return false;
  try {
    assertEndpoint(config.endpoint);
    if (typeof config.token !== "string" || config.token.length < 32) throw new Error("invalid stored token");
  } catch {
    await dispatchStore.remove(config, () => owner === splitCaptureClient.headers()["X-Aku-Capture-Instance"]);
    return false;
  }
  let reconciliation;
  try {
    reconciliation = await managedCaptureWindow.reconcile();
  } catch (error) {
    // The first poll checks whether the previous lease is terminal and can
    // isolate its off-feed tab. Restore the alarm even after a worker restart.
    if (error?.code !== "cleanup_pending" || !config.activeLeaseId) throw error;
    reconciliation = { events: error.captureSurfaceLifecycle ?? [] };
  }
  if (typeof config.activeLeaseId === "string") {
    await postCaptureSurfaceEvents(
      config.endpoint,
      config.token,
      config.activeLeaseId,
      "",
      null,
      reconciliation.events ?? [],
    ).catch(() => undefined);
  }
  return dispatchStore.restoreAlarm(config);
}

async function pollBackgroundDispatch(receipt, host, wake = "alarm") {
  const config = (await chrome.storage.local.get(BACKGROUND_DISPATCH_CONFIG_KEY))?.[BACKGROUND_DISPATCH_CONFIG_KEY];
  if (!config) return;
  const owner = splitCaptureClient.headers()["X-Aku-Capture-Instance"];
  if (host && (host.key !== owner || host.endpoint !== config.endpoint || host.token !== config.token)) return;
  reportDispatch("wake", host ? "host" : receipt ? "configured" : wake);
  if (receipt) {
    if (receipt.endpoint !== config.endpoint || receipt.token !== config.token || receipt.owner !== owner) return;
  } else {
    try {
      const outcome = await refreshBackgroundHeartbeat(config, owner, host?.instanceEpoch);
      if (outcome === "authorization_rejected") {
        await dispatchStore.remove(config, () => owner === splitCaptureClient.headers()["X-Aku-Capture-Instance"]);
      }
      if (outcome !== "recorded") throw new Error(`Background dispatch heartbeat: ${outcome}.`);
    } catch (error) {
      throw backgroundDispatchStageError("heartbeat_refresh", error);
    }
  }
  // Alarms still refresh the heartbeat during a long capture. Every background
  // entry point shares the same lease check, pending read and dispatch loop.
  if (backgroundDispatching) return reportDispatch("admission", "busy");
  await queueBackgroundSessionPump(config.endpoint, config.token, true, owner);
}

function backgroundDispatchStageError(stage, error) {
  return new AkuBridgeError(
    "background_dispatch_deferred",
    "background_dispatch",
    `AkuBridge background dispatch ${stage} failed: ${String(error?.message ?? error).slice(0, 240)}`,
    { stage },
  );
}

async function pumpBackgroundSession(endpoint, token, initial = false,
  owner = splitCaptureClient.headers()["X-Aku-Capture-Instance"]) {
  if (!initial) reportDispatch("wake", "after_command");
  const sameOwner = () => owner === splitCaptureClient.headers()["X-Aku-Capture-Instance"];
  const readConfig = async () => {
    const value = (await chrome.storage.local.get(BACKGROUND_DISPATCH_CONFIG_KEY))[BACKGROUND_DISPATCH_CONFIG_KEY];
    return sameOwner() && value?.endpoint === endpoint && value.token === token ? value : null;
  };
  let deadline = Date.now() + BACKGROUND_RELEASE_PUMP_MS;
  let retry = null;
  backgroundDispatching = true;
  try {
    while (Date.now() < deadline) {
      let config = await readConfig();
      if (!config) return reportDispatch("admission", "owner_changed");
      if (retry && retry.lease !== config.activeLeaseId) return reportDispatch("admission", "owner_changed");
      try {
        config = await releaseTerminalBackgroundLease(config, sameOwner);
      } catch (error) {
        throw backgroundDispatchStageError("lease_reconciliation", error);
      }
      if (!config) return reportDispatch("admission", "lease_blocked");
      if (retry && retry.lease !== config.activeLeaseId) return reportDispatch("admission", "owner_changed");
      if (!initial && !config.activeLeaseId) return;
      if (!sameOwner()) return reportDispatch("admission", "owner_changed");
      let runId;
      try {
        const response = await measureBridge("pending", () => fetch(`${endpoint}/api/bridge/commands/pending`, {
          headers: bridgeHeaders(token), cache: "no-store", signal: AbortSignal.timeout(8000),
        }));
        if (response.status === 204) {
          reportDispatch("admission", "empty");
          if (retry) return;
          if (!config.activeLeaseId) return;
          await delay(BACKGROUND_RELEASE_POLL_MS);
          initial = false;
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          await dispatchStore.remove(config, sameOwner);
          return;
        }
        if (!response.ok) throw new Error(await responseError(response, "Could not inspect pending background command"));
        runId = (await measureBridge("pending_body", () => response.json())).runId;
      } catch (error) {
        throw backgroundDispatchStageError("pending_command_poll", error);
      }
      if (typeof runId !== "string" || !runId) return;
      if (retry && retry.runId !== runId) return reportDispatch("admission", "run_changed");
      try {
        let started = false;
        await reloadCoordinator.run(async () => {
          const latest = await readConfig();
          if (!latest || latest.activeLeaseId !== config.activeLeaseId) return;
          started = true;
          reportDispatch("admission", "ready");
          reportDispatch("command", "started");
          return dispatchRun({ endpoint, token, runId, background: true });
        }, { kind: "background", runId });
        if (!started || !sameOwner()) return reportDispatch("admission", "owner_changed");
        reportDispatch("command", "completed");
        retry = null;
      } catch (error) {
        if (error?.dispatchDecision) {
          const { state, notBefore } = error.dispatchDecision;
          reportDispatch("command", state);
          const wait = notBefore - Date.now();
          if (!(wait > 0)) return;
          if (notBefore >= deadline || retry?.count >= 2) return reportDispatch("retry", "deferred");
          retry = { runId, lease: config.activeLeaseId, count: (retry?.count ?? 0) + 1 };
          reportDispatch("retry", "scheduled");
          await delay(wait);
          continue;
        }
        reportDispatch("command", "failed");
        reportWorkerIssue("background_command", error);
        return;
      }
      if (initial) deadline = Date.now() + BACKGROUND_RELEASE_PUMP_MS;
      initial = false;
    }
    reportDispatch("admission", "expired");
  } finally {
    backgroundDispatching = false;
  }
}

const queueBackgroundSessionPump = createSingleFlightSessionPump(pumpBackgroundSession);

async function releaseCaptureSurfaceWithTelemetry(message) {
  const stored = await chrome.storage.local.get(BACKGROUND_DISPATCH_CONFIG_KEY);
  const config = stored?.[BACKGROUND_DISPATCH_CONFIG_KEY];
  const leaseId = typeof message?.leaseId === "string" ? message.leaseId : "";
  const source = sourceIds().includes(message?.source) ? message.source : null;
  const canReport = Boolean(
    config &&
    typeof config.endpoint === "string" &&
    typeof config.token === "string" &&
    leaseId,
  );
  if (canReport && source) {
    await postCaptureSurfaceEvents(
      config.endpoint,
      config.token,
      leaseId,
      "",
      source,
      [captureSurfaceEvent("release_requested", source, {
        outcome: "timeline_source_acquisition_closed",
      })],
    ).catch(() => undefined);
  }
  const outcome = source
    ? await managedCaptureWindow.releaseSource(source, leaseId)
    : await managedCaptureWindow.release(leaseId);
  if (canReport) {
    await postCaptureSurfaceEvents(
      config.endpoint,
      config.token,
      leaseId,
      "",
      source,
      outcome?.events ?? [],
    ).catch(() => undefined);
  }
  return outcome;
}

// This development action borrows only the managed tab and readiness checks.
// It never dispatches a capture, claims a job or invokes permalink recovery.
async function probeLinkedInDetail(action) {
  if (BRIDGE_DEPLOYMENT.mode !== "development" || !action.id || action.source !== "linkedin" ||
      !await sourceAccessGranted(chrome, "linkedin")) throw new Error("Detail probe unavailable.");
  const target = assertRecaptureTarget("linkedin", action.url);
  let prepared;
  try {
    prepared = await findOrOpenSourceTab("linkedin", "recapture_media", true, "quiet", action.id, target, false, 18000);
    const lease = prepared.lease;
    if (prepared.ownership !== "managed" || !prepared.closeOnExit || !lease?.feedDocumentId ||
        prepared.captureVisibilityMode === "managed_window_foreground") throw new Error();
    await assertTabLease(lease, "before_capture");
    const identity = action.type === "probe_linkedin_identity";
    const response = await chrome.tabs.sendMessage(prepared.tab.id, {
      type: identity ? "AKU_BROWSER_LINKEDIN_IDENTITY_PROBE" : "AKU_BROWSER_LINKEDIN_SIDEBAR_PROBE",
      target, boundUrl: lease.boundUrl,
    }, { documentId: lease.feedDocumentId });
    await assertTabLease(lease, "after_capture");
    const key = identity ? "identity" : "sidebar";
    if (!response?.[key]) throw new Error();
    return { [key]: response[key], waitMs: prepared.readiness?.waitMs ?? null };
  } catch {
    throw new Error("LinkedIn detail observation unavailable.");
  } finally {
    try {
      if (prepared) {
        try { await prepared.restoreFocus(); }
        finally { await chrome.tabs.remove(prepared.tab.id); }
      }
    } finally {
      await managedCaptureWindow.release(action.id);
    }
  }
}

async function dispatchMediaRecapture(message) {
  assertEndpoint(message.endpoint);
  if (typeof message.recaptureId !== "string" || !message.recaptureId) {
    throw new Error("Media recapture requires a job ID.");
  }
  const owner = splitCaptureClient.headers()["X-Aku-Capture-Instance"];
  const { payload } = await commandTransport.send({
    endpoint: message.endpoint, token: message.token, recaptureId: message.recaptureId, owner,
  });
  const recapture = payload?.recapture;
  if (recapture?.id !== message.recaptureId) throw new Error("No matching media recapture available.");
  if (!commandGuard.begin(recapture.id)) {
    throw new AkuBridgeError("duplicate_command", "media_recapture", `AkuBridge rejected duplicate recapture ${recapture.id}.`);
  }
  let submitting = false;
  try {
    const targetUrl = assertRecaptureTarget(recapture.source, recapture.targetUrl);
    const observation = await captureWithSourceTabRecovery({
      id: recapture.id,
      type: "recapture_media",
      payload: { ...recapture.payload, targetUrl },
    });
    submitting = true;
    const completed = await postMediaRecaptureResult(
      message.endpoint,
      message.token,
      recapture.id,
      "observation",
      { observation },
      owner,
    );
    return completed.recapture;
  } catch (error) {
    if (submitting && !error?.allowFailureReport) throw error;
    await postMediaRecaptureResult(
      message.endpoint,
      message.token,
      recapture.id,
      "failure",
      { error: serializeBridgeError(error) },
      owner,
    ).catch(() => undefined);
    throw error;
  } finally {
    commandGuard.finish(recapture.id);
    await managedCaptureWindow.release(recapture.id).catch(() => undefined);
  }
}

async function captureWithSourceTabRecovery(command) {
  const { adapterGrant: grant, adapterDelivery: frame } = command.payload;
  const feedReload = command.type === "collect_visible" && grant?.version === 2 &&
    (command.payload.source === "x" || command.payload.source === "linkedin")
    ? planFeedReload(command.payload) : null;
  const firstInstagramFeed = grant?.source === "instagram" && command.payload.mode === "catch_up" &&
    (command.payload.acquisitionRound ?? 1) === 1 && frame?.remainingKeys > 0 && grant.maxKeys > 0;
  const layoutDeadline = command.type === "collect_visible" && grant?.source === command.payload.source &&
    (grant?.source === "linkedin" || firstInstagramFeed) &&
    grant.version === 2 && frame?.seq === 1 && !command.payload.targetUrl
    ? Math.min(grant.deadlineMs, frame.expiresAtMs, Date.now() + grant.browserMs - frame.usedMs) : null;
  const videoLookup = command.type === "recapture_media" && command.payload.videoTarget &&
    sourceDefinition(command.payload.source)?.captureFallback?.emptyVideoTarget === true
    ? { url: command.payload.targetUrl, used: false, deadline: Date.now() + Math.min(30_000, command.payload.captureTimeoutMs ?? 30_000) }
    : null;
  const readinessScroll = command.type === "collect_visible"
    ? createReadinessScroll(command.payload, sourceDefinition(command.payload.source)?.readiness) : null;
  const diagnoseNavigation = command.payload.source === "x" && !command.payload.targetUrl &&
    (command.payload.acquisitionRound ?? 1) === 1;
  const diagnoseRecaptureRoute = command.type === "recapture_media" &&
    command.payload.source === "x" && Boolean(command.payload.targetUrl);
  if (!await sourceAccessGranted(chrome, command.payload.source)) {
    throw new AkuBridgeError(
      "source_permission_required",
      "source_access",
      `AkuBrowser source access is not enabled for ${command.payload.source}.`,
      { source: command.payload.source },
    );
  }
  for (let attempt = 0; ; attempt += 1) {
    let prepared = null;
    try {
      if (Date.now() >= command.payload.adapterDelivery?.expiresAtMs) {
        throw new AkuBridgeError("capture_budget_exhausted", "capture", "Adapter time allowance expired.");
      }
      prepared = await findOrOpenSourceTab(
        command.payload.source,
        command.payload.mode,
        command.payload.openIfMissing,
        command.payload.captureVisibilityPolicy,
        command.payload.captureLeaseId,
        command.payload.targetUrl,
        command.payload.foregroundAuthorized === true,
        command.payload.sourceHydrationTimeoutMs,
        command.payload.acquisitionRound,
        readinessScroll, videoLookup, attempt === 0 ? layoutDeadline : null,
        attempt === 0 ? feedReload : null,
      );
      if (readinessScroll?.evidence) prepared.readiness.candidateScroll = readinessScroll.evidence;
      if (Date.now() >= command.payload.adapterDelivery?.expiresAtMs) {
        throw new AkuBridgeError("capture_budget_exhausted", "capture", "Adapter time allowance expired during readiness.");
      }
      let observation = await capturePreparedSource(command, prepared, attempt);
      if (videoLookup && !videoLookup.used && observationEvidenceBlockCount(observation) === 0) {
        const fallback = await collectStructuredFeedFallback(prepared.tab.id, command.payload.source, prepared.readiness, videoLookup, prepared.lease);
        if (fallback?.observation) observation = fallback.observation;
        if (fallback?.diagnostics) observation.coverage.structuredFeedFallback = fallback.diagnostics;
        if (!fallback?.observation) {
          const details = { structuredFeedFallback: fallback?.diagnostics ?? null };
          if (fallback?.diagnostics?.bounded) {
            throw new AkuBridgeError("recapture_scan_limit", "capture", "Instagram lookup reached its scan limit.", details);
          } else if (fallback?.diagnostics?.otherOwnerCount > 0) {
            throw new AkuBridgeError("recapture_target_mismatch", "capture", "Instagram lookup returned other posts.", details);
          }
        }
      }
      if (command.payload.source === "instagram" && prepared.readiness?.instagramDOMReadiness) {
        observation.coverage.instagramDOMReadiness = prepared.readiness.instagramDOMReadiness;
      }
      if (diagnoseNavigation) {
        observation.coverage.windowedNavigation = windowedNavigationForTab(
          prepared.readiness?.windowedNavigation, prepared.opened,
        );
      }
      const recaptureRoute = diagnoseRecaptureRoute
        ? await observeXRecaptureRoute(prepared.tab.id, observation.pageUrl, command.payload.targetUrl)
        : null;
      if (recaptureRoute) observation.coverage.xRecaptureRoute = recaptureRoute;
      if (observationEvidenceBlockCount(observation) === 0) {
        const details = emptyCaptureDiagnostics(observation);
        const targetMissing = diagnoseRecaptureRoute && Boolean(details.xRecaptureSelection);
        throw new AkuBridgeError(
          targetMissing ? "recapture_target_not_observed" : "capture_empty",
          "capture",
          targetMissing
            ? "AkuBridge could not capture the requested X post."
            : `AkuBridge found no usable ${command.payload.source} evidence after the bounded capture.`,
          {
            ...details,
            ...(recaptureRoute ? { xRecaptureRoute: recaptureRoute } : {}),
          },
        );
      }
      if (shouldCloseOpenedSourceTab({
        opened: prepared.opened,
        lifecycle: command.payload.tabLifecycle,
        captureCompleted: true,
      })) {
        await chrome.tabs.remove(prepared.tab.id).catch(() => undefined);
        prepared.closed = true;
        observation.coverage.sourceTabClosedAfterCapture = true;
      }
      const focusOutcome = await prepared.restoreFocus();
      observation.coverage.captureVisibilityPolicy = prepared.captureVisibilityPolicy;
      observation.coverage.captureVisibilityMode = prepared.captureVisibilityMode;
      // Tab preservation is an ownership guarantee, not a focus snapshot.
      // A user may intentionally move focus while capture is running, and
      // Chrome may briefly report the managed window as last-focused. Neither
      // event means that AkuBridge navigated or closed the user's working tab.
      observation.coverage.workingTabPreserved = prepared.workingTabPreserved === true;
      observation.coverage.workingFocusRestored = focusOutcome.restored === true;
      observation.coverage.captureSurfaceLifecycle = prepared.lifecycleEvents ?? [];
      return observation;
    } catch (error) {
      const sourcePolicy = sourceDefinition(command.payload.source);
      const retry = !prepared?.renderTrial && !error?.feedReloadAttempted && !prepared?.readiness?.managedFeedReload &&
        !error?.linkedInReplacement && !prepared?.readiness?.linkedInReadiness?.replacement &&
        !(Date.now() >= command.payload.adapterDelivery?.expiresAtMs) && shouldRetrySourceTab({
        error,
        acquisitionRound: command.payload.acquisitionRound ?? 1,
        attempt,
        ownership: prepared?.ownership ?? null,
        emptyObservationRecovery: sourcePolicy?.captureRecovery?.emptyObservation ?? null,
      });
      if (!retry) {
        if (prepared?.pageContext) {
          error.details = { ...error.details, pageContext: prepared.pageContext };
        }
        if (diagnoseNavigation) {
          error.details = {
            ...error.details,
            windowedNavigation: prepared
              ? windowedNavigationForTab(prepared.readiness?.windowedNavigation, prepared.opened)
              : error.details?.windowedNavigation ?? error.details?.causeDetails?.windowedNavigation ??
                { state: "unavailable" },
          };
        }
        if (prepared?.lifecycleEvents?.length) {
          error.captureSurfaceLifecycle = prepared.lifecycleEvents;
        }
        throw error;
      }
      if (error?.code === "capture_empty" && prepared?.ownership === "managed") {
        await chrome.tabs.reload(prepared.tab.id);
        await waitForTabComplete(prepared.tab.id, 20_000);
      }
    } finally {
      if (prepared) {
        prepared.renderTrial?.finish();
        await prepared.restoreFocus();
        if (prepared.closeOnExit && !prepared.closed) {
          await chrome.tabs.remove(prepared.tab.id).catch(() => undefined);
          prepared.closed = true;
        }
      }
    }
  }
}

function windowedNavigationForTab(navigation, opened) {
  return {
    ...(navigation ?? { state: "unavailable" }),
    tabOpenedForCapture: opened === true,
  };
}

async function observeXRecaptureRoute(tabId, observedUrl, targetUrl) {
  let tabUrl;
  try {
    tabUrl = (await chrome.tabs.get(tabId)).url;
  } catch {
    // The tab may already be gone. The observation is a lower-confidence fallback.
  }
  const source = tabUrl ? "tab" : observedUrl ? "observation" : "unavailable";
  return { source, kind: xRecaptureRouteKind(tabUrl || observedUrl, targetUrl) };
}

function xRecaptureRouteKind(value, targetUrl) {
  try {
    const url = new URL(value);
    if (url.origin !== "https://x.com" || url.username || url.password) return "outside_x";
    const id = xStatusIdFromPath(url.pathname);
    if (id) return id === xStatusIdFromPath(new URL(targetUrl).pathname) ? "target_status" : "other_status";
    if (/^\/home\/?$/i.test(url.pathname)) return "feed";
    if (/^\/(?:login|i\/flow\/(?:login|signup))(?:\/|$)/i.test(url.pathname)) return "login";
    if (/^\/(?:account\/access|i\/flow\/challenge)(?:\/|$)/i.test(url.pathname)) return "challenge";
    return "other_x";
  } catch {
    return "unavailable";
  }
}

function xStatusIdFromPath(path) {
  return /^\/(?:[\w]{1,15}|i\/web)\/status\/(\d+)(?:\/|$)/i.exec(path)?.[1];
}

async function capturePreparedSource(command, prepared, sourceTabRecoveryCount) {
  await assertTabLease(prepared.lease, "before_capture");
  if (prepared.structuredFeedFallback) {
    const { adapterGrant, adapterDelivery } = command.payload;
    if (adapterGrant?.source === "instagram") {
      // Bootstrap JSON cannot prove overlap with a previously captured DOM.
      if (adapterDelivery?.seq !== 1 || !(adapterDelivery.remainingKeys > 0)) {
        throw new AkuBridgeError("capture_unavailable", "capture", "Instagram fallback cannot resume a delivery.");
      }
      const { snapshots, coverage } = prepared.structuredFeedFallback;
      const snapshot = snapshots[0];
      const limit = Math.min(adapterDelivery.remainingKeys, adapterGrant.maxKeys);
      snapshot.blocks = snapshot.blocks.slice(0, limit);
      snapshot.qualityReports = snapshot.qualityReports.slice(0, limit);
      snapshot.newCandidateCount = coverage.frontier.newCandidateCount = snapshot.blocks.length;
      coverage.discoveredKeys = coverage.observedBlockCount = coverage.candidateCount = snapshot.blocks.length;
    }
    await assertTabLease(prepared.lease, "after_capture");
    prepared.structuredFeedFallback.coverage.structuredFeedFallback =
      prepared.structuredFeedDiagnostics ?? null;
    return prepared.structuredFeedFallback;
  }
  const captureSurface = await inspectCaptureSurface(chrome, prepared.tab.id);
  const tabLifecycle = normalizeSourceTabLifecycle(command.payload.tabLifecycle);
  const request = command.payload;
  const managedInstagram = request.source === "instagram" && request.mode === "catch_up" &&
    request.acquisitionRound === 1 && request.adapterDelivery?.seq === 1 && request.captureLeaseId &&
    request.sameTabMutationAllowed === true && !request.targetUrl && !request.foregroundAuthorized &&
    prepared.opened === true && prepared.ownership === "managed" &&
    prepared.captureVisibilityMode === "managed_window_adaptive" &&
    (prepared.openedTabDisposition ?? tabLifecycle.openedTabDisposition) === "close_after_session" &&
    captureSurface?.available && captureSurface.windowFocused === false;
  const observeNotification = managedInstagram && captureSurface.windowState === "minimized";
  // A normal background window can provide timing evidence only. Leave the
  // minimized-only freshness sampler, click guard and mutation policy intact.
  const observeStart = managedInstagram && sourceTabRecoveryCount === 0 &&
    (observeNotification || captureSurface.windowState === "normal");
  let sampleIndex = 0;
  const sourceFreshness = await recoverSourceFreshness({
    managedFeedReady: prepared.ownership === "managed" && prepared.readiness?.state === "feed_ready",
    source: command.payload.source,
    acquisitionRound: command.payload.acquisitionRound ?? 1,
    backgroundAtDispatch: prepared.freshnessBackgroundAtDispatch ?? prepared.backgroundAtDispatch,
    opened: prepared.opened,
    activatedBeforeRecovery: prepared.activatedForReadiness,
    pendingContentPolicy: command.payload.pendingContentPolicy,
    sameTabMutationAllowed: command.payload.sameTabMutationAllowed,
    activate: prepared.activateForRetry,
    probe: () => probeSourceFreshness(prepared.tab.id, request.source, observeNotification
      ? { start: request.instagramCommandStartMs, index: ++sampleIndex } : undefined),
    reveal: () => revealPendingSourceContent(prepared.tab.id, command.payload),
  });
  const sourcePolicy = sourceDefinition(command.payload.source);
  const structuredCollector = structuredMediaCollectors.get(sourcePolicy?.structuredMediaCollector);
  const xRecaptureTarget = (command.type === "recapture_media" || command.payload.mode === "capture_single_post") && command.payload.source === "x"
    ? command.payload.targetUrl : null;
  const structuredMediaRequestId = structuredCollector
    ? `${command.id}:${sourceTabRecoveryCount}`
    : null;
  const payload = {
    ...command.payload,
    sourceFreshness,
    ...(structuredMediaRequestId ? {
      structuredMediaRequest: {
        requestId: structuredMediaRequestId,
        waitMs: STRUCTURED_MEDIA_DELIVERY_WAIT_MS,
        mode: "parallel_deferred",
      },
    } : {}),
    sourceReadiness: prepared.readiness,
    tabAcquisition: {
      opened: prepared.opened,
      activatedForReadiness: prepared.activatedForReadiness,
      backgroundAtDispatch: prepared.backgroundAtDispatch,
      recoveryCount: sourceTabRecoveryCount,
      ownership: prepared.ownership,
      openedTabDisposition:
        prepared.openedTabDisposition ?? tabLifecycle.openedTabDisposition,
      captureVisibilityPolicy: prepared.captureVisibilityPolicy,
      captureVisibilityMode: prepared.captureVisibilityMode,
      captureSurface,
      ...(observeStart && { notificationTiming: "unavailable" }),
    },
  };
  if (observeStart && observeNotification && prepared.recoverInstagramPrompt && command.instagramOwner &&
      command.type === "collect_visible" && request.adapterGrant?.source === "instagram" &&
      request.adapterGrant.version === 2 && prepared.readiness?.state === "feed_ready") {
    prepared.renderTrial = await instagramPilot.take();
    if (prepared.renderTrial) {
      prepared.renderAccessRevision = sourceAccessRevision;
      payload.tabAcquisition.renderPilot = true;
    }
  }
  const collect = () => collectFromTabWithDeadline(prepared.tab.id, payload, observeStart ? prepared : null);
  const response = structuredCollector
    ? (await captureWithParallelStructuredMedia({
        capture: collect,
        collect: () => collectStructuredMediaWithinBudget({
          collector: xRecaptureTarget
            ? tabId => structuredCollector(tabId, xRecaptureTarget)
            : structuredCollector,
          tabId: prepared.tab.id,
          budgetMs: STRUCTURED_MEDIA_COLLECTION_BUDGET_MS,
        }),
        deliver: (evidence) => deliverStructuredMediaEvidence(
          prepared.tab.id,
          structuredMediaRequestId,
          evidence,
        ),
      })).response
    : await collect();
  if (response?.pageSample) {
    prepared.pageContext = { start: prepared.pageContext?.start ?? null, end: response.pageSample };
  }
  if (!response?.ok) {
    if (response?.code === "challenge_required") {
      const challengeCategory = accessChallengeCategory(response.challengeCategory);
      throw new AkuBridgeError(
        "challenge_required",
        "capture",
        accessChallengeMessage(challengeCategory),
        { source: command.payload.source, challengeCategory },
      );
    }
    if (command.payload.source === "linkedin" && response?.continuation) {
      throw new AkuBridgeError("frontier_mismatch", "capture",
        "The linkedin follow-up frontier no longer matched the prior observation.",
        { linkedInContinuation: response.continuation });
    }
    throw new Error(response?.message || "Source content script failed.");
  }
  await assertTabLease(prepared.lease, "after_capture", response.linkedInActions);
  if (prepared.renderTrial) {
    await checkInstagramRendering({
      chrome, managed: managedCaptureWindow, pin: pinFeedDocument, prepared, request,
      coverage: response.observation.coverage,
      allowed: () => prepared.renderAccessRevision === sourceAccessRevision && !commandGuard.isTerminal(command.id) &&
        command.instagramOwner === splitCaptureClient.headers()["X-Aku-Capture-Instance"],
    });
    if (prepared.renderBinding && prepared.lease.feedDocumentId) await assertTabLease(prepared.lease, "after_capture");
  }
  return response.observation;
}

async function collectXStructuredMediaEvidence(tabId, recaptureTarget = null) {
  try {
    const statusId = recaptureTarget
      ? xStatusIdFromPath(new URL(assertRecaptureTarget("x", recaptureTarget)).pathname)
      : null;
    if (recaptureTarget && !/^\d{5,30}$/.test(statusId ?? "")) {
      throw new Error("X structured media recapture requires an exact status ID.");
    }
    const target = { tabId };
    await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      files: ["capture-primitives.js", "shared-dom-engine/browser-runtime.js"],
    });
    const results = await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      func: resolveXStructuredMediaInMainWorld,
      args: [{
        ...(statusId ? { candidateIds: [`x:status:${statusId}`], maxMediaDepth: 16 } : {}),
        maxCandidates: 16,
        maxMediaPerCandidate: 4,
        maxTraversalNodes: 1_500,
        maxDepth: 9,
        playbackFormat: "mp4",
      }],
    });
    return results?.[0]?.result ?? null;
  } catch (error) {
    return {
      runtimeRevision: "x-main-world-media-resolver-v1",
      resolverVersion: "x-structured-media-v1",
      candidates: [],
      diagnostics: {
        status: "unavailable",
        reason: String(error?.message ?? error).slice(0, 300),
      },
    };
  }
}

async function claimCommand(endpoint, token, runId, background = false) {
  const owner = splitCaptureClient.headers()["X-Aku-Capture-Instance"];
  const scope = { endpoint, token, runId, owner };
  const unavailable = dispatchDecision => Object.assign(
    new Error("No queued browser command was available for this run."), { dispatchDecision });
  const hold = dispatchPacing.current(scope, Date.now());
  if (hold) throw unavailable(hold);
  const { response, payload } = await commandTransport.send(scope);
  if (response.status === 204) {
    const decision = readDispatchDecision(response);
    if (!background) reportDispatch("command", decision.state);
    dispatchPacing.remember(scope, decision, Date.now());
    if (!background && decision.notBefore > Date.now() &&
        owner === splitCaptureClient.headers()["X-Aku-Capture-Instance"]) {
      void queueBackgroundSessionPump(endpoint, token, true, owner)
        .catch(error => reportWorkerIssue("pump_after_dispatch", error));
    }
    throw unavailable(decision);
  }
  return payload.command;
}

async function postBridgeResult(endpoint, token, commandId, kind, payload, owner) {
  await commandTransport.send({ endpoint, token, commandId, runId: payload.runId, kind, owner,
    body: globalThis.AkuXReplyDiagnostics.serializeBridgeRequest(payload) });
}

async function postMediaRecaptureResult(endpoint, token, recaptureId, kind, payload, owner) {
  const result = await commandTransport.send({ endpoint, token, recaptureId, kind, owner,
    body: globalThis.AkuXReplyDiagnostics.serializeBridgeRequest(payload) });
  return result.payload;
}

function bridgeHeaders(token, captureHeaders = splitCaptureClient.headers()) {
  return {
    ...captureHeaders,
    "X-Aku-Bridge-Token": token,
    "X-Aku-Bridge-Id": BRIDGE_ID,
    "X-Aku-Bridge-Contract": BRIDGE_CONTRACT_VERSION,
  };
}

async function findOrOpenSourceTab(
  source,
  mode,
  openIfMissing,
  requestedVisibilityPolicy,
  captureLeaseId,
  targetUrl = null,
  foregroundAuthorized = false,
  requestedHydrationTimeoutMs = null,
  acquisitionRound = 1,
  readinessScroll = null,
  videoLookup = null,
  layoutDeadline = null,
  feedReload = null,
) {
  const visibilityPlan = planCaptureVisibility({
    policy: requestedVisibilityPolicy,
    mode,
    foregroundAuthorized,
  });
  const requireVisualHydration = captureRequiresVisualHydration({
    source,
    acquisitionRound,
    targetUrl,
    foregroundAuthorized: visibilityPlan.foregroundAuthorized,
  });
  const readyReusable = visibilityPlan.initialMode === "managed_window" && !targetUrl
    ? await findReadyReusableSourceTab(source)
    : null;
  if (readyReusable) {
    return prepareSourceTab(readyReusable.tab, source, false, {
      ownership: "shared",
      captureVisibilityPolicy: visibilityPlan.policy,
      captureVisibilityMode: "ready_inactive_canonical_tab",
      workingTabPreserved: true,
      openedTabDisposition: "preserve",
      hydrationTimeoutMs: requestedHydrationTimeoutMs,
      requireVisualHydration,
      prevalidatedReadiness: readyReusable.readiness,
      passiveReadyReuse: true,
      lifecycleEvents: [captureSurfaceEvent("reused", source, {
        outcome: "ready_inactive_canonical_tab",
      })],
    });
  }
  let targetCaptureTabId = null;
  if (visibilityPlan.initialMode === "managed_window") {
    const isolatedInstagram = source === "instagram" && mode === "catch_up" && !targetUrl;
    let managed = null;
    let managedLoadAttempt = 0;
    const managedLifecycleEvents = [];
    try {
      while (true) {
        managed = await managedCaptureWindow.prepare(source, {
          openIfMissing,
          leaseId: captureLeaseId,
          windowIsolation: isolatedInstagram ? "per_source" : visibilityPlan.windowIsolation,
        });
        managedLifecycleEvents.push(...(managed.lifecycleEvents ?? []));
        managed.lifecycleEvents.splice(
          0,
          managed.lifecycleEvents.length,
          ...managedLifecycleEvents,
        );
        try {
          if (managed.opened || managed.reset) {
            const navigation = await waitForTabComplete(managed.tab.id, 20_000, {
              source,
              phase: managed.reset ? "canonical_feed_reset" : "managed_surface_created",
            });
            if (navigation.reason === "source_ready") {
              managedLifecycleEvents.push(captureSurfaceEvent("reconciled", source, {
                outcome: "navigation_source_ready",
                elapsedMs: navigation.elapsedMs,
                tabStatus: navigation.tabStatus,
              }));
            }
          }
          if (!targetUrl) {
            const prepared = await prepareSourceTab(
              managed.tab,
              source,
              managed.opened,
              {
                ownership: "managed",
                readinessScroll,
                layoutDeadline,
                recoverHiddenFeed: isolatedInstagram && managed.opened && acquisitionRound === 1 &&
                  managedLoadAttempt === 0 ? managed.recoverHiddenFeed : null,
                captureVisibilityPolicy: visibilityPlan.policy,
                captureVisibilityMode: "managed_window",
                workingTabPreserved: true,
                openedTabDisposition: "close_after_session",
                requireVisualHydration,
                restoreFocus: managed.verifyFocus,
                hydrationTimeoutMs: requestedHydrationTimeoutMs,
                lifecycleEvents: managed.lifecycleEvents,
              },
            );
            prepared.closeOnExit = false;
            return prepared;
          }
          break;
        } catch (error) {
          const recoveryPolicy = sourceDefinition(source)?.captureRecovery;
          const adapterRecovery = error?.details?.readiness?.recoveryHint ?? null;
          if (!shouldRecoverManagedSurface({
            error,
            attempt: managedLoadAttempt,
            opened: managed.opened,
            reset: managed.reset,
            policy: recoveryPolicy,
          })) throw error;
          managedLifecycleEvents.push(captureSurfaceEvent("release_requested", source, {
            outcome: adapterRecovery
              ? "managed_adapter_readiness_retry"
              : "managed_navigation_retry",
            causeCode: error.code,
            recoveryReason: adapterRecovery?.reason ?? null,
            recoveryAttempt: managedLoadAttempt + 1,
          }));
          const releaseOutcome = await managedCaptureWindow.releaseSource(
            source,
            captureLeaseId,
            { retainWindow: false },
          );
          managedLifecycleEvents.push(...(releaseOutcome?.events ?? []));
          if (!managedSurfaceReleaseAllowsRecreate(releaseOutcome)) {
            throw new AkuBridgeError(
              "managed_surface_release_incomplete",
              "cleanup",
              "AkuBridge could not safely recycle the stalled managed source surface.",
              {
                source,
                releaseReason: String(
                  releaseOutcome?.reason ?? releaseOutcome?.mode ?? "unknown",
                ).slice(0, 80),
              },
            );
          }
          managedLifecycleEvents.push(captureSurfaceEvent("reconciled", source, {
            outcome: adapterRecovery
              ? "managed_adapter_readiness_recreated"
              : "managed_navigation_recreated",
            causeCode: error.code,
            recoveryReason: adapterRecovery?.reason ?? null,
            recoveryAttempt: managedLoadAttempt + 1,
          }));
          managedLoadAttempt += 1;
          managed = null;
        }
      }
      let captureTab = managed.tab;
      let captureTabOpened = managed.opened;
      let captureVisibilityMode = "managed_window";
      if (targetUrl) {
        captureTab = await managed.openTargetTab(
          assertRecaptureTarget(source, targetUrl),
        );
        targetCaptureTabId = captureTab.id;
        captureTabOpened = true;
        if (visibilityPlan.foregroundAuthorized) {
          await managed.showForeground({ userAuthorized: visibilityPlan.foregroundAuthorized });
          captureVisibilityMode = "managed_window_foreground";
        }
        await waitForTabComplete(captureTab.id, 20_000);
        if (!visibilityPlan.foregroundAuthorized) {
          await managed.requireFocus("target_loaded");
        }
        captureTab = await chrome.tabs.get(captureTab.id);
      }
      const prepared = await prepareSourceTab(captureTab, source, captureTabOpened, {
        ...(source === "linkedin" && targetUrl && mode === "recapture_media"
          ? { pinFeedDocument: true, recaptureTarget: targetUrl } : {}),
        videoLookup,
        ownership: "managed",
        captureVisibilityPolicy: visibilityPlan.policy,
        captureVisibilityMode,
        workingTabPreserved: true,
        openedTabDisposition: targetUrl ? "close_after_capture" : "close_after_session",
        requireVisualHydration,
        restoreFocus: managed.verifyFocus,
        hydrationTimeoutMs: requestedHydrationTimeoutMs,
        lifecycleEvents: managed.lifecycleEvents,
      });
      prepared.closeOnExit = Boolean(targetUrl);
      return prepared;
    } catch (error) {
      if (managed) await managed.verifyFocus().catch(() => undefined);
      const lifecycleEvents = managed?.lifecycleEvents?.length
        ? [...managed.lifecycleEvents]
        : [...managedLifecycleEvents];
      // Admission evidence belongs to the original failure. Cleanup appends
      // its own receipt and must not erase why preparation was rejected.
      for (const event of error?.captureSurfaceLifecycle ?? []) {
        if (!lifecycleEvents.includes(event)) lifecycleEvents.push(event);
      }
      if (Number.isInteger(targetCaptureTabId)) {
        await chrome.tabs.remove(targetCaptureTabId).catch(() => undefined);
        targetCaptureTabId = null;
      }
      if (!targetUrl) {
        lifecycleEvents.push(captureSurfaceEvent("release_requested", source, {
          outcome: "surface_prepare_failed",
          causeCode: error?.code ?? "bridge_failure",
        }));
        const releaseOutcome = await managedCaptureWindow.releaseSource(
          source,
          captureLeaseId,
          { retainWindow: false },
        ).catch(() => null);
        lifecycleEvents.push(...(releaseOutcome?.events ?? []));
      }
      error.captureSurfaceLifecycle = lifecycleEvents;
      if (["visible_recovery_required", "source_unavailable", "login_required", "challenge_required"].includes(error?.code)) {
        throw error;
      }
      const wrapped = new AkuBridgeError(
        "visible_recovery_required",
        "capture_visibility",
        `Quiet capture could not prepare the managed ${source} surface: ${String(error?.message ?? error)}`,
        {
          source,
          causeCode: error?.code ?? "bridge_failure",
          causeDetails: error?.details ?? null,
        },
      );
      wrapped.captureSurfaceLifecycle = lifecycleEvents;
      throw wrapped;
    }
  }

  const adaptiveFeed = mode === "catch_up" && !targetUrl && visibilityPlan.policy === "adaptive_fidelity";
  const followUp = adaptiveFeed && acquisitionRound > 1;
  if (followUp) {
    const retained = await managedCaptureWindow.retainedFeed(source, captureLeaseId);
    if (retained) {
      return prepareSourceTab(retained, source, false, {
        ownership: "managed", pinFeedDocument: true, captureVisibilityPolicy: visibilityPlan.policy,
        captureVisibilityMode: "managed_window_adaptive", workingTabPreserved: true,
        openedTabDisposition: "close_after_session", requireVisualHydration,
        hydrationTimeoutMs: requestedHydrationTimeoutMs,
        lifecycleEvents: [captureSurfaceEvent("reused", source, { outcome: "managed_feed_retained" })],
      });
    }
  }
  const patterns = matchPatternsFor(source);
  // A transient tab can share an ordinary window with the user's own feed.
  const captureWindowIds = await managedCaptureWindow.windowIds({ includeTransient: !followUp });
  const readerWindowId = await readerWindow.currentWindowId({
    excludedWindowIds: captureWindowIds,
  });
  const tabs = (await chrome.tabs.query({ url: patterns }))
    .filter((candidate) => candidate.windowId !== readerWindowId)
    .filter(candidate => !managedCaptureWindow.isObservationWindow(candidate.windowId));
  const ordinaryTabs = tabs.filter(tab => !captureWindowIds.includes(tab.windowId));
  const selected = chooseSourceTab(followUp ? ordinaryTabs : tabs, { source, mode });
  // A rendered feed may have redirected since the user opened it. Probe only
  // ordinary tabs, without changing canonical URLs or managed window ownership.
  const redirect = !selected && adaptiveFeed &&
    sourceDefinition(source)?.captureReuse?.readyAdaptiveRedirect === true
    ? await findReadyReusableSourceTab(source, ordinaryTabs)
    : null;
  let tab = selected ?? redirect?.tab;
  let opened = false;
  const lifecycleEvents = [];
  if (!openIfMissing) {
    if (!tab) {
      const expectation = mode === "catch_up" ? ` feed tab (${expectedFeedUrl(source)})` : " tab";
      throw new Error(`No open, rendered ${source}${expectation} was found.`);
    }
  } else if (!tab) {
    const isolatedFeed = adaptiveFeed && sourceDefinition(source)?.captureRecovery?.hiddenFeed === "move_isolated_once";
    const managed = await managedCaptureWindow.prepare(source, {
      openIfMissing: true,
      leaseId: captureLeaseId,
      windowIsolation: isolatedFeed ? "per_source" : "shared",
    });
    tab = managed.tab;
    opened = managed.opened;
    let stalled = null;
    const options = {
      ownership: "managed",
      navigationPhase: managed.reset ? "adaptive_feed_reset" : opened ? "adaptive_capture_window_created" : null,
      onHiddenLayout: (lease, deadline) => { stalled = { lease, deadline }; },
      readinessScroll,
      feedReload: adaptiveFeed && opened && !foregroundAuthorized ? feedReload : null,
      captureVisibilityPolicy: visibilityPlan.policy,
      captureVisibilityMode: "managed_window_adaptive",
      recoverHiddenFeed: isolatedFeed && opened && acquisitionRound === 1 ? managed.recoverHiddenFeed : null,
      layoutDeadline,
      workingTabPreserved: true,
      openedTabDisposition: "close_after_session",
      hydrationTimeoutMs: requestedHydrationTimeoutMs,
      requireVisualHydration,
      restoreFocus: managed.verifyFocus,
      lifecycleEvents: managed.lifecycleEvents,
    };
    let prepared;
    try {
      prepared = await prepareSourceTab(tab, source, opened, options);
    } catch (error) {
      if (error?.feedReloadAttempted || error?.details?.readiness?.managedFeedReload ||
          !stalled || source !== "linkedin" || !isolatedFeed || !opened || acquisitionRound !== 1 ||
          !captureLeaseId || error?.code !== "source_readiness_failed") throw error;
      prepared = await replaceHiddenLinkedIn(stalled, captureLeaseId, options, error);
    }
    if (source === "instagram" && isolatedFeed && opened && acquisitionRound === 1) {
      prepared.instagramWindowTiming = managed.instagramWindowTiming;
      if (!managed.lifecycleEvents?.some(e => e.outcome?.startsWith("hidden_feed_window_"))) {
        prepared.recoverInstagramPrompt = options.recoverHiddenFeed;
      }
    }
    prepared.closeOnExit = false;
    return prepared;
  }
  const bridgeOwned = opened || await managedCaptureWindow.isTrackedTab(
    source,
    tab.id,
    captureLeaseId,
  );
  if (redirect) {
    lifecycleEvents.push(captureSurfaceEvent("reused", source, { outcome: "ready_adaptive_redirect" }));
  } else if (!opened && bridgeOwned) {
    lifecycleEvents.push(captureSurfaceEvent("reused", source, {
      isolation: "shared_adaptive",
    }));
  }
  return prepareSourceTab(tab, source, opened, {
    ownership: bridgeOwned ? "managed" : "shared",
    captureVisibilityPolicy: visibilityPlan.policy,
    captureVisibilityMode: "same_window",
    ...(redirect && {
      workingTabPreserved: true,
      prevalidatedReadiness: redirect.readiness,
      passiveReadyReuse: true,
      requireStableFeed: true,
    }),
    openedTabDisposition: bridgeOwned ? "close_after_session" : "preserve",
    hydrationTimeoutMs: requestedHydrationTimeoutMs,
    requireVisualHydration,
    lifecycleEvents,
  });
}

// The caller already reserved 2s for capture. Never start a second recovery
// cycle or rely on URL selection to locate the replacement.
async function replaceHiddenLinkedIn({ lease, deadline }, leaseId, options, original) {
  const started = Date.now();
  const first = original.details.readiness;
  const evidence = { outcome: "skipped", remainingMs: deadline - started,
    firstWaitMs: first.waitMs, layout: first.linkedInPaint.layoutEvidence };
  first.linkedInReadiness.replacement = evidence;
  const skip = reason => {
    evidence.reason = reason;
    throw original;
  };
  // Keep the moved tab under its original lease for ordinary session cleanup.
  if (sourceDefinition("linkedin")?.captureRecovery?.hiddenFeedReplacement !== true) return skip("disabled");
  const canStart = () => Number.isFinite(deadline) && deadline - Date.now() >= 5_000;
  if (!canStart()) skip("budget");
  let refusal = "release_unverified";
  const verify = async tab => {
    if (!canStart() || tab.id !== lease.tabId || tab.windowId !== lease.windowId ||
        tab.url !== lease.boundUrl) return false;
    if (!await sourceAccessGranted(chrome, "linkedin")) {
      refusal = "permission";
      return false;
    }
    await assertTabLease(lease, "readiness");
    return canStart();
  };
  let fresh;
  let phase = "release";
  try {
    const released = await managedCaptureWindow.releaseHiddenLinkedIn(leaseId, lease.tabId, verify);
    if (!released?.released || released.closedTabs !== 1 || released.preservedUserTabs) {
      skip(canStart() ? refusal : "budget");
    }
    if (!await sourceAccessGranted(chrome, "linkedin")) skip("permission");
    if (!canStart()) skip("budget");
    phase = "create";
    fresh = await managedCaptureWindow.prepare("linkedin", {
      openIfMissing: true, leaseId, windowIsolation: "per_source", freshUntil: deadline - 2_000,
    });
    if (!fresh.opened || fresh.tab.id === lease.tabId) skip("not_new");
    phase = "readiness";
    const next = await prepareSourceTab(fresh.tab, "linkedin", true, {
      ...options, navigationPhase: "adaptive_capture_window_created", retryUntil: deadline,
      layoutDeadline: null, onHiddenLayout: null, recoverHiddenFeed: null,
      readinessScroll: null, pinFeedDocument: true, restoreFocus: fresh.verifyFocus,
      lifecycleEvents: [...options.lifecycleEvents, ...(released.events ?? []), ...fresh.lifecycleEvents],
    });
    if (Date.now() >= deadline) skip("budget");
    evidence.outcome = "ready";
    next.readiness.linkedInReadiness.replacement = evidence;
    // Keep phase totals consistent. Navigation and cleanup remain worker time.
    next.readiness.linkedInReadiness.beforeMs += first.waitMs;
    next.readiness.waitMs += first.waitMs;
    return next;
  } catch (error) {
    error.linkedInReplacement = true;
    if (error !== original) {
      evidence.outcome = "failed";
      evidence.reason = phase;
      error.details = { ...error.details, linkedInReplacement: evidence };
    }
    throw error;
  } finally {
    evidence.elapsedMs = Date.now() - started;
  }
}

async function findReadyReusableSourceTab(source, adaptiveTabs = null) {
  if (!adaptiveTabs && sourceDefinition(source)?.captureReuse?.readyInactiveCanonicalTab !== true) {
    return null;
  }
  const tabs = adaptiveTabs ?? await chrome.tabs.query({ url: matchPatternsFor(source) });
  const readyRedirect = tab => Number.isInteger(tab?.id) && Number.isInteger(tab.windowId) &&
    !tab.discarded && !tab.pendingUrl && tab.status === "complete" &&
    globalThis.AkuSourceFeedRoutes.matchesManagedFeed(source, tab.url) &&
    !isCanonicalFeedUrl(tab.url, source);
  const candidates = tabs
    .filter(tab => !managedCaptureWindow.isObservationWindow(tab.windowId))
    .filter(adaptiveTabs ? readyRedirect : tab => tab.active !== true && isCanonicalFeedUrl(tab.url, source))
    .sort((left, right) => Number(right.lastAccessed ?? 0) - Number(left.lastAccessed ?? 0))
    .slice(0, 3);
  const expected = bridgeCapabilities();
  for (const tab of candidates) {
    const readiness = adaptiveTabs
      ? await probeRegisteredSourceReadiness(tab.id, source, true)
      : await probeSourceReadiness(tab.id, source, true).catch(() => null);
    if (
      readiness?.runtimeRevision === expected.runtimeRevision &&
      readiness?.adapterVersion === expected.adapterVersions[source] &&
      readiness.state === "feed_ready" &&
      readiness.feedRootPresent === true &&
      readiness.visualHydrationReady === true &&
      Number(readiness.visibleSelectorCandidateCount ?? 0) > 0
    ) {
      if (adaptiveTabs) {
        const current = await chrome.tabs.get(tab.id).catch(() => null);
        if (!readyRedirect(current) || current.id !== tab.id || current.windowId !== tab.windowId ||
            current.url !== tab.url) continue;
      }
      const { pageSample, ...ready } = readiness;
      if (pageSample) ready.pageContext = { start: pageSample, end: pageSample };
      return { tab, readiness: ready };
    }
  }
  return null;
}

async function deliverStructuredMediaEvidence(tabId, requestId, evidence) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, {
        type: "AKU_BROWSER_STRUCTURED_MEDIA_READY",
        requestId,
        evidence,
      });
      if (response?.ok) return true;
    } catch {
      // A stale content-script generation may be reinjected by the parallel capture path.
    }
    if (attempt === 0) await delay(50);
  }
  return false;
}

async function collectFacebookStructuredMediaEvidence(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: resolveFacebookStructuredMediaInMainWorld,
      args: [{
        maxCandidates: 16,
        maxScripts: 32,
        maxScriptBytes: 256_000,
        maxTotalBytes: 2_000_000,
        maxTraversalNodes: 20_000,
        maxDepth: 40,
      }],
    });
    return results?.[0]?.result ?? null;
  } catch (error) {
    return {
      runtimeRevision: "facebook-main-world-media-resolver-v1",
      resolverVersion: "facebook-structured-video-v1",
      candidates: [],
      diagnostics: {
        status: "unavailable",
        reason: String(error?.message ?? error).slice(0, 300),
      },
    };
  }
}

async function collectInstagramStructuredMediaEvidence(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: resolveInstagramStructuredMediaInMainWorld,
      args: [{
        maxCandidates: 16,
        maxMediaPerCandidate: 20,
        maxScripts: 48,
        maxDocumentScripts: 96,
        maxScriptBytes: 512_000,
        maxTotalBytes: 2_000_000,
        maxTraversalNodes: 20_000,
        maxDepth: 40,
      }],
    });
    return results?.[0]?.result ?? null;
  } catch (error) {
    return {
      runtimeRevision: "instagram-main-world-media-resolver-v2",
      resolverVersion: "instagram-structured-carousel-v2",
      candidates: [],
      diagnostics: {
        status: "unavailable",
        reason: String(error?.message ?? error).slice(0, 300),
      },
    };
  }
}

async function collectLinkedInStructuredMediaEvidence(tabId, request = {}) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: resolveLinkedInStructuredMediaInMainWorld,
      args: [{
        candidateIds: (Array.isArray(request.candidateIds) ? request.candidateIds : [])
          .filter((value) => /^linkedin:(?:activity|ugcpost|share):\d{5,30}$/i.test(String(value ?? "")))
          .slice(0, 4),
        playerIds: (Array.isArray(request.playerIds) ? request.playerIds : [])
          .map((value) => String(value ?? "").trim().slice(0, 240))
          .filter(Boolean)
          .slice(0, 4),
        maxCandidates: 16,
        maxPlayers: 16,
        maxTraversalNodes: 3_000,
        maxDepth: 10,
      }],
    });
    return results?.[0]?.result ?? null;
  } catch (error) {
    return {
      runtimeRevision: "linkedin-main-world-media-resolver-v1",
      resolverVersion: "linkedin-main-world-video-v1",
      candidates: [],
      diagnostics: {
        status: "unavailable",
        firstRejection: "resolver_unavailable",
      },
    };
  }
}

function assertRecaptureTarget(source, rawUrl) {
  const url = new URL(rawUrl);
  if (!isNativePostUrl(url.href, source)) throw new Error("Media recapture target is not a supported native post URL.");
  url.hash = "";
  return url.href;
}

async function completeFeedDocumentId(lease, stage = "readiness", actions) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: lease.tabId, frameIds: [0] },
    func: expected => location.href !== expected ? "url_changed"
      : document.readyState !== "complete" ? "incomplete" : true,
    args: [lease.boundUrl],
  });
  if (frame?.frameId !== 0 || frame.result !== true || !frame.documentId) {
    const reason = frame?.frameId === 0 && ["url_changed", "incomplete"].includes(frame.result)
      ? frame.result : "unverified_frame";
    throw new AkuBridgeError("wrong_page", lease.source === "linkedin" ? stage : "readiness",
      "The managed feed document changed or is incomplete.",
      lease.source === "linkedin" ? linkedInLeaseDetails(lease, stage, actions, reason, frame?.documentId) : {});
  }
  return frame.documentId;
}

async function pinFeedDocument(tab, source, opened) {
  const lease = createTabLease(tab, source, opened, true);
  return Object.freeze({ ...lease, feedDocumentId: await completeFeedDocumentId(lease) });
}

async function prepareSourceTab(tab, source, opened, options = {}) {
  const trace = { phase: "navigation", recovery: "not_attempted" };
  try {
    if (options.navigationPhase) {
      const timeout = options.retryUntil ? Math.min(20_000, options.retryUntil - Date.now()) : 20_000;
      if (timeout <= 0) throw new AkuBridgeError("capture_budget_exhausted", "readiness", "Recovery window expired.");
      await waitForTabComplete(tab.id, timeout, { source, phase: options.navigationPhase });
      tab = await chrome.tabs.get(tab.id);
    }
    trace.phase = "lease";
    return await prepareLoadedSourceTab(tab, source, opened, options, trace);
  } catch (error) {
    if (Array.isArray(options.lifecycleEvents)) {
      await recordPreparationFailure(chrome, tab.id, source, error, options.lifecycleEvents, trace)
        .catch(() => undefined);
    }
    throw error;
  }
}

async function prepareLoadedSourceTab(tab, source, opened, options, trace) {
  let lease = createTabLease(tab, source, opened, options.requireStableFeed);
  if (options.pinFeedDocument) lease = await pinFeedDocument(tab, source, opened);
  trace.phase = "readiness";
  const startedAt = Date.now();
  const backgroundAtDispatch = tab.active !== true;
  let activatedForReadiness = false;
  const requireVisualHydration = options.requireVisualHydration ?? sourceRequiresVisualHydration(source);
  let previousActiveTabId = null;
  const activate = async () => {
    if (previousActiveTabId === null) {
      previousActiveTabId = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id ?? null;
    }
    const currentlyActive = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id;
    if (currentlyActive !== tab.id) {
      await chrome.tabs.update(tab.id, { active: true });
      activatedForReadiness = true;
      return true;
    }
    return false;
  };
  let readiness = options.prevalidatedReadiness ?? null;
  const revealCandidate = options.ownership === "managed" && options.readinessScroll
    ? (sample, elapsed, deadline) => options.readinessScroll.attempt(sample, elapsed, deadline,
      (leaseId, reserve) => managedCaptureWindow.withManagedFeed(source, leaseId, tab.id, async current => {
        if (current.windowId !== tab.windowId || !isCanonicalFeedUrl(current.url, source)) return null;
        const pinned = await pinFeedDocument(current, source, opened);
        if (lease.feedDocumentId && lease.feedDocumentId !== pinned.feedDocumentId) return null;
        if (Date.now() + 250 >= deadline) return null;
        lease = pinned;
        reserve();
        return chrome.tabs.sendMessage(tab.id, {
          type: "AKU_BROWSER_REVEAL_READY_CANDIDATE", source, feedUrl: pinned.boundUrl, deadline,
          ...(opened && options.readinessScroll.preserveLeadIn && { preserveLeadIn: true }),
        }, { documentId: pinned.feedDocumentId });
      })) : null;
  const recaptureTarget = options.recaptureTarget;
  const readinessPolicy = sourceDefinition(source)?.readiness ?? {};
  const instagramRecovery = source === "instagram" && opened && options.ownership === "managed" &&
    options.recoverHiddenFeed ? sourceDefinition(source).captureRecovery : null;
  let structuredFeedResult = null;
  const hydrationTimeoutMs = Math.min(sourceHydrationTimeout(source, options.hydrationTimeoutMs),
    options.retryUntil ? options.retryUntil - startedAt : Infinity);
  if (hydrationTimeoutMs <= 0) throw new AkuBridgeError("capture_budget_exhausted", "readiness", "Recovery window expired.");
  const initialTimeoutMs = Math.min(
    readinessPolicy.initialTimeoutMs ?? hydrationTimeoutMs,
    hydrationTimeoutMs,
  );
  // Hold the last second for capture. Neither the move nor a fallback
  // scan may extend the original hydration or delivery allowance.
  const permalinkDeadline = instagramRecovery && !recaptureTarget && !options.videoLookup &&
    Number.isSafeInteger(options.layoutDeadline)
    ? Math.min(startedAt + initialTimeoutMs, options.layoutDeadline - 1_000) : null;
  // Only a newly opened isolated LinkedIn feed can be moved. Its first
  // qualifying hidden sample can arrive after the ordinary activation timeout.
  const isolatedLinkedIn = source === "linkedin" && opened && !backgroundAtDispatch &&
    options.ownership === "managed" && typeof options.recoverHiddenFeed === "function";
  const reload = opened && !backgroundAtDispatch && options.ownership === "managed" &&
    options.feedReload?.source === source ? options.feedReload : null;
  const reloadDeadline = reload && Math.min(startedAt + hydrationTimeoutMs, reload.until);
  let confirmedHidden = false;
  const remaining = () => hydrationTimeoutMs - (Date.now() - startedAt);
  let retryAfterActivationMs = !options.retryUntil && readinessPolicy.retryAfterActivationMs
    ? Math.max(1_000, hydrationTimeoutMs - initialTimeoutMs)
    : 0;
  if (readiness && isSourceCaptureReady(readiness) && (
    !requireVisualHydration || readiness.visualHydrationReady === true
  )) {
    // A source-owned, inactive canonical tab may already be fully rendered.
    // Reuse that evidence without stealing focus merely to repeat readiness.
  } else if (readinessPolicy.activateWhenBackground === true && backgroundAtDispatch) {
    // An inactive tab is not eligible for an isolated window move.
    await activate();
    readiness = await waitForSourceReady(
      tab.id,
      source,
      initialTimeoutMs,
      { requireVisualHydration, revealCandidate },
    );
  } else {
    readiness = await waitForSourceReady(
      tab.id,
      source,
      isolatedLinkedIn || options.retryUntil ? hydrationTimeoutMs : initialTimeoutMs,
      {
        requireVisualHydration, revealCandidate, recaptureTarget,
        stallProbe: reload && source === "x" ? xFeedStallProbe(startedAt, reloadDeadline) : null,
        detectHiddenFeed: isolatedLinkedIn,
        hiddenMoveReserveMs: 1_000,
        instagramHiddenMs: instagramRecovery?.hiddenShellMs,
        instagramPermalinkDeadline: permalinkDeadline,
      },
    );
  }
  // Leave time to probe the same document again. Never move just as the budget expires.
  const instagramMove = instagramRecovery && readiness.instagramDOMReadiness?.hiddenThresholdReached &&
    Date.now() - startedAt + 1_000 < initialTimeoutMs;
  const linkedInMove = isolatedLinkedIn && remaining() > 1_000 && hiddenFeedNeedsRender(readiness);
  const retryActivation = !isolatedLinkedIn && retryAfterActivationMs &&
    !["feed_ready", "login_required", "challenge_required", "source_unavailable", "wrong_page"].includes(readiness.state);
  const paint = { samples: 0, visible: false };
  const moveEvidence = readiness.linkedInMove;
  const timedRecovery = source === "linkedin" && (linkedInMove || retryActivation);
  const beforeRecoveryMs = timedRecovery ? Date.now() - startedAt : 0;
  let recoveryMs = 0;
  if (instagramMove || linkedInMove || retryActivation) {
    const beforeMove = readiness.instagramDOMReadiness;
    const during = instagramMove ? { attempts: 0, samples: [] } : null;
    if (instagramMove || linkedInMove) {
      trace.phase = "window_move";
      trace.recovery = "attempted";
      let pinnedBefore;
      const moved = await options.recoverHiddenFeed(async current => {
        pinnedBefore = await pinFeedDocument(current, source, opened);
        return pinnedBefore.feedDocumentId;
      }, instagramMove ? (start, deadline, inWindow) =>
        sampleInstagramPaint(pinnedBefore, during, start, deadline, inWindow) :
        (start, deadline, inWindow) => sampleLinkedInPaint(pinnedBefore, paint, start, deadline, inWindow));
      trace.recovery = moved ? "moved" : "declined";
      if (moved) {
        tab = moved;
        trace.phase = "document_pin";
        lease = await pinFeedDocument(tab, source, opened);
        if (pinnedBefore && (lease.feedDocumentId !== pinnedBefore.feedDocumentId ||
            lease.boundUrl !== pinnedBefore.boundUrl)) {
          throw new AkuBridgeError("wrong_page", "readiness", "The managed feed document changed during recovery.");
        }
      }
      const budget = instagramMove ? initialTimeoutMs : hydrationTimeoutMs;
      retryAfterActivationMs = Math.max(1, budget - (Date.now() - startedAt));
    }
    if (retryActivation && !instagramMove) {
      trace.phase = "activation";
      await activate();
    }
    if (timedRecovery) recoveryMs = Date.now() - startedAt - beforeRecoveryMs;
    trace.phase = "retry_readiness";
    const firstSample = readiness.pageContext?.start;
    const canCheckLayout = lease.feedDocumentId && Number.isFinite(options.layoutDeadline);
    const stallProbe = linkedInMove && trace.recovery === "moved" && paint.samples > 0 && !paint.visible
      ? linkedInStallProbe(readiness, startedAt, canCheckLayout && paint.samples >= 2) : null;
    const matchArticles = instagramMove && trace.recovery === "moved" && lease.feedDocumentId;
    readiness = await waitForSourceReady(tab.id, source, retryAfterActivationMs, instagramMove ? {
      requireVisualHydration,
      instagramHiddenMs: trace.recovery === "moved" ? instagramRecovery.hiddenAfterMoveMs : undefined,
      instagramPermalinkDeadline: matchArticles ? permalinkDeadline : null,
      onStalledPermalinks: async sample => {
        structuredFeedResult = await collectMatchedInstagramArticles(tab.id, sample, lease, permalinkDeadline);
        return Boolean(structuredFeedResult?.observation);
      },
    } : {
      requireVisualHydration, recaptureTarget, stallProbe,
    });
    if (linkedInMove && canCheckLayout && readiness.earlyReturn?.reason === "persistent_hidden_feed") {
      // Keep the capture reserve and never extend the original hydration budget.
      const deadline = Math.min(startedAt + hydrationTimeoutMs, options.layoutDeadline - 2_000);
      const confirmHidden = readiness.earlyReturn.earlyLayout
        ? sample => stallProbe(sample, Date.now())?.earlyLayout === true : null;
      if (deadline - Date.now() >= 750) {
        trace.phase = "layout_retry";
        const retry = await retryLinkedInLayout(lease, deadline, requireVisualHydration, confirmHidden);
        if (retry.sample) readiness = { ...retry.sample, pageContext: readiness.pageContext };
        paint.layoutRetry = retry.outcome;
        paint.layoutEvidence = retry.evidence;
        if (retry.evidence.reason === "still_hidden" && retry.evidence.resizeDispatched &&
            trace.recovery === "moved") {
          options.onHiddenLayout?.(lease, deadline);
          confirmedHidden = true;
        }
      } else paint.layoutRetry = "budget";
      // An early resize is provisional. On progress, missing evidence or a
      // skipped resize, let the same document finish rendering without another move.
      if (confirmHidden && readiness.earlyReturn && paint.layoutEvidence?.reason !== "still_hidden" && remaining() > 0) {
        trace.phase = "retry_readiness";
        readiness = await waitForSourceReady(tab.id, source, remaining(), { requireVisualHydration, recaptureTarget });
      }
    }
    if (linkedInMove) readiness.linkedInPaint = { ...paint };
    if (instagramMove) {
      readiness.instagramDOMReadiness = {
        ...readiness.instagramDOMReadiness,
        recovery: { outcome: trace.recovery, before: beforeMove, during, totalWaitMs: Date.now() - startedAt },
      };
    }
    if (firstSample) readiness.pageContext = { start: firstSample, end: readiness.pageContext?.end ?? null };
  }
  if (reload && (confirmedHidden || readiness.earlyReturn?.reason === "persistent_missing_identity")) {
    trace.phase = "feed_reload";
    // Only pin X after confirming a stall. LinkedIn already pinned its moved document.
    try {
      const pinned = lease.feedDocumentId ? lease : await pinFeedDocument(tab, source, opened);
      const result = await reloadStalledFeed({ chrome, managed: managedCaptureWindow, plan: reload,
        lease: pinned, readiness, deadline: reloadDeadline, delay });
      if (result.lease) {
        tab = result.tab;
        lease = result.lease;
        await assertTabLease(lease, "readiness");
      }
      // Resume ordinary polling on progress, but never continue after a lost
      // permission, ownership or focus check.
      if (result.lease || result.evidence.reason === "state_changed" ||
          (source === "x" && result.evidence.reason === "budget")) {
        const left = reloadDeadline - Date.now();
        if (left > 0) {
          readiness = await waitForSourceReady(tab.id, source, left, { requireVisualHydration, revealCandidate });
        }
      }
      if (result.lease) {
        const ready = Date.now() < reloadDeadline && readiness.state === "feed_ready" &&
          readiness.visibleSelectorCandidateCount > 0 && (!requireVisualHydration || readiness.visualHydrationReady === true);
        if (ready) {
          const stillOwned = await managedCaptureWindow.withManagedFeed(source, reload.leaseId, tab.id,
            current => current.windowId === lease.windowId && current.url === lease.boundUrl, { minimizedOnly: true });
          if (!stillOwned || !await sourceAccessGranted(chrome, source)) {
            throw new AkuBridgeError("source_readiness_failed", "readiness",
              "The refreshed feed lost its managed owner.", { source,
                managedFeedReload: { ...result.evidence, outcome: "failed", reason: "owner_changed" } });
          }
        }
        result.evidence.outcome = ready ? "ready" : "unresolved";
      }
      readiness.managedFeedReload = result.evidence;
    } catch (error) {
      error.feedReloadAttempted = true;
      throw error;
    }
  }
  const { pageContext } = readiness;
  if (options.readinessScroll?.evidence) readiness.candidateScroll = options.readinessScroll.evidence;
  delete readiness.pageContext;
  readiness.waitMs = Date.now() - startedAt;
  if (source === "linkedin") {
    readiness.linkedInReadiness = {
      version: 1,
      path: linkedInMove ? trace.recovery : retryActivation ? "activation" : "direct",
      beforeMs: timedRecovery ? beforeRecoveryMs : readiness.waitMs,
      moveMs: linkedInMove ? recoveryMs : 0,
      activationMs: retryActivation ? recoveryMs : 0,
      afterMs: timedRecovery ? readiness.waitMs - beforeRecoveryMs - recoveryMs : 0,
      ...(linkedInMove && moveEvidence),
      ...(paint.layoutRetry && { layoutRetry: paint.layoutRetry }),
      outcome: readiness.earlyReturn?.reason ?? readiness.state,
    };
  }
  const captureReady = isSourceCaptureReady(readiness) && readiness.managedFeedReload?.outcome !== "unresolved";
  if (lease.feedDocumentId && (captureReady || structuredFeedResult?.observation ||
      (instagramMove && readiness.state === "selector_mismatch"))) {
    await assertTabLease(lease, "readiness");
  }
  if (!captureReady && !structuredFeedResult) {
    structuredFeedResult = await collectStructuredFeedFallback(tab.id, source, readiness, options.videoLookup, lease);
  }
  const structuredFeedFallback = structuredFeedResult?.observation ?? null;
  if (!captureReady && !structuredFeedFallback) {
    if (options.restoreFocus) await options.restoreFocus();
    else await restoreTabFocus(previousActiveTabId, tab.id);
    const { windowedNavigation, ...readinessDetails } = readiness;
    const details = source === "x"
      ? { source, windowedNavigation: windowedNavigationForTab(windowedNavigation, opened) }
      : { source };
    if (pageContext) details.pageContext = pageContext;
    if (readiness.state === "source_unavailable") {
      throw new AkuBridgeError(
        "source_unavailable",
        "readiness",
        readiness.availability?.message ?? `${sourceLabel(source)} is temporarily unavailable.`,
        { ...details, availability: readiness.availability ?? null },
      );
    }
    if (readiness.state === "challenge_required") {
      const challengeCategory = accessChallengeCategory(readiness.challengeCategory);
      throw new AkuBridgeError(
        "challenge_required",
        "readiness",
        accessChallengeMessage(challengeCategory),
        { ...details, challengeCategory },
      );
    }
    if (readiness.state === "login_required") {
      throw new AkuBridgeError(
        "login_required",
        "readiness",
        `${sourceLabel(source)} requires a signed-in source session.`,
        details,
      );
    }
    const fallback = structuredFeedResult?.diagnostics ?? null;
    if (source === "instagram" && fallback?.outcome === "script_too_large") {
      throw new AkuBridgeError(
        "instagram_feed_script_too_large",
        "readiness",
        "All matching Instagram feed scripts exceeded the per-script length limit " +
        `(${fallback.maxScriptBytes} UTF-16 code units). No JSON was parsed.`,
        { ...details, readiness: readinessDetails, structuredFeedFallback: fallback },
      );
    }
    const rejections = readiness.candidateRejections;
    const rejectionSummary = source === "x" && rejections
      ? `, rejected=${rejections.visibleRejected}, missing-author=${rejections.missingAuthor}, ` +
        `missing-text=${rejections.missingText}, missing-media-or-quote=${rejections.missingMediaOrQuote}, ` +
        `missing-permalink=${rejections.missingPermalink}`
      : "";
    throw new AkuBridgeError(
      "source_readiness_failed",
      "readiness",
      `${sourceLabel(source)} source readiness failed: ${readiness.state} ` +
      `(${readiness.selectorCandidateCount} selector candidates, ` +
      `${readiness.visibleSelectorCandidateCount ?? 0} visible, ` +
      `${readiness.windowVisibleSelectorCandidateCount ?? 0} window-visible, ` +
      `structural=${readiness.structuralCandidateCount ?? 0}, ` +
      `structural-visible=${readiness.visibleStructuralCandidateCount ?? 0}, ` +
      `semantic=${readiness.semanticSelectorCandidateCount ?? 0}, ` +
      `action=${readiness.actionAnchoredCandidateCount ?? 0}, ` +
      `visual=${readiness.visualHydrationReady ?? "not_required"}, ` +
      `avatar=${readiness.hydratedPrimaryAvatarCount ?? 0}/${readiness.primaryAvatarContainerCount ?? 0}, ` +
      `media=${readiness.hydratedMediaContainerCount ?? 0}/${readiness.mediaContainerCount ?? 0}, ` +
      `loading=${readiness.loadingIndicator}, feedRoot=${readiness.feedRootPresent}, ` +
      `scroll=${readiness.scrollContext ?? "unknown"}, ` +
      `document=${readiness.documentReadyState ?? "unknown"}${rejectionSummary}).`,
      {
        ...details,
        readiness: readinessDetails,
        structuredFeedFallback: fallback,
      },
    );
  }
  return {
    tab,
    lease,
    opened,
    backgroundAtDispatch,
    pageContext,
    freshnessBackgroundAtDispatch: options.passiveReadyReuse === true
      ? false
      : backgroundAtDispatch,
    readiness,
    structuredFeedFallback,
    structuredFeedDiagnostics: structuredFeedResult?.diagnostics ?? null,
    activatedForReadiness,
    activateForRetry: activate,
    ownership: options.ownership ?? (opened ? "managed" : "shared"),
    openedTabDisposition: options.openedTabDisposition ?? (opened ? "close_after_session" : "preserve"),
    captureVisibilityPolicy: options.captureVisibilityPolicy ?? "quiet",
    captureVisibilityMode: options.captureVisibilityMode ?? "same_window",
    workingTabPreserved: options.workingTabPreserved === true,
    restoreFocus: options.restoreFocus ?? (() => restoreTabFocus(previousActiveTabId, tab.id)),
    lifecycleEvents: Array.isArray(options.lifecycleEvents) ? options.lifecycleEvents : [],
  };
}

// Only the pinned document may handle this one-shot layout retry. The
// response must independently pass readiness and the normal lease check.
async function retryLinkedInLayout(lease, deadline, requireVisualHydration, confirmHidden = null) {
  await assertTabLease(lease, "readiness");
  const started = Date.now();
  const until = Math.min(deadline, started + 750);
  const evidence = { attempts: 0, replies: 0, resizeDispatched: false, probes: [] };
  const finish = (reason, outcome = "unresolved", sample) => ({
    outcome, sample, evidence: { ...evidence, reason, elapsedMs: Date.now() - started },
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await delay(Math.min(250, Math.max(0, until - Date.now())));
    const left = until - Date.now();
    if (left <= 0) return finish("timeout");
    let timer;
    try {
      evidence.attempts++;
      const response = await Promise.race([
        chrome.tabs.sendMessage(lease.tabId, {
          type: "AKU_BROWSER_LINKEDIN_LAYOUT_RETRY", feedUrl: lease.boundUrl,
          deadline: until, requestLayout: attempt === 0,
        }, { documentId: lease.feedDocumentId }),
        new Promise(resolve => { timer = setTimeout(resolve, left); }),
      ]);
      if (Date.now() >= until) return finish("timeout");
      if (!response) return finish("no_reply");
      evidence.replies++;
      if (attempt === 0) evidence.resizeDispatched = response.resizeDispatched === true;
      if (!response.ok) return finish("rejected");
      const sample = response.sample;
      evidence.probes.push({
        elapsedMs: Date.now() - started,
        state: ["feed_ready", "feed_not_visible", "login_required", "challenge_required",
          "source_unavailable", "wrong_page"].includes(sample?.state) ? sample.state : "other",
      });
      if (sample?.state === "feed_ready" && sample.visibleSelectorCandidateCount > 0 &&
          (!requireVisualHydration || sample.visualHydrationReady === true)) {
        return finish("visible", "recovered", sample);
      }
      if (["login_required", "challenge_required", "source_unavailable", "wrong_page"].includes(sample?.state)) {
        return finish("unavailable", "unavailable", sample);
      }
      if (sample?.state !== "feed_not_visible") return finish("state_changed");
      if (confirmHidden && !confirmHidden(sample)) return finish("suppression_unconfirmed");
      if (evidence.resizeDispatched && (sample.loadingIndicator !== false || sample.availability ||
          sample.recoveryHint || sample.visibleStructuralCandidateCount !== 0 ||
          !hiddenFeedNeedsRender({ ...sample, pageContext: { end: sample.pageSample } }))) {
        return finish("suppression_unconfirmed");
      }
    } catch {
      return finish("message_failed");
    } finally {
      clearTimeout(timer);
    }
  }
  await assertTabLease(lease, "readiness");
  return finish(evidence.resizeDispatched ? "still_hidden" : "resize_unconfirmed");
}

// Paint samples are diagnostic only. The subsequent pinned readiness check
// must independently confirm visibility after the window is minimized.
async function sampleLinkedInPaint(lease, paint, start, deadline, inWindow) {
  if (!lease?.feedDocumentId || !inWindow() || paint.visible) return;
  const response = await chrome.tabs.sendMessage(lease.tabId, {
    type: "AKU_BROWSER_LINKEDIN_PAINT_SAMPLE", feedUrl: lease.boundUrl, deadline,
  }, { documentId: lease.feedDocumentId });
  if (!inWindow() || !response?.ok || typeof response.visible !== "boolean") return;
  paint.samples++;
  const elapsed = Math.max(0, Date.now() - start);
  paint.lastSampleMs = elapsed;
  if (response.visible) paint.firstVisibleMs ??= elapsed;
  paint.visible ||= response.visible;
}

// Only a bound tab can supply a redirect alias. Keep stored targets canonical.
function instagramLookupRoute(url, allowReelsRedirect = false) {
  const match = /^https:\/\/(?:www\.)?instagram\.com\/(p|reel|tv)\/([\w-]{3,80})\/?(?:[?#].*)?$/.exec(url);
  if (match) return { route: match[1], code: match[2] };
  if (allowReelsRedirect) {
    const redirect = /^https:\/\/(?:www\.)?instagram\.com\/reels\/([\w-]{3,80})\/?(?:[?#].*)?$/.exec(url);
    if (redirect) return { route: "reels", code: redirect[1] };
  }
  return { route: /^https:\/\/(?:www\.)?instagram\.com\/reels\//.test(url) ? "reels" : "other" };
}

// A slow renderer must not consume the remaining native readiness window.
// Check the absolute deadline again after each script returns.
async function collectMatchedInstagramArticles(tabId, sample, lease, deadline) {
  const start = Date.now();
  const allowance = Math.min(1_000, deadline - start);
  if (allowance <= 500) return null;
  let timer;
  try {
    return await Promise.race([
      collectStructuredFeedFallback(tabId, "instagram", sample, null, lease, start + allowance),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), allowance); }),
    ]) ?? { observation: null, diagnostics: { attempted: true, outcome: "unverified_article" } };
  } finally {
    clearTimeout(timer);
  }
}

async function collectStructuredFeedFallback(tabId, source, readiness, lookup, lease, articleDeadline = null) {
  const target = lookup && instagramLookupRoute(lookup.url);
  const bound = lookup && lease && instagramLookupRoute(lease.boundUrl, target.route === "reel" || target.route === "p");
  const remaining = () => Math.max(0, Math.min(30_000, Math.floor(lookup.deadline - Date.now())));
  const startRemainingMs = lookup && remaining();
  const summary = () => ({
    targetRoute: target.route,
    boundRoute: bound?.route ?? "missing",
    shortcodeMatch: target.code && bound?.code ? target.code === bound.code : null,
    startRemainingMs,
    remainingMs: remaining(),
  });
  let attempted = false;
  const stop = reason => lookup ? {
    observation: null,
    diagnostics: { attempted, outcome: attempted ? "discarded" : "skipped", reason, videoLookup: summary() },
  } : null;
  let stage = "readiness";
  const emptyVideo = lookup && readiness?.state === "feed_ready" && source === "instagram"
    && sourceDefinition(source)?.captureFallback?.emptyShell === "instagram_structured_feed_v1";
  const matchArticles = !lookup && source === "instagram" && Number.isSafeInteger(articleDeadline) &&
    lease?.feedDocumentId && lease.tabId === tabId && lease.boundUrl === sourceDefinition(source).feedUrl &&
    sourceDefinition(source).captureFallback?.emptyShell === "instagram_structured_feed_v1" &&
    hiddenInstagramState(readiness, true) === "permalinks";
  if (!matchArticles && !emptyVideo && !shouldUseInstagramStructuredFeedFallback({
    source,
    configuredFallback: sourceDefinition(source)?.captureFallback?.emptyShell,
    readiness,
  })) return stop("readiness_ineligible");
  const targetCode = target?.code;
  let documentId;
  if (matchArticles) {
    await assertTabLease(lease, "before_article_lookup");
    if (Date.now() >= articleDeadline) return null;
    documentId = lease.feedDocumentId;
  }
  try {
    if (lookup) {
      if (lookup.used) return stop("already_used");
      if (Date.now() >= lookup.deadline) return stop("deadline_before_lookup");
      if (readiness.documentReadyState !== "complete") return stop("document_incomplete");
      if (readiness.loadingIndicator !== false) return stop("loading_not_excluded");
      if (!lease) return stop("lease_missing");
      if (lease.tabId !== tabId) return stop("tab_mismatch");
      if (!targetCode) return stop("invalid_target");
      if (!bound.code) return stop("unrecognized_tab_route");
      if (bound.code !== targetCode) return stop("shortcode_mismatch");
      lookup.used = true;
      stage = "lease_before_scan";
      await assertTabLease(lease, "before_video_lookup");
      stage = "document_before_scan";
      documentId = await completeFeedDocumentId(lease);
      if (Date.now() >= lookup.deadline) return stop("deadline_before_scan");
    }
    stage = "execute_scan";
    attempted = true;
    const results = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
      world: "MAIN",
      func: resolveInstagramStructuredFeedInMainWorld,
      args: [{
        ...(lookup && { targetCode, deadline: lookup.deadline }),
        ...(matchArticles && { matchArticles: true, deadline: articleDeadline }),
        maxCandidates: 5,
        maxMediaPerCandidate: 20,
        maxScripts: 48,
        maxDocumentScripts: 96,
        maxScriptBytes: 1_024_000,
        maxTotalBytes: 2_000_000,
        maxTraversalNodes: 20_000,
        maxDepth: 40,
        maxCaptionCharacters: 4_000,
      }],
    });
    if (lookup) {
      stage = "lease_after_scan";
      await assertTabLease(lease, "after_video_lookup");
      if (Date.now() >= lookup.deadline) return stop("deadline_after_scan");
      stage = "document_after_scan";
      if (await completeFeedDocumentId(lease) !== documentId) return stop("document_changed");
    }
    stage = "read_result";
    let evidence = results?.[0]?.result ?? null;
    if (matchArticles) {
      const frame = results?.[0];
      if (frame?.frameId !== 0 || frame.documentId !== documentId || Date.now() >= articleDeadline) return null;
      const candidates = evidence?.candidates;
      let matches = [];
      if (Array.isArray(candidates) && candidates.length > 0 && candidates.length <= 5) {
        const [verified] = await chrome.scripting.executeScript({
          target: { tabId, documentIds: [documentId] },
          world: "ISOLATED",
          func: (posts, count) => globalThis.AkuSourceAdapters.get("instagram").matchUnlinkedArticles(posts, count),
          args: [candidates, readiness.structuralCandidateCount],
        });
        if (verified?.frameId !== 0 || verified.documentId !== documentId || Date.now() >= articleDeadline) return null;
        matches = verified.result;
      }
      if (!Array.isArray(matches) || new Set(matches).size !== matches.length ||
          matches.some(i => !Number.isInteger(i) || i < 0 || i >= candidates.length)) return null;
      evidence = { candidates: matches.map(i => candidates[i]), diagnostics: {
        ...evidence?.diagnostics, candidateCount: matches.length, articleMatches: matches.length,
      } };
    }
    const diagnostics = evidence?.diagnostics && typeof evidence.diagnostics === "object"
      ? { ...evidence.diagnostics, attempted: true }
      : { attempted: true, outcome: "no_diagnostics" };
    if (lookup) diagnostics.videoLookup = summary();
    if (!Array.isArray(evidence?.candidates) || evidence.candidates.length === 0) {
      const allOversized = diagnostics.feedScriptCount > 0 &&
        diagnostics.oversizedScriptCount === diagnostics.feedScriptCount &&
        diagnostics.inspectedScriptCount === 0;
      return {
        observation: null,
        diagnostics: { ...diagnostics, outcome: allOversized ? "script_too_large" : "no_candidates" },
      };
    }
    return {
      observation: instagramStructuredFeedObservation(evidence),
      diagnostics: { ...diagnostics, outcome: "candidates_found" },
    };
  } catch (error) {
    if (lookup) {
      if (error && typeof error === "object" && Object.isExtensible(error)) {
        error.details = { ...error.details, structuredFeedFallback: {
          attempted, outcome: "lookup_failed", reason: stage, videoLookup: summary(),
        } };
      }
      throw error;
    }
    return {
      observation: null,
      diagnostics: { attempted: true, outcome: "execution_failed" },
    };
  }
}

function isSourceCaptureReady(readiness) {
  return readiness.state === "feed_ready" || readiness.state === "feed_empty";
}

function linkedInLeaseDetails(lease, stage, actions, reason, documentId) {
  const known = ["menu_open", "embed", "dialog_close", "menu_close", "expand", "collapse", "none"];
  return { source: "linkedin", feedCheck: {
    stage, reason,
    documentChanged: lease.feedDocumentId && documentId ? lease.feedDocumentId !== documentId : null,
    lastAction: known.includes(actions?.lastAction) ? actions.lastAction : "unknown",
    embedAttempted: typeof actions?.embedAttempted === "boolean" ? actions.embedAttempted : null,
    ...(actions?.embedLinkSkipped === true && { embedLinkSkipped: true }),
  } };
}

async function assertTabLease(lease, stage, actions) {
  let tab;
  try {
    tab = await chrome.tabs.get(lease.tabId);
  } catch (error) {
    throw new AkuBridgeError(
      "tab_stale",
      stage,
      `AkuBridge source tab lease expired: ${String(error?.message ?? error)}`,
      { tabId: lease.tabId, source: lease.source },
    );
  }
  const documentId = lease.feedDocumentId ? await completeFeedDocumentId(lease, stage, actions) : null;
  const validation = validateTabLease(lease, tab, documentId);
  if (!validation.valid) {
    throw new AkuBridgeError(
      validation.code,
      stage,
      `AkuBridge source tab lease failed: ${validation.reason}.`,
      lease.source === "linkedin" ? linkedInLeaseDetails(lease, stage, actions, validation.reason, documentId)
        : { tabId: lease.tabId, source: lease.source, boundUrl: lease.boundUrl, currentUrl: tab.url },
    );
  }
}

async function waitForSourceReady(
  tabId,
  source,
  timeoutMs,
  { requireVisualHydration = false, detectHiddenFeed = false, hiddenMoveReserveMs = 0, revealCandidate = null,
    instagramHiddenMs, instagramPermalinkDeadline, onStalledPermalinks, stallProbe, recaptureTarget } = {},
) {
  const startedAt = Date.now();
  const instagramDOM = source === "instagram" ? {
    timeoutMs, samples: 0, visibleSamples: 0, hiddenSamples: 0, focusedSamples: 0,
    firstSeenMs: {}, last: null,
  } : null;
  const checkMove = detectHiddenFeed && source === "linkedin" ? linkedInMoveProbe() : null;
  let inPageRecoveryAttempted = false;
  let hiddenSince = null;
  let hiddenSamples = 0;
  let hiddenSignature, lastHiddenAt;
  let startSample = null;
  let latest = {
    state: "page_shell",
    selectorCandidateCount: 0,
    visibleSelectorCandidateCount: 0,
    structuralCandidateCount: 0,
    visibleStructuralCandidateCount: 0,
    loadingIndicator: false,
    feedRootPresent: false,
    scrollContext: "unknown",
    windowVisibleSelectorCandidateCount: 0,
  };
  while (Date.now() - startedAt < timeoutMs) {
    latest = await probeSourceReadiness(tabId, source, true, recaptureTarget);
    if (instagramDOM && latest.instagramDOM) {
      recordInstagramDOMSample(instagramDOM, latest, Date.now() - startedAt);
    }
    startSample ??= latest.pageSample;
    if (latest.state === "feed_ready" && (
      !requireVisualHydration || latest.visualHydrationReady === true
    )) break;
    if (latest.diagnosis === "dom_contract_mismatch" && latest.visualHydrationReady === true) break;
    if (["login_required", "challenge_required", "source_unavailable", "wrong_page"].includes(latest.state)) break;
    const earlyReturn = stallProbe?.(latest, Date.now());
    if (earlyReturn) {
      latest = { ...latest, earlyReturn };
      break;
    }
    if (instagramDOM && instagramHiddenMs) {
      const permalinkMs = sourceDefinition(source).captureRecovery?.hiddenShellMs;
      const reserveMs = onStalledPermalinks ? 500 : permalinkMs + 1_000;
      const kind = hiddenInstagramState(latest, Date.now() + reserveMs < instagramPermalinkDeadline);
      if (kind) {
        const now = Date.now();
        const signature = [kind, latest.structuralCandidateCount, latest.visibleStructuralCandidateCount].join(":");
        if (signature !== hiddenSignature || (kind === "permalinks" && (now - lastHiddenAt > 500 || now < lastHiddenAt))) {
          hiddenSince = now;
          hiddenSamples = 0;
        }
        hiddenSignature = signature;
        lastHiddenAt = now;
        hiddenSamples++;
        const threshold = kind === "permalinks" ? permalinkMs : instagramHiddenMs;
        if (hiddenSamples >= 3 && now - hiddenSince >= threshold) {
          if (kind === "permalinks" && onStalledPermalinks) {
            // Scan once. A miss leaves all remaining time for native links.
            instagramPermalinkDeadline = null;
            if (await onStalledPermalinks(latest)) break;
            continue;
          }
          instagramDOM.hiddenThresholdReached = true;
          if (kind === "permalinks") instagramDOM.permalinkStalled = true;
          break;
        }
      } else {
        hiddenSignature = undefined;
        hiddenSince = null;
        hiddenSamples = 0;
      }
    }
    if (checkMove) {
      const elapsed = Date.now() - startedAt;
      const move = checkMove(latest, elapsed);
      if (move && elapsed + hiddenMoveReserveMs < timeoutMs) {
        latest = { ...latest, linkedInMove: move };
        break;
      }
    }
    if (!inPageRecoveryAttempted && latest.recoveryHint?.inPageAction) {
      inPageRecoveryAttempted = true;
      await recoverSourceReadiness(tabId, source, latest).catch(() => null);
    } else if (!inPageRecoveryAttempted && revealCandidate) {
      await revealCandidate(latest, Date.now() - startedAt, startedAt + timeoutMs);
    }
    await delay(Math.min(250, Math.max(0, timeoutMs - (Date.now() - startedAt))));
  }
  const { pageSample, instagramDOM: lastDOMSample, ...readiness } = latest;
  if (startSample) readiness.pageContext = { start: startSample, end: pageSample ?? null };
  const waitMs = Date.now() - startedAt;
  if (instagramDOM?.samples) {
    readiness.instagramDOMReadiness = { ...instagramDOM, waitMs, finalSampleAvailable: Boolean(lastDOMSample) };
  }
  return { ...readiness, waitMs };
}

function hiddenInstagramState(sample, allowPermalinks) {
  const dom = sample.instagramDOM;
  const page = sample.pageSample;
  const navigation = page?.documentNavigation;
  if (sample.documentReadyState !== "complete" || sample.loadingIndicator !== false ||
      sample.feedRootPresent !== true || sample.availability || sample.selectorCandidateCount !== 0 ||
      sample.visibleSelectorCandidateCount !== 0 || dom?.visibility !== "hidden" || dom.focused !== false ||
      dom.permalinkLinks !== 0 || page?.complete !== true || page.route !== "feed" || page.notice ||
      navigation?.route !== "feed" || navigation.matchesCurrent !== true || navigation.httpStatus !== 200) return null;
  if (sample.state === "selector_mismatch" && sample.diagnosis === "feed_state_unverified" &&
      sample.structuralCandidateCount === 0 && dom.articles === 0) return "shell";
  const layout = sample.layout;
  if (allowPermalinks && sample.state === "feed_hydrating" && sample.diagnosis === "post_permalink_unhydrated" &&
      sample.visibleStructuralCandidateCount > 0 && dom.articles === sample.structuralCandidateCount &&
      dom.articles > 0 && dom.articles <= 5 && layout?.complete === true && layout.candidateCount === dom.articles &&
      Array.isArray(layout.samples) && layout.samples.length === dom.articles &&
      layout.samples.every(s => s?.tag === "article" && s.busy === false) &&
      layout.samples.some(s => s.visible === true && s.hasMedia === true)) return "permalinks";
  return null;
}

async function sampleInstagramPaint(lease, during, start, deadline, inWindow) {
  if (!lease?.feedDocumentId) return;
  during.attempts++;
  const response = await chrome.tabs.sendMessage(lease.tabId, {
    type: "AKU_BROWSER_INSTAGRAM_PAINT_SAMPLE", deadline,
  }, { documentId: lease.feedDocumentId });
  if (!inWindow() || !response?.ok || !response.readiness?.instagramDOM ||
      !Number.isSafeInteger(response.sampledAt) || response.sampledAt < start || response.sampledAt >= deadline) return;
  during.samples.push(instagramDOMSample(response.readiness, response.sampledAt - start));
  during.samples.sort((a, b) => a.elapsedMs - b.elapsedMs);
}

// Times are relative to each phase. Keep no DOM nodes or URLs.
function instagramDOMSample(readiness, elapsedMs) {
  const sample = readiness.instagramDOM;
  const visibility = ["visible", "hidden"].includes(sample.visibility) ? sample.visibility : "unknown";
  const counts = {
    articles: sample.articles,
    permalinkLinks: sample.permalinkLinks,
    structural: readiness.structuralCandidateCount,
    candidates: readiness.selectorCandidateCount,
    visibleCandidates: readiness.visibleSelectorCandidateCount,
  };
  for (const [key, value] of Object.entries(counts)) {
    if (!Number.isSafeInteger(value) || value < 0) counts[key] = null;
  }
  return {
    elapsedMs, visibility, focused: typeof sample.focused === "boolean" ? sample.focused : null,
    main: readiness.feedRootPresent === true, ...counts,
  };
}

function recordInstagramDOMSample(summary, readiness, elapsedMs) {
  const current = instagramDOMSample(readiness, elapsedMs);
  const { visibility, focused, main, elapsedMs: _, ...counts } = current;
  summary.samples++;
  if (visibility === "visible") summary.visibleSamples++;
  if (visibility === "hidden") summary.hiddenSamples++;
  if (focused === true) summary.focusedSamples++;
  if (main) summary.firstSeenMs.main ??= elapsedMs;
  if (visibility === "visible") summary.firstSeenMs.visibleDocument ??= elapsedMs;
  for (const [key, value] of Object.entries(counts)) {
    if (value > 0) summary.firstSeenMs[key] ??= elapsedMs;
  }
  summary.last = current;
}

async function recoverSourceReadiness(tabId, source, readiness) {
  const response = await chrome.tabs.sendMessage(tabId, {
    type: "AKU_BROWSER_RECOVER_SOURCE_READINESS",
    source,
    readiness: {
      state: readiness?.state ?? "page_shell",
      recoveryHint: readiness?.recoveryHint ?? null,
    },
  });
  return response?.ok ? response.recovery ?? null : null;
}

async function probeSourceReadiness(tabId, source, captureLayout = false, recaptureTarget) {
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, {
      type: "AKU_BROWSER_PROBE_SOURCE_READY",
      source,
      captureLayout,
      ...(recaptureTarget ? { recaptureTarget } : {}),
    });
  } catch {
    response = null;
  }
  const expected = bridgeCapabilities();
  const current = response?.readiness;
  if (
    response?.ok &&
    current &&
    current.runtimeRevision === expected.runtimeRevision &&
    current.adapterVersion === expected.adapterVersions[source]
  ) return current;
  await chrome.scripting.executeScript({
    target: { tabId },
    files: SOURCE_SCRIPT_FILES,
  });
  response = await chrome.tabs.sendMessage(tabId, {
    type: "AKU_BROWSER_PROBE_SOURCE_READY",
    source,
    captureLayout,
    ...(recaptureTarget ? { recaptureTarget } : {}),
  });
  return response?.readiness ?? {
    state: "page_shell",
    selectorCandidateCount: 0,
    visibleSelectorCandidateCount: 0,
    structuralCandidateCount: 0,
    visibleStructuralCandidateCount: 0,
  };
}

async function probeSourceSessions() {
  const observedAt = new Date().toISOString();
  const sessions = {};
  for (const source of sourceIds()) {
    const tabs = await chrome.tabs.query({ url: matchPatternsFor(source) }).catch(() => []);
    const candidates = tabs
      .filter(tab => Number.isInteger(tab?.id) && !managedCaptureWindow.isObservationWindow(tab.windowId))
      .sort((left, right) => Number(right.active) - Number(left.active) ||
        Number(right.lastAccessed ?? 0) - Number(left.lastAccessed ?? 0))
      .slice(0, SOURCE_SESSION_MAX_TABS);
    const observations = [];
    for (const tab of candidates) {
      const readiness = await probeSourceReadiness(tab.id, source).catch(() => null);
      observations.push({
        tab,
        readiness: tab.status && tab.status !== "complete"
          ? { state: "loading" }
          : readiness,
      });
    }
    const state = observations.length === 0
      ? "not_observed"
      : sourceSessionStateForTabs(observations);
    sessions[source] = createSourceSessionObservation({
      source,
      state,
      observedAt,
      tabCount: observations.length,
      detail: state === "not_observed"
        ? "No existing source tab was observed."
        : state === "unknown"
          ? "Existing source tab did not expose a conclusive readiness state."
          : null,
    });
  }
  return sessions;
}

async function openSourceFeed(source, separateWindow = false, sourceIntent) {
  if (!sourceIds().includes(source)) {
    throw new Error("Source is not in the AkuBrowser allowlist.");
  }
  const definition = sourceDefinition(source);
  if (!definition?.feedUrl) throw new Error("Source has no canonical feed URL.");
  if (!await sourceAccessGranted(chrome, source)) {
    const permissionUrl = chrome.runtime.getURL(
      `source-permission.html?source=${encodeURIComponent(source)}`,
    );
    const tab = separateWindow
      ? await openSourceWindow(chrome, permissionUrl, sourceIntent)
      : await chrome.tabs.create({ url: permissionUrl, active: true });
    return {
      source,
      state: "permission_required",
      url: tab?.url ?? permissionUrl,
    };
  }
  const tab = separateWindow
    ? await openSourceWindow(chrome, definition.feedUrl, sourceIntent)
    : await chrome.tabs.create({ url: definition.feedUrl, active: true });
  return { source, state: "source_opened", url: tab?.url ?? definition.feedUrl };
}

async function openNativePostInReaderWindow(source, value, readerIntent = null) {
  if (!sourceIds().includes(source)) {
    throw new Error("Native reader source is not in the AkuBrowser allowlist.");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Native reader URL is invalid.");
  }
  if (sourceForUrl(url.href) !== source || !isNativePostUrl(url.href, source)) {
    throw new Error("Native reader URL is not an allowlisted post for this source.");
  }
  const observation = latestReaderObservation = {};
  const result = await readerWindow.open(url.href, {
    excludedWindowIds: await managedCaptureWindow.windowIds(),
    readerIntent: readerIntent && {
      ...readerIntent,
      current: () => latestReaderObservation === observation && readerIntent.current?.() !== false,
    },
  });
  // Foreground activation has its own short ticket. Never wait for content before it.
  const readerContent = result.foreground === "manual_required" ? null
    : await waitForReaderContent(chrome, result, url.href, source, {
        reuseTrace: readerIntent?.reuseTrace,
        current: () => latestReaderObservation === observation && readerIntent?.current?.() !== false,
      });
  return {
    source,
    state: "native_post_opened",
    url: url.href,
    ...(readerContent ? { readerContent } : {}),
    ...(result.foreground === "manual_required"
      ? { foreground: "manual_required", ...(typeof result.message === "string" ? { message: result.message.slice(0, 512) } : {}) }
      : {}),
  };
}

let latestReaderObservation;

async function probeSourceFreshness(tabId, source, notificationSample) {
  const expectedRevision = "source-freshness-runtime-v2";
  const message = {
    type: "AKU_BROWSER_PROBE_SOURCE_FRESHNESS",
    source,
    ...(notificationSample ? { notificationSample } : {}),
  };
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, message);
  } catch {
    response = null;
  }
  throwAccessChallenge(response, source, "freshness");
  if (response?.ok && response.freshness?.runtimeRevision === expectedRevision) {
    return response.freshness;
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: SOURCE_SCRIPT_FILES,
  });
  response = await chrome.tabs.sendMessage(tabId, message);
  throwAccessChallenge(response, source, "freshness");
  if (!response?.ok || response.freshness?.runtimeRevision !== expectedRevision) {
    throw new Error(response?.message || "Source freshness probe failed.");
  }
  return response.freshness;
}

async function revealPendingSourceContent(tabId, payload) {
  const response = await chrome.tabs.sendMessage(tabId, {
    type: "AKU_BROWSER_REVEAL_PENDING_CONTENT",
    source: payload.source,
    options: {
      timeoutMs: payload.pendingContentTimeoutMs,
      settleMs: payload.pendingContentSettleMs,
    },
  });
  throwAccessChallenge(response, payload.source, "freshness_reveal");
  if (!response?.ok) throw new Error(response?.message || "Pending-content reveal failed.");
  return response.freshness;
}

async function restoreTabFocus(previousActiveTabId, sourceTabId) {
  if (!previousActiveTabId || previousActiveTabId === sourceTabId) {
    return { changed: false, restored: false, preserved: true };
  }
  try {
    const sourceTab = await chrome.tabs.get(sourceTabId);
    const currentlyActive = (await chrome.tabs.query({
      active: true,
      windowId: sourceTab.windowId,
    }))[0]?.id;
    if (currentlyActive !== sourceTabId) {
      return { changed: true, restored: true, preserved: false };
    }
    await chrome.tabs.update(previousActiveTabId, { active: true });
    return { changed: true, restored: true, preserved: false };
  } catch {
    // The user may have closed or moved the previous tab during the bounded capture.
    return { changed: true, restored: false, preserved: false };
  }
}

function sourceLabel(source) {
  return sourceDefinition(source)?.displayName ?? source;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function collectFromTab(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, {
      type: "AKU_BROWSER_COLLECT_VISIBLE",
      payload,
    });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: SOURCE_SCRIPT_FILES,
    });
    // A lost reply does not prove that the first document did no work.
    // A redelivery may read the DOM but cannot repeat a one-shot lookup.
    return chrome.tabs.sendMessage(tabId, {
      type: "AKU_BROWSER_COLLECT_VISIBLE",
      payload: payload.mode === "recapture_media" ? { ...payload, redelivery: true } : payload,
    });
  }
}

async function collectFromTabWithDeadline(tabId, payload, instagram = null) {
  const timeoutMs = Math.max(
    5_000,
    Math.min(60_000, Number(payload.captureTimeoutMs ?? 45_000) + 5_000),
  );
  let timeoutId;
  let diagnostics;
  let progress;
  let capturePayload = payload;
  try {
    const id = crypto.randomUUID();
    progress = captureDiagnostics.begin({ id, tabId, source: payload.source });
    capturePayload = { ...payload, diagnosticAttempt: id };
  } catch { /* Missing diagnostics never prevents capture. */ }
  try {
    diagnostics = globalThis.AkuChromeDiagnostics.createSampler({
      read: () => progress?.documentId() ? chrome.tabs.sendMessage(tabId,
        { type: "AKU_BROWSER_CAPTURE_DIAGNOSTICS", attemptId: capturePayload.diagnosticAttempt },
        { documentId: progress.documentId() }) : null,
      project: response => progress?.pull(response),
      schedule: setTimeout, cancel: clearTimeout, delayMs: timeoutMs - 1_000,
    });
  } catch { /* Diagnostics cannot prevent capture or its deadline. */ }
  try {
    return await Promise.race([
      reloadCoordinator.run(async () => {
        if (progress) {
          try {
            // Piggyback on the existing document binding. The isolated world
            // keeps the clock readings. Only a status enters the capture payload.
            let marks;
            try {
              if (instagram?.lease?.tabId === tabId) marks = instagram.instagramWindowTiming?.(instagram.lease);
            } catch { /* The base progress channel remains independent. */ }
            const frames = await chrome.scripting.executeScript({
              target: { tabId },
              ...(marks ? {
                func: (id, timing) => globalThis.AkuInstagramNotificationStart?.bind(id, timing) === true,
                args: [capturePayload.diagnosticAttempt, marks],
              } : { func: () => true }),
            });
            const frame = frames?.[0];
            const bound = progress.bind(frame?.documentId);
            if (marks && bound && frames.length === 1 && frame.frameId === 0 && frame.result === true &&
                (!instagram.lease.feedDocumentId || instagram.lease.feedDocumentId === frame.documentId)) {
              capturePayload.tabAcquisition.notificationTiming = "bound";
              if (instagram.renderTrial?.valid()) {
                instagram.renderBinding = { attempt: capturePayload.diagnosticAttempt, documentId: frame.documentId };
              }
            }
          } catch { /* Unproved document identity leaves diagnostics unavailable. */ }
        }
        return collectFromTab(tabId, capturePayload);
      }, payload.tabAcquisition?.ownership === "managed"
        ? { kind: "content", leaseId: payload.captureLeaseId, tabId } : null),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          const sample = progress?.latest() ?? diagnostics?.latest();
          const diagnosticDetail = sample ? ` Last content stage: ${JSON.stringify(sample)}.` : "";
          reject(new Error(
            `AkuBridge content capture exceeded its bounded response deadline.${diagnosticDetail}`,
          ));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
    diagnostics?.dispose();
    progress?.dispose();
  }
}

async function waitForTabComplete(tabId, timeoutMs, options = {}) {
  const startedAt = Date.now();
  const existing = await chrome.tabs.get(tabId);
  if (existing.status === "complete") return tabNavigationReady("tab_complete", startedAt, existing);
  const sourcePolicy = sourceDefinition(options.source);
  const navigationMode = sourcePolicy?.navigation?.readinessMode;
  if (navigationMode) {
    return waitForTabCompleteOrSourceReady(tabId, timeoutMs, {
      ...options,
      startedAt,
      navigationMode,
      expectedAdapterVersion: sourcePolicy.adapterVersion,
    });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      callback();
    };
    const timeout = setTimeout(() => {
      void chrome.tabs.get(tabId)
        .catch(() => null)
        .then((latest) => finish(() => reject(tabLoadTimeoutError(latest, startedAt, options))));
    }, timeoutMs);
    function listener(updatedTabId, changeInfo, updatedTab) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      finish(() => resolve(tabNavigationReady("tab_complete", startedAt, updatedTab)));
    }
    chrome.tabs.onUpdated.addListener(listener);
    // Close the get-before-listener race without changing established source behavior.
    void chrome.tabs.get(tabId).then((latest) => {
      if (latest.status === "complete") {
        finish(() => resolve(tabNavigationReady("tab_complete", startedAt, latest)));
      }
    }).catch((error) => finish(() => reject(error)));
  });
}

async function waitForTabCompleteOrSourceReady(
  tabId,
  timeoutMs,
  {
    source,
    phase,
    startedAt,
    navigationMode,
    expectedAdapterVersion,
  },
) {
  const expectedRuntimeRevision = bridgeCapabilities().runtimeRevision;
  let latest = await chrome.tabs.get(tabId);
  while (Date.now() - startedAt < timeoutMs) {
    if (latest.status === "complete") {
      return tabNavigationReady("tab_complete", startedAt, latest);
    }
    const readiness = await probeRegisteredSourceReadiness(tabId, source);
    latest = await chrome.tabs.get(tabId);
    const outcome = navigationReadinessOutcome({
      mode: navigationMode,
      tabStatus: latest.status,
      readiness,
      expectedSource: source,
      expectedAdapterVersion,
      expectedRuntimeRevision,
      canonicalFeed: isCanonicalFeedUrl(latest.url, source),
    });
    if (outcome.ready) return tabNavigationReady(outcome.reason, startedAt, latest);
    await delay(Math.min(250, Math.max(0, timeoutMs - (Date.now() - startedAt))));
  }
  throw tabLoadTimeoutError(latest, startedAt, { source, phase });
}

async function probeRegisteredSourceReadiness(tabId, source, captureLayout = false) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, {
      type: "AKU_BROWSER_PROBE_SOURCE_READY",
      source,
      ...(captureLayout && { captureLayout }),
    });
    return response?.ok ? response.readiness ?? null : null;
  } catch {
    return null;
  }
}

function tabNavigationReady(reason, startedAt, tab) {
  return {
    reason,
    elapsedMs: Date.now() - startedAt,
    tabStatus: tab?.status ?? "closed",
  };
}

function tabLoadTimeoutError(latest, startedAt, options = {}) {
  return new AkuBridgeError(
    "tab_load_timeout",
    "navigation",
    "Source tab did not finish loading in time.",
    {
      source: sourceIds().includes(options.source) ? options.source : null,
      phase: String(options.phase ?? "source_navigation").slice(0, 80),
      elapsedMs: Date.now() - startedAt,
      status: latest?.status ?? "closed",
      canonicalFeed: latest ? isCanonicalFeedUrl(latest.url, options.source) : false,
      observedSource: latest ? sourceForUrl(latest.url) : null,
    },
  );
}

function assertEndpoint(endpoint) {
  if (!isAkuBrowserOrigin(endpoint)) {
    throw new Error("Dispatch rejected: unsupported sidecar endpoint.");
  }
}

async function responseError(response, fallback) {
  const payload = await measureBridge("error_body", () => response.json()).catch(() => ({}));
  return payload.message || `${fallback} (${response.status})`;
}

function bridgeCapabilities() {
  return createBridgeCapabilities(chrome.runtime.getManifest());
}

async function bridgeCapabilitiesWithSourceAccess() {
  const sources = await sourceAccessReadiness(chrome);
  const sourceAccess = await verifiedSourceAccess(sources, scheduleSourceAccessReconciliation);
  return {
    ...bridgeCapabilities(),
    captureSurfacePolicy: await captureSurfacePolicyIdentity(),
    sourceAccess: {
      ...sourceAccess,
      observedAt: new Date().toISOString(),
    },
  };
}
