import { sourceIds } from "./source-catalog.js";
import { sourceCaptureSurfaceReleasable, sessionUsesBrowserCapture, runUsesBrowserCapture } from "./capture-surface-lifecycle-policy.js";
import { isVerifiedSurfaceCleanupReceipt } from "./surface-cleanup-receipt.js";
import "./diagnostics/state-core.js";
import "./diagnostics/recorder.js";
import "./diagnostics/capture-decisions.js";

export function nextLeaseAction(session, terminal, cleanupPending) {
  if (!terminal) return cleanupPending ? "wait" : "continue";
  if (session && !sessionUsesBrowserCapture(session)) return "retire";
  return "release";
}

const terminalStates = new Set(["completed", "partial", "failed", "cancelled"]);
const settledCommands = new Set(["completed", "failed", "cancelled"]);

// Session completion is authoritative for dispatch, but not for tab ownership
// or a content promise that may have outlived its controller.
function interruptedBatch(batch, session, leaseId) {
  if (!session || session.id !== leaseId || !terminalStates.has(session.status) ||
      !Array.isArray(session.runs) || !session.runs.length ||
      !session.runs.every(run => terminalStates.has(run?.status) && run.sessionId === leaseId &&
        (run.bridgeCommandStatus === undefined || settledCommands.has(run.bridgeCommandStatus))) ||
      !sessionUsesBrowserCapture(session)) return null;
  const actionIds = new Set(), contentTabs = new Set();
  let matched = false;
  for (const op of batch) {
    if (!op || typeof op !== "object") return null;
    if (["dispatch", "release", "ping", "probe_source_sessions", "configure_background", "media_evidence"].includes(op.kind)) {
      if (typeof op.actionId !== "string" || !/^split_[a-f0-9]{32}$/.test(op.actionId) || actionIds.has(op.actionId)) return null;
      actionIds.add(op.actionId);
    }
    switch (op.kind) {
      case "dispatch":
      case "background":
        if (typeof op.runId !== "string" || !op.runId ||
            !session.runs.some(run => run.id === op.runId && runUsesBrowserCapture(run) &&
              settledCommands.has(run.bridgeCommandStatus))) return null;
        matched = true;
        break;
      case "content":
        if (!Number.isInteger(op.tabId) || op.tabId < 0 || op.leaseId !== leaseId) return null;
        contentTabs.add(op.tabId);
        matched = true;
        break;
      case "release":
      case "cleanup":
        if (op.leaseId !== leaseId) return null;
        matched = true;
        break;
      case "surface": case "ping": case "probe_source_sessions": case "configure_background": case "media_evidence":
        break;
      default: return null;
    }
  }
  return matched ? { actionIds, contentTabs } : null;
}

