import { sourceIds } from "./source-catalog.js";
import { sourceCaptureSurfaceReleasable, sessionUsesBrowserCapture } from "./capture-surface-lifecycle-policy.js";
import { isVerifiedSurfaceCleanupReceipt } from "./surface-cleanup-receipt.js";

export function nextLeaseAction(session, terminal, cleanupPending) {
  if (!terminal) return cleanupPending ? "wait" : "continue";
  if (session && !sessionUsesBrowserCapture(session)) return "retire";
  return "release";
}

export function createBackgroundLeaseReleaser({
  chrome, managedCaptureWindow, bridgeHeaders, responseError, postCaptureSurfaceEvents, captureSurfaceEvent,
  configKey, alarmName, request = globalThis.fetch,
}) {
  return async function releaseTerminalBackgroundLease(config) {
    if (typeof config.activeLeaseId !== "string" || !config.activeLeaseId) return config;
    const response = await request(
      `${config.endpoint}/api/sessions/${encodeURIComponent(config.activeLeaseId)}`,
      { headers: bridgeHeaders(config.token), cache: "no-store" },
    );
    if (response.status === 401 || response.status === 403) {
      await chrome.storage.local.remove(configKey);
      await chrome.alarms.clear(alarmName);
      return null;
    }
    let terminal = response.status === 404;
    let session = null;
    if (response.ok) {
      session = (await response.json()).session;
      terminal = ["completed", "partial", "failed", "cancelled"].includes(session?.status);
    } else if (!terminal) {
      throw new Error(await responseError(response, "Could not inspect background session lifecycle"));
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
          releasedSources.add(run.source);
        } else {
          cleanupPending = true;
        }
      }
    }
    const action = nextLeaseAction(session, terminal, cleanupPending);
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
    if (!isVerifiedSurfaceCleanupReceipt(terminalOutcome, config.activeLeaseId, null)) {
      const next = { ...config, releasedSources: [...releasedSources] };
      await chrome.storage.local.set({ [configKey]: next });
      return null;
    }
    const next = { ...config };
    delete next.activeLeaseId;
    delete next.releasedSources;
    await chrome.storage.local.set({ [configKey]: next });
    return next;
  };
}
