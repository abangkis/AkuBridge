// An unpacked development popup grants a single capture permission. Keep the
// grant in extension session storage across worker suspension, never on disk.
const key = "igRenderPilotOnce";
const ttl = 600_000;

export function createInstagramRenderPilot({ deployment, chrome, owner, now = Date.now }) {
  const enabled = deployment.mode === "development" && deployment.identityProfile === "development" &&
    deployment.distribution === "unpacked";
  let tail = Promise.resolve(), active;
  function enqueue(action) {
    if (!enabled) return Promise.resolve(null);
    const result = tail.then(async () => {
      const session = chrome.storage.session;
      const permission = (await session.get(key))[key];
      const current = owner();
      const valid = current && permission?.owner === current && Number.isSafeInteger(permission.until) &&
        permission.until > now() && permission.until <= now() + ttl;
      if (permission && current && !valid) await session.remove(key);
      return action(session, current, valid ? permission : null);
    });
    tail = result.catch(() => {});
    return result;
  }
  return {
    control(sender, action) {
      if (!enabled || sender?.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html") ||
          (sender.frameId != null && sender.frameId !== 0) || !["arm", "cancel", "status"].includes(action)) {
        return Promise.resolve(null);
      }
      // Invalidate an in-flight trial before waiting on extension storage.
      if (action === "cancel") active = null;
      return enqueue(async (session, current, permission) => {
        if (action === "cancel") {
          active = null;
          await session.remove(key);
          permission = null;
        } else if (action === "arm" && !active && current && !permission) {
          permission = { owner: current, until: now() + ttl };
          await session.set({ [key]: permission });
        }
        return { enabled, connected: Boolean(current), running: Boolean(active),
          armed: !!permission, until: permission?.until };
      });
    },
    take() {
      return enqueue(async (session, current, permission) => {
        if (!permission || active) return null;
        await session.remove(key);
        const trial = {
          valid: () => active === trial && owner() === current && now() < permission.until,
          finish() { if (active === trial) active = null; },
        };
        active = trial;
        return trial;
      }).catch(() => null);
    },
  };
}

const profile = {
  kind: "css_animation", properties: "mixed", path: "rise", effects: "single", duration: "up_to_500ms",
  delay: "none", direction: "normal", fill: "none", iterations: "single", rate: "unit", controls: "inside",
};

export function stalledPrompt(selection) {
  const { before, notificationDiagnostic: trace, notificationVisibility: samples, notificationTiming: timing } = selection;
  const rendering = samples?.rendering;
  return before?.reason === "dialog" && before.dialogDiagnostic?.category === "notifications" &&
    before.dialogOwnsFocus === true && selection.notificationPrompt === "unverified" &&
    trace?.phase === "prompt" && trace.reason === "not_rendered" && trace.clickAttempted === false &&
    trace.obstruction?.reason === "transparent" && trace.obstruction.depth === 5 &&
    timing?.status === "observed" && timing.documentHidden === true && !timing.moved && timing.first?.phase === "after" &&
    samples?.probes >= 2 && samples.samples === samples.probes + 1 && samples.spanMs >= 1_000 &&
    samples.first === "transparent" && samples.last === "transparent" && samples.comparison === "unchanged" &&
    samples.opacity === "unchanged" && samples.clock === "unchanged" && rendering?.depth === 5 &&
    rendering.documentClock === "unchanged" && rendering.animationClock === "unchanged" &&
    rendering.opacityAnimation === "running" &&
    Object.entries(profile).every(([k, v]) => rendering.profile?.[k] === v);
}

