// Optional Windows split transport. Nothing runs until the explicitly launched
// capture-host page supplies its instance capability or that session is restored.
import { BRIDGE_CONTRACT_VERSION, BRIDGE_ID } from "./bridge-capabilities.js";
import { createSplitCaptureReporter } from "./diagnostics/split-capture.js";
import { createReaderReuseTrace } from "./diagnostics/reader-reuse.js";
import { withinSignal } from "./bridge-command-transport.js";
const SESSION_KEY = "akuWindowsSplitCaptureSession";
export function createSplitCaptureClient({ chrome, onHostTick, fetch: request = globalThis.fetch, handlers, reload, measureBridge = (_, call) => call(), run = operation => operation(), captureHostOnlyRetirement = false, startupReceipts = false, delay = (ms) => new Promise((r) => setTimeout(r, ms)), setInterval: every = globalThis.setInterval, clearInterval: cancelEvery = globalThis.clearInterval, diagnostic }) {
  let config = null;
  let polling = false;
  let connecting = null;
  let heartbeat = null;
  let activePoll = null;
  let receiptDocument = null;
  function clearHeartbeat() {
    if (heartbeat !== null) cancelEvery(heartbeat);
    heartbeat = null;
  }
  async function stop(c) {
    if (config !== c) return;
    config = null;
    clearHeartbeat();
    activePoll?.abort();
    await chrome.storage.session.remove(SESSION_KEY).catch(() => undefined);
  }
  function startHeartbeat(c) {
    clearHeartbeat();
    let checking = false;
    // Chrome 110+ extension API calls reset the worker idle timer. Bound this
    // to the authenticated host session, independent of page freeze/timers.
    heartbeat = every(() => {
      if (config !== c || checking) return;
      checking = true;
      void (async () => {
        try {
          const tab = await chrome.tabs.get(c.tabId);
          if (config !== c) return;
          if (tab?.url !== `${c.endpoint}/split-capture-host#${c.key}`) {
            await stop(c);
          } else if (tab.id === c.tabId && !tab.pendingUrl && onHostTick) {
            // Reuse this verified host wake-up. Dispatch failures must never
            // revoke the host or interrupt the independent action poll.
            void Promise.resolve().then(() => config === c && onHostTick(c)).catch(() => undefined);
          }
        } catch { await stop(c); }
        finally { checking = false; }
      })().catch(() => undefined);
    }, 20_000);
  }
  const report = createSplitCaptureReporter(handlers, diagnostic);
  const headers = () => config ? { "X-Aku-Capture-Instance": config.key } : {};
  const bridgeHeaders = (c) => ({
    "Content-Type": "application/json", "X-Aku-Capture-Instance": c.key,
    "X-Aku-Bridge-Token": c.token, "X-Aku-Bridge-Contract": BRIDGE_CONTRACT_VERSION,
    "X-Aku-Bridge-Id": BRIDGE_ID,
  });
  async function execute(action, c, capabilities = {}) {
    if (action.type === "reload_self") return executeAction(action, c, capabilities);
    // Retain correlation only. Never checkpoint an action payload, URL or token.
    const scope = ["dispatch", "release", "ping", "probe_source_sessions", "configure_background", "media_evidence"].includes(action.type)
      ? { kind: action.type, actionId: action.id,
        ...(action.type === "dispatch" && { runId: action.runId }),
        ...(action.type === "release" && { leaseId: action.leaseId }) }
      : null;
    let admitted = false;
    try { return await run(() => { admitted = true; return executeAction(action, c, capabilities); }, scope); }
    catch (error) {
      if (admitted) throw error;
      if (config !== c) return;
      // A claimed action rejected before admission still needs a terminal result.
      await measureBridge("split_result", () => request(`${c.endpoint}/api/bridge/split-capture/results/${encodeURIComponent(action.id)}`, {
        method: "POST", headers: bridgeHeaders(c), signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ ok: false, ...(error?.transientFence && { error: "reload_fenced" }),
          message: "Capture admission requires settled reload and operation state." }),
      }));
    }
  }
  async function executeAction(action, c, capabilities = {}) {
    let response;
    let readerNavigation;
    const reuseTrace = action.type === "open_native_post" && capabilities.readerReuseTrace === true
      ? createReaderReuseTrace() : null;
    try {
      const handler = Object.hasOwn(handlers, action.type) ? handlers[action.type] : null;
      if (!handler) throw new Error("Unsupported split capture action.");
      if (action.type === "close_capture_host") {
        if (capabilities.captureHostClose !== true || c.captureHostClose !== true) {
          throw new Error("Capture host close is not negotiated.");
        }
        if (action.hostOnly !== undefined && typeof action.hostOnly !== "boolean") {
          throw new Error("Invalid capture host retirement policy.");
        }
        if (action.hostOnly === true && (captureHostOnlyRetirement !== true ||
            capabilities.captureHostOnlyRetirement !== true || c.captureHostOnlyRetirement !== true)) {
          throw new Error("Host-only capture retirement is not negotiated.");
        }
        if (config !== c) {
          throw new Error("Capture host identity changed.");
        }
        const exactHost = await isExactCaptureHost(c);
        if (config !== c || !exactHost) {
          throw new Error("Capture host identity changed.");
        }
      }
      const context = action.type === "open_native_post" ? {
        ...c,
        readerIntent: {
          reuseTrace,
          current: () => config === c,
          observeTab: async (phase, operation) => {
            const started = performance.now();
            let outcome = "rejected";
            try {
              const tab = await operation();
              outcome = "accepted";
              return tab;
            } finally {
              readerNavigation = { phase, outcome, durationMs: Math.round(performance.now() - started) };
            }
          },
          url: `${c.endpoint}/split-reader-intent?id=${encodeURIComponent(action.id)}`,
          prepare: () => readerRequest("prepare", action, c),
          foreground: mode => readerRequest("foreground", action, c, mode),
          selected: () => readerRequest("selected", action, c),
        },
      } : action.type === "open_source" && capabilities.sourceWindowLifetime === true ? {
        ...c,
        sourceIntent: {
          url: `${c.endpoint}/split-source-intent?id=${encodeURIComponent(action.id)}`,
          prepare: async () => {
            if (config !== c) throw new Error("Source intent expired.");
            const response = await measureBridge("source_prepare", () => request(`${c.endpoint}/api/bridge/split-capture/source/prepare/${encodeURIComponent(action.id)}`, {
              method: "POST", headers: bridgeHeaders(c), body: "{}", signal: AbortSignal.timeout(5000),
            }));
            if (!response.ok || config !== c) throw new Error("Source window tracking was rejected or expired.");
          },
        },
      } : action.type === "linkedin_comment" ? {
        ...c,
        commentActive: async () => {
          if (config !== c || !await isExactCaptureHost(c)) return "host_changed";
          const { status } = await request(c.endpoint + "/api/bridge/split-capture/comment-active/" + encodeURIComponent(action.id), {
            headers: bridgeHeaders(c), cache: "no-store", signal: AbortSignal.timeout(1500),
          });
          if (config !== c) return "host_changed";
          if (status === 204) return "active";
          if (status === 423) return "other_work";
          if (status === 409) return "reader_left";
          return status === 404 || status === 403 ? "owner_changed" : "host_unreachable";
        },
      } : c;
      // Host-only retirement deliberately bypasses legacy cleanup handlers:
      // ordinary tabs can have become interactive since they were classified.
      const result = action.type === "close_capture_host" && action.hostOnly === true
        ? { retired: { hostOnly: true } }
        : await handler(action, context) ?? {};
      response = { ok: true, result };
    } catch (error) {
      response = { ok: false, message: String(error?.message ?? error).slice(0, 600) };
      if (action.type === "reload_self" && ["reload_busy", "reload_startup_timeout", "reload_state_unavailable",
        "reload_owner_changed", "cleanup_pending"].includes(error?.code)) response.error = error.code;
    } finally {
      const sample = reuseTrace?.finish();
      if (sample && response) response.readerReuseTrace = sample;
    }
    // No result/action is retried across a new capture instance or epoch.
    if (capabilities.readerNavigation === true && readerNavigation) response.readerNavigation = readerNavigation;
    if (config !== c) {
      if (action.type === "reload_self") await reload?.cancel(action.actionId);
      return;
    }
    let result;
    try {
      result = await measureBridge("split_result", () => request(`${c.endpoint}/api/bridge/split-capture/results/${encodeURIComponent(action.id)}`, {
        method: "POST", headers: bridgeHeaders(c), body: JSON.stringify(response), signal: AbortSignal.timeout(10_000),
      }));
      if (!result.ok) throw new Error("Capture result was rejected or expired.");
    } catch (error) {
      if (action.type === "reload_self") await reload?.cancel(action.actionId);
      throw error;
    }
    if (action.type === "close_capture_host" && response.ok) {
      if (config !== c) return;
      const host = await getExactCaptureHost(c);
      if (config !== c) return;
      if (host) {
        try {
          if (config !== c) return;
          await chrome.tabs.remove(c.tabId);
          report({ phase: "capture_host_closed" });
          await stop(c);
        } catch {
          report({ phase: "capture_host_close_failed" });
        }
      } else {
        report({ phase: "capture_host_missing_or_changed" });
      }
    }
    if (action.type === "reload_self" && response.ok) {
      if (config !== c) { await reload?.cancel(action.actionId); return; }
      if (!reload) throw new Error("Reload coordinator is unavailable.");
      await reload.complete(action.actionId);
    }
  }
  async function readerRequest(phase, action, c, mode) {
    if (config !== c || action.type !== "open_native_post") throw new Error("Reader foreground intent expired.");
    const response = await measureBridge("reader_request", () => request(`${c.endpoint}/api/bridge/split-capture/reader/${phase}/${encodeURIComponent(action.id)}`, {
      method: "POST", headers: bridgeHeaders(c), body: phase === "foreground"
        ? JSON.stringify({ selectAfterForeground: true, ...(mode !== "reuse" ? { firstOpen: true } : {}) })
        : "{}", signal: AbortSignal.timeout(5000),
    }));
    if (!response.ok) {
      const result = await measureBridge("error_body", () => response.json()).catch(() => null);
      throw new Error(result?.error?.message ?? result?.message ?? "Native reader foreground request was rejected.");
    }
    if (phase !== "prepare" && config === c) {
      const reply = await response.json().catch(() => null);
      if (config === c) return reply;
    }
  }
  async function getExactCaptureHost(c) {
    const hostUrl = `${c.endpoint}/split-capture-host#${c.key}`;
    let host;
    try { host = await chrome.tabs.get(c.tabId); } catch { return null; }
    return host?.id === c.tabId && host.url === hostUrl &&
      (!host.pendingUrl || host.pendingUrl === hostUrl) ? host : null;
  }
  async function isExactCaptureHost(c) {
    return (await getExactCaptureHost(c)) !== null;
  }
  async function poll() {
    if (polling || !config) return;
    polling = true;
    try {
      while (config) {
        const c = config;
        const startedAt = performance.now();
        report({ phase: "request_start" });
        try {
          const pollController = new AbortController();
          activePoll = pollController;
          const timeout = setTimeout(() => pollController.abort(new DOMException("Capture poll timed out", "TimeoutError")), 25_000);
          let payload;
          try {
            const { signal } = pollController;
            const response = await measureBridge("split_poll", () => withinSignal(signal,
              () => request(`${c.endpoint}/api/bridge/split-capture/next`, {
                headers: bridgeHeaders(c), cache: "no-store", signal,
              })));
            if (config !== c) continue;
            report({ phase: "response", status: response.status, elapsedMs: Math.round(performance.now() - startedAt) });
            if ([401, 403, 409, 410].includes(response.status)) {
              report({ phase: "poll_stopped", reason: "terminal_status", status: response.status });
              await stop(c); break;
            }
            if (response.status === 204) {
              // A wake is advisory. Recheck the exact host and reuse the
              // heartbeat dispatch path, including its single-flight guard.
              if (onHostTick && c.instanceEpoch && response.headers?.get?.("X-Aku-Dispatch-Wake") === c.instanceEpoch) {
                void isExactCaptureHost(c).then(valid => {
                  if (valid && config === c) return onHostTick(c);
                }).catch(() => undefined);
              }
              continue;
            }
            if (!response.ok) throw new Error("Capture action poll failed.");
            payload = await measureBridge("split_body", () => withinSignal(signal, () => response.json()));
          } finally {
            clearTimeout(timeout);
            if (activePoll === pollController) activePoll = null;
          }
          if (config !== c) continue;
          if (payload.instanceEpoch !== c.instanceEpoch || typeof payload.action?.id !== "string") {
            report({ phase: "poll_stopped", reason: "epoch_or_payload_mismatch" });
            await stop(c); break;
          }
          report({ phase: "action_claimed", actionId: payload.action.id, actionType: payload.action.type });
          // Captures can be long. Keep claiming release/control requests while
          // a bounded capture executes; existing command/lease guards own them.
          if (payload.action.type === "close_capture_host") {
            try { await execute(payload.action, c, payload); }
            catch {
              report({ phase: "action_result_error", actionId: payload.action.id, actionType: payload.action.type });
            }
          } else {
            void execute(payload.action, c, payload).catch(() => undefined);
          }
        } catch (error) {
          if (config !== c) continue;
          report({ phase: "request_error", kind: error?.name === "TimeoutError" ? "timeout" : "other", elapsedMs: Math.round(performance.now() - startedAt) });
          await delay(2000);
        }
      }
    } finally {
      activePoll = null;
      polling = false;
      // A replacement session can connect while an old terminal response is
      // cleaning up; it must get its own poll rather than wait for a page timer.
      if (config) void poll();
    }
  }
  async function connect(message, sender) {
    let url;
    try { url = new URL(sender?.url); } catch { throw new Error("Invalid capture host."); }
    if (!["http://127.0.0.1:11122", "http://localhost:11122"].includes(url.origin)
      || url.pathname !== "/split-capture-host" || !Number.isInteger(sender?.tab?.id)
      || !/^[a-f0-9]{64}$/.test(message.key ?? "") || url.hash !== `#${message.key}`) {
      throw new Error("Invalid capture host capability.");
    }
    // A restored session has no sender.documentId. Only a live CONNECT can
    // acknowledge this specific document. Delivery never gates bootstrap.
    if (startupReceipts && sender.documentId && receiptDocument !== sender.documentId) {
      receiptDocument = sender.documentId;
      void Promise.resolve().then(() => chrome.tabs.sendMessage(sender.tab.id,
        { type: "AKU_BRIDGE_SPLIT_CONNECT_RECEIPT" }, { documentId: sender.documentId })).catch(() => {});
    }
    if (connecting) {
      report({ phase: "connect_pending" });
      const result = await connecting;
      if (config?.key !== message.key || config.tabId !== sender.tab.id || config.endpoint !== url.origin) {
        throw new Error("Capture owner changed during configuration.");
      }
      return result;
    }
    if (config?.key === message.key && config.tabId === sender.tab.id) {
      report({ phase: "connect_reused", polling });
      void poll(); return { ok: true };
    }
    const startedAt = performance.now();
    report({ phase: "connect_start" });
    connecting = (async () => {
      const response = await measureBridge("bootstrap", () => request(`${url.origin}/api/bridge/split-capture/bootstrap`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Aku-Capture-Instance": message.key },
        body: JSON.stringify({ sourceWindowLifetime: 1, captureHostClose: 1,
          ...(captureHostOnlyRetirement === true ? { captureHostOnlyRetirement: 1 } : {}) }), signal: AbortSignal.timeout(10_000),
      }));
      if (!response.ok) {
        const error = new Error("Capture host bootstrap rejected.");
        error.code = "bootstrap_rejected";
        throw error;
      }
      const value = await measureBridge("bootstrap_body", () => response.json());
      if (typeof value.token !== "string" || value.token.length < 32 || typeof value.instanceEpoch !== "string") throw new Error("Invalid capture bootstrap response.");
      clearHeartbeat();
      activePoll?.abort();
      const prior = (await chrome.storage.session.get?.(SESSION_KEY))?.[SESSION_KEY];
      const sameHost = prior?.key === message.key && prior.tabId === sender.tab.id &&
        prior.endpoint === url.origin && prior.instanceEpoch === value.instanceEpoch && prior.token === value.token;
      const session = {
        recoveryOwner: sameHost && prior.recoveryOwner ? prior.recoveryOwner : crypto.randomUUID(),
        endpoint: url.origin, key: message.key, token: value.token,
        instanceEpoch: value.instanceEpoch, tabId: sender.tab.id,
        captureHostClose: value.captureHostClose === true,
        captureHostOnlyRetirement: captureHostOnlyRetirement === true && value.captureHostOnlyRetirement === true,
      };
      config = session;
      try {
        await chrome.storage.session.set({ [SESSION_KEY]: session });
        await handlers.configure_background({}, session);
        if (config !== session) throw new Error("Capture owner changed during configuration.");
      } catch (error) {
        await stop(session);
        throw error;
      }
      startHeartbeat(session);
      void poll();
      return { ok: true };
    })();
    try {
      const result = await connecting;
      report({ phase: "connect_ready", elapsedMs: Math.round(performance.now() - startedAt) });
      return result;
    } catch (error) {
      report({ phase: "connect_error", kind: error?.name === "TimeoutError" ? "timeout" : "other", elapsedMs: Math.round(performance.now() - startedAt) });
      throw error;
    } finally { connecting = null; }
  }
  async function restore() {
    const value = (await chrome.storage.session.get(SESSION_KEY))?.[SESSION_KEY];
    if (!value || !Number.isInteger(value.tabId)) return false;
    const tab = await chrome.tabs.get(value.tabId).catch(() => null);
    if (!tab) { await chrome.storage.session.remove(SESSION_KEY); return false; }
    await connect({ key: value.key }, { url: tab.url, tab });
    return true;
  }
  async function verifyRecoveryHost(endpoint, token) {
    const c = config;
    return !!c && c.endpoint === endpoint && c.token === token &&
      await isExactCaptureHost(c) && config === c;
  }
  // Close only known outstanding transport requests from this host. No
  // browser work is replayed. A result ACK can have been lost before exit.
  async function retireInterrupted(actionIds, sameOwner) {
    const c = config;
    for (const id of actionIds) {
      if (!c || c !== config || !sameOwner() || !/^split_[a-f0-9]{32}$/.test(id)) return false;
      const result = await measureBridge("split_retire", () => request(`${c.endpoint}/api/bridge/split-capture/results/${id}`, {
        method: "POST", headers: bridgeHeaders(c), signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ ok: false, message: "Capture worker interrupted. Check the session result." }),
      }));
      if (result.status === 204) continue;
      const error = (await measureBridge("error_body", () => result.json()).catch(() => null))?.error;
      if (result.status === 404 && error === "not_found") continue;
      if (result.status === 409 && error === "capture_result_duplicate") continue;
      return false;
    }
    return c === config && sameOwner();
  }
  return { connect, restore, headers, recoveryOwner: () => config?.recoveryOwner, verifyRecoveryHost, retireInterrupted };
}