export function createBackgroundLeaseReleaser({
  reloadCoordinator, splitCaptureClient,
  measureBridge = (_, call) => call(), previousBridgeTiming = () => [],
  chrome, managedCaptureWindow, bridgeHeaders, responseError, postCaptureSurfaceEvents, captureSurfaceEvent,
  configKey, alarmName, request = globalThis.fetch,
}) {
  let observedLease;
  let leaseReporter;

  // A dispatch checkpoint can precede the first durable lease. Use the run
  // only to locate the session, never as permission to release a surface.
  async function verifyBeforeLease(config, batch, isCurrent, sameOwner) {
    const current = async () => await isCurrent() && sameOwner();
    const dispatches = batch.filter(op => op?.kind === "background" || op?.kind === "dispatch");
    if (!dispatches.length || dispatches.some(op => typeof op.runId !== "string" ||
        !/^run_[a-f0-9]{32}$/.test(op.runId)) ||
        batch.some(op => !["background", "dispatch", "ping", "configure_background",
          "probe_source_sessions", "media_evidence"].includes(op?.kind))) return false;
    const { endpoint, token } = config;
    if (!await current() || !await splitCaptureClient.verifyRecoveryHost(endpoint, token)) return false;
    const signal = AbortSignal.timeout(8000);
    async function read(kind, id) {
      const response = await measureBridge(kind, () => request(
        `${endpoint}/api/${kind}s/${id}`,
        { headers: bridgeHeaders(token), cache: "no-store", signal },
      ));
      if (!response.ok) return null;
      const body = await measureBridge(kind + "_body", () => response.json());
      return body?.[kind];
    }
    const run = await read("run", dispatches[0].runId);
    if (run?.id !== dispatches[0].runId || typeof run.sessionId !== "string" ||
        !/^session_[a-f0-9]{32}$/.test(run.sessionId) || run.captureCollector !== "bridge" ||
        !terminalStates.has(run.status) || !settledCommands.has(run.bridgeCommandStatus) ||
        !await current()) return false;
    const session = await read("session", run.sessionId);
    const plan = interruptedBatch(batch, session, run.sessionId);
    if (!plan || new Set(session.runs.map(r => r.id)).size !== session.runs.length ||
        !dispatches.every(op => session.runs.some(r =>
          r.id === op.runId && r.captureCollector === "bridge"))) return false;
    const match = session.runs.find(r => r.id === run.id);
    if (match.status !== run.status || match.bridgeCommandStatus !== run.bridgeCommandStatus ||
        !await current()) return false;
    await managedCaptureWindow.assertReloadReady();
    if (!await splitCaptureClient.verifyRecoveryHost(endpoint, token) || !await current()) return false;
    return await splitCaptureClient.retireInterrupted(plan.actionIds, sameOwner) && await current();
  }

  return async function releaseTerminalBackgroundLease(config, sameHost = () => true) {
    const isCurrent = async () => {
      const current = (await chrome.storage.local.get(configKey))[configKey];
      return sameHost() && !!current && current.activeLeaseId === config.activeLeaseId &&
        current.endpoint === config.endpoint && current.token === config.token;
    };
    if (typeof config.activeLeaseId !== "string" || !config.activeLeaseId) {
      if (!reloadCoordinator) return config;
      const admitted = await reloadCoordinator.recover(async (batch, sameOwner) => {
        if (config.activeLeaseId !== undefined) return false;
        return verifyBeforeLease(config, batch, isCurrent, sameOwner);
      });
      if (admitted === true) return config;
      const report = globalThis.AkuCaptureDecisionDiagnostics.create("background_lease");
      report("worker_recovery", admitted === "recovered" ? "verified" : "blocked");
      return admitted === "recovered" && await isCurrent() ? config : null;
    }
    if (config.activeLeaseId !== observedLease) {
      observedLease = config.activeLeaseId;
      leaseReporter = globalThis.AkuCaptureDecisionDiagnostics.create("background_lease");
    }
    const report = leaseReporter;
    let response;
    try {
      response = await measureBridge("session", () => request(
        `${config.endpoint}/api/sessions/${encodeURIComponent(config.activeLeaseId)}`,
        { headers: bridgeHeaders(config.token), cache: "no-store", signal: AbortSignal.timeout(8000) },
      ));
    } catch (error) {
      report("inspect", "request_failed");
      throw error;
    }
    if (response.status === 401 || response.status === 403) {
      report("inspect", "auth_denied");
      if (!await isCurrent()) return null;
      await chrome.storage.local.remove(configKey);
      await chrome.alarms.clear(alarmName);
      return null;
    }
    let terminal = response.status === 404;
    let session = null;
    if (response.ok) {
      try {
        session = (await measureBridge("session_body", () => response.json())).session;
      } catch (error) {
        report("inspect", "invalid_response");
        throw error;
      }
      if (!session?.status || session.id !== config.activeLeaseId) {
        report("inspect", "invalid_response");
        return null;
      }
      terminal = terminalStates.has(session.status);
      report("inspect", terminal ? "terminal" : "nonterminal");
    } else if (!terminal) {
      report("inspect", "request_failed");
      throw new Error(await responseError(response, "Could not inspect background session lifecycle"));
    } else {
      report("inspect", "missing");
    }
    if (!await isCurrent()) return null;
    if (reloadCoordinator) {
      const leaseId = config.activeLeaseId;
      const admitted = await reloadCoordinator.recover(async (batch, sameOwner) => {
        const plan = interruptedBatch(batch, session, leaseId);
        if (!plan || !await splitCaptureClient.verifyRecoveryHost(config.endpoint, config.token)) return false;
        const current = (await chrome.storage.local.get(configKey))[configKey];
        if (!sameHost() || current?.activeLeaseId !== leaseId || current.endpoint !== config.endpoint ||
            current.token !== config.token || !sameOwner()) return false;
        const outcome = await managedCaptureWindow.reconcileInterrupted(leaseId, sameOwner);
        const verified = isVerifiedSurfaceCleanupReceipt(outcome, leaseId, null);
        const interruptedKinds = [...new Set(batch.map(op => op.kind))].sort();
        const events = (outcome?.events ?? []).map(event => ({
          ...event, detail: { ...event.detail, interruptedOperations: batch.length, interruptedKinds },
        }));
        const history = previousBridgeTiming();
        if (history.length) {
          // Keep this separate from the cleanup receipt (8 KiB detail limit).
          events.push(captureSurfaceEvent("reconciled", null, {
            outcome: "worker_interruption", interruptedKinds, interruptedOperations: batch.length,
            bridgeTiming: history.slice(0, 24), omitted: Math.max(0, history.length - 24),
          }));
        }
        await postCaptureSurfaceEvents(config.endpoint, config.token, leaseId, "", null, events).catch(() => undefined);
        if (!verified || !sameOwner()) return false;
        await managedCaptureWindow.assertReloadReady();
        if (plan.contentTabs.size && (await chrome.tabs.query({})).some(tab => plan.contentTabs.has(tab.id))) return false;
        if (!await splitCaptureClient.verifyRecoveryHost(config.endpoint, config.token)) return false;
        return splitCaptureClient.retireInterrupted(plan.actionIds, sameOwner);
      });
      if (!admitted) {
        report("worker_recovery", "blocked");
        return null;
      }
      if (admitted === "recovered") {
        report("worker_recovery", "verified");
        const current = (await chrome.storage.local.get(configKey))[configKey];
        if (!sameHost() || current?.activeLeaseId !== leaseId || current.endpoint !== config.endpoint ||
            current.token !== config.token) return null;
        const next = { ...current };
        delete next.activeLeaseId;
        delete next.releasedSources;
        await chrome.storage.local.set({ [configKey]: next });
        return next;
      }
    }
    const releasedSources = new Set(Array.isArray(config.releasedSources) ? config.releasedSources : []);
    let cleanupPending = false;
    if (session?.runs && typeof config.activeLeaseId === "string") {
      for (const run of session.runs) {
        if (!sourceIds().includes(run?.source) || !sourceCaptureSurfaceReleasable(run) || releasedSources.has(run.source)) continue;
        await postCaptureSurfaceEvents(
          config.endpoint,
          config.token,
          config.activeLeaseId,
          run.id,
          run.source,
          [captureSurfaceEvent("release_requested", run.source, {
            outcome: "source_acquisition_closed",
          })],
        ).catch(() => undefined);
        if (!await isCurrent()) return null;
        const outcome = await managedCaptureWindow.releaseSource(run.source, config.activeLeaseId).catch(() => null);
        await postCaptureSurfaceEvents(
          config.endpoint,
          config.token,
          config.activeLeaseId,
          run.id,
          run.source,
          outcome?.events ?? [],
        ).catch(() => undefined);
        if (isVerifiedSurfaceCleanupReceipt(outcome, config.activeLeaseId, run.source)) {
          report("source_cleanup", "verified");
          releasedSources.add(run.source);
        } else {
          report("source_cleanup", "unverified");
          cleanupPending = true;
        }
      }
    }
    const action = nextLeaseAction(session, terminal, cleanupPending);
    report("decision", action);
    if (!await isCurrent()) return null;
    if (action === "continue" || action === "wait") {
      const next = { ...config, releasedSources: [...releasedSources] };
      await chrome.storage.local.set({ [configKey]: next });
      return action === "wait" ? null : next;
    }
    if (action === "retire") {
      const next = { ...config };
      delete next.activeLeaseId; delete next.releasedSources;
      await chrome.storage.local.set({ [configKey]: next });
      return next;
    }
    const terminalOutcome = await managedCaptureWindow.release(config.activeLeaseId).catch(() => null);
    await postCaptureSurfaceEvents(
      config.endpoint,
      config.token,
      config.activeLeaseId,
      "",
      null,
      terminalOutcome?.events ?? [],
    ).catch(() => undefined);
    if (!await isCurrent()) return null;
    if (!isVerifiedSurfaceCleanupReceipt(terminalOutcome, config.activeLeaseId, null)) {
      report("terminal_cleanup", "unverified");
      const next = { ...config, releasedSources: [...releasedSources] };
      await chrome.storage.local.set({ [configKey]: next });
      return null;
    }
    report("terminal_cleanup", "verified");
    const next = { ...config };
    delete next.activeLeaseId;
    delete next.releasedSources;
    await chrome.storage.local.set({ [configKey]: next });
    return next;
  };
}
