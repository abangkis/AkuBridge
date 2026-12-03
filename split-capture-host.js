(() => {
  const allowedOrigins = new Set([
    "http://127.0.0.1:11122",
    "http://localhost:11122",
  ]);
  const allowedOrigin = window.location.origin;
  if (!allowedOrigins.has(allowedOrigin)) return;
  if (window.location.pathname !== "/split-capture-host") return;
  if (globalThis.__akuBrowserTabBridgeInstalled) return;
  globalThis.__akuBrowserTabBridgeInstalled = true;

  const key = window.location.hash.slice(1);
  // Document-scoped receipts survive a worker failure and disappear on navigation.
  const mark = (name, value = "1") => {
    const write = () => {
      const status = document.getElementById("split-capture-status");
      if (status) status.dataset[name] = value;
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", write, { once: true });
    else write();
  };
  mark("akuScriptStarted");
  const report = globalThis.AkuCaptureDecisionDiagnostics?.create("capture_host");
  report?.("entry", "started");
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === chrome.runtime.id && message?.type === "AKU_BRIDGE_SPLIT_CONNECT_RECEIPT") {
      mark("akuWorkerReceived");
      report?.("worker_receipt", "received");
    }
  });
  let failures = 0;
  const startupResults = [];
  const recordStartupResult = (result) => {
    if (startupResults.length >= 6 || startupResults.includes("accepted")) return;
    startupResults.push(result);
    mark("akuConnectResults", startupResults.join(","));
  };
  let inFlight = false;
  let firstConnect = true;
  let startupRetry;
  let wakeStream = null;
  let stopped = false;
  // This channel contains only wake hints. Claims still go through the
  // worker's authenticated /next request, including its epoch/replay guards.
  const watchWake = async () => {
    if (wakeStream || stopped || !/^[a-f0-9]{64}$/.test(key)) return;
    const controller = new AbortController();
    wakeStream = controller;
    try {
      while (!stopped) {
        const response = await fetch(`${allowedOrigin}/api/bridge/split-capture/wake`, {
          headers: { "X-Aku-Capture-Instance": key }, cache: "no-store",
          signal: controller.signal,
        });
        if ([401, 403, 409, 410].includes(response.status)) { stopped = true; break; }
        if (!response.ok || !response.body) break;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        try {
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            const lines = pending.split("\n");
            pending = lines.pop();
            if (pending.length > 32) throw new Error("Invalid capture wake frame");
            if (lines.includes("wake")) void connect();
          }
        } finally { await reader.cancel().catch(() => undefined); }
        // Normal rotation reconnects from the network callback, not a timer.
      }
    } catch { /* The existing bounded handshake timer recovers network errors. */ }
    finally { if (wakeStream === controller) wakeStream = null; }
  };
  const showStatus = (state, text) => {
    const render = () => {
      const status = document.getElementById("split-capture-status");
      if (status) { status.dataset.state = state; status.textContent = text; }
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render, { once: true });
    else render();
  };
  const connect = async () => {
    if (inFlight) return;
    clearTimeout(startupRetry);
    const initial = firstConnect;
    firstConnect = false;
    inFlight = true;
    let timeout;
    let failure = "send_failed";
    try {
      const response = await Promise.race([
        chrome.runtime.sendMessage({ type: "AKU_BRIDGE_SPLIT_CAPTURE_CONNECT", key }),
        new Promise((_, reject) => { timeout = setTimeout(() => {
          failure = "timeout";
          reject(new Error("capture handshake timeout"));
        }, 8000); }),
      ]);
      if (response?.ok !== true) {
        failure = response?.reason === "bootstrap_rejected" ? "bootstrap_rejected" : "not_acknowledged";
        throw new Error("capture handshake not acknowledged");
      }
      recordStartupResult("accepted");
      report?.("connect", "accepted");
      if (failures) report?.("retry", "recovered");
      failures = 0;
      showStatus("connected", "Capture extension connected. Keep this host window open.");
      void watchWake();
    } catch {
      recordStartupResult(failure);
      report?.("connect", failure);
      failures++;
      if (failures >= 6) {
        report?.("retry", "exhausted");
        clearInterval(retryTimer);
        stopped = true;
        wakeStream?.abort();
        showStatus("failed", "Capture extension could not connect. Update or reload AkuBridge in this capture profile, then restart AkuBrowser. Sign-ins have been preserved.");
      } else {
        report?.("retry", "scheduled");
        showStatus("retrying", `Capture extension not ready; retry ${failures}/6. The running extension may need an update or reload.`);
        // A fresh document can send before the worker can receive its first message.
        if (initial && failure === "send_failed" && !stopped) startupRetry = setTimeout(connect, 1000);
      }
    } finally {
      clearTimeout(timeout);
      inFlight = false;
    }
  };
  const retryTimer = setInterval(connect, 10_000);
  window.addEventListener("pagehide", () => {
    stopped = true;
    clearTimeout(startupRetry);
    clearInterval(retryTimer);
    wakeStream?.abort();
  }, { once: true });
  report?.("connect", "pending");
  void connect();
})();