// Snapshot zero is final. A successful probe cannot authorize an action.
export async function checkInstagramRendering({ chrome, managed, pin, allowed, prepared, request, coverage }) {
  const selection = coverage?.instagramScrollSelection;
  if (!selection) return;
  const report = selection.notificationRenderPilot = { version: 1, status: "not_matched", moved: false };
  const binding = prepared.renderBinding;
  if (!binding || coverage.performedScrolls !== 0 || !stalledPrompt(selection)) return;
  const { attempt, documentId } = binding;
  const { tabId, windowId } = prepared.lease;
  const { adapterGrant: grant, adapterDelivery: frame, instagramCommandStartMs: start } = request;
  report.status = "cancelled";
  if (![grant?.deadlineMs, grant?.browserMs, frame?.expiresAtMs, start].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(frame.usedMs) || frame.usedMs < 0 ||
      (request.captureTimeoutMs != null && !Number.isSafeInteger(request.captureTimeoutMs))) return;
  const end = Math.min(grant.deadlineMs, frame.expiresAtMs, start + grant.browserMs - frame.usedMs,
    start + (request.captureTimeoutMs ?? 45_000)) - 2_000;
  let focusChanged = false;
  const changed = () => { focusChanged = true; };
  const current = () => !focusChanged && prepared.renderTrial.valid() && allowed() && Date.now() < end;
  const canMove = () => current() && Date.now() + 1_000 < end;
  async function probe(stage) {
    try {
      const frames = await chrome.scripting.executeScript({
        target: { tabId, documentIds: [documentId] }, world: "ISOLATED",
        func: (id, phase) => globalThis.AkuInstagramRenderProbe?.(id, phase),
        args: [attempt, stage],
      });
      const frame = frames[0];
      if (frames.length === 1 && frame.frameId === 0 && frame.documentId === documentId) return frame.result;
    } catch { /* Lost document or host access. */ }
    return "unverified";
  }
  if (!canMove() || !chrome.windows.onFocusChanged) return;
  chrome.windows.onFocusChanged.addListener(changed);
  const started = Date.now();
  try {
    const baseline = await chrome.windows.getLastFocused().catch(() => null);
    if (typeof baseline?.focused !== "boolean" || (baseline.focused && baseline.id === windowId)) return;
    const stable = async () => {
      const last = await chrome.windows.getLastFocused().catch(() => null);
      if (last && (last.focused !== baseline.focused || (last.focused && last.id !== baseline.id))) changed();
      return !!last && !focusChanged;
    };
    report.status = "declined";
    const moved = await prepared.recoverInstagramPrompt(async tab => {
      if (tab.id !== tabId || tab.windowId !== windowId || !canMove()) return null;
      const lease = await pin(tab, "instagram", true);
      if (lease.feedDocumentId !== documentId || !canMove() || await probe("before") !== "ready") return null;
      return await stable() && canMove() ? documentId : null;
    }, null, canMove);
    if (!moved) return;
    report.moved = true;
    report.status = "unverified";
    const receipt = prepared.lifecycleEvents.find(e => e.outcome === "hidden_feed_window_moved")?.detail;
    const verified = await managed.withManagedFeed("instagram", request.captureLeaseId, tabId, async tab => {
      if (moved.id !== tabId || tab.id !== tabId || tab.windowId === windowId ||
          tab.windowId !== moved.windowId || tab.url !== "https://www.instagram.com/") return false;
      const lease = await pin(tab, "instagram", true);
      if (lease.feedDocumentId !== documentId) return false;
      prepared.lease = lease;
      prepared.tab = tab;
      return true;
    }, { minimizedOnly: true });
    if (!verified) throw Object.assign(new Error("Instagram pilot lost its managed document."), {
      code: "visible_recovery_required", stage: "capture_visibility",
    });
    if (receipt?.returnedWindowFocused === true) changed();
    if (receipt?.returnedWindowFocused !== false || !current() || !await stable()) return;
    if (receipt.paintWaitRequestedMs !== 300) {
      report.status = "no_paint_interval";
      return;
    }
    const result = await probe("after");
    if (await stable() && current() && ["eligible", "still_hidden", "rendered_ineligible"].includes(result)) {
      report.status = result;
    }
  } finally {
    chrome.windows.onFocusChanged.removeListener(changed);
    report.elapsedMs = Date.now() - started;
    report.focusEvent = focusChanged;
    if (focusChanged) report.status = "focus_changed";
  }
}
