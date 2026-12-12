(() => {
  if (globalThis.AkuCaptureDecisionDiagnostics) return;
  const phases = {
    x_post_roots: {
      post_root: ["matched_article", "row_article_count", "row_link_count", "row_identity_mismatch"],
      quote_root: ["explicit_quote", "wrapped_article", "home_card", "text_link", "none"],
    },
    background_dispatch: {
      wake: ["host", "alarm", "startup", "configured", "after_command"],
      admission: ["busy", "owner_changed", "lease_blocked", "empty", "ready", "expired", "run_changed"],
      command: ["started", "completed", "failed", "already_claimed", "capture_spacing", "temporary_backoff", "empty", "capture_active", "unavailable"],
      retry: ["scheduled", "deferred"],
    },
    background_lease: {
      worker_recovery: ["blocked", "verified"],
      inspect: ["nonterminal", "terminal", "missing", "auth_denied", "request_failed", "invalid_response"],
      source_cleanup: ["verified", "unverified"],
      decision: ["continue", "wait", "retire", "release"],
      terminal_cleanup: ["verified", "unverified"],
    },
    surface_delivery: {
      feed_recovery: [
        "moved", "already_attempted", "owner_mismatch", "ledger_mismatch", "journal_unavailable",
        "window_unavailable", "window_shared", "window_focused", "tab_mismatch", "tab_inactive",
        "tab_discarded", "navigation_pending", "tab_unavailable", "route_changed", "canonical_feed",
        "window_state", "document_unverified", "binding_changed",
      ],
      preparation: ["navigation", "lease", "readiness", "window_move", "document_pin", "activation", "retry_readiness"],
      receipt: ["recorded", "failed", "retry", "owner_changed", "recovered", "exhausted"],
    },
    capture_host: {
      entry: ["started"],
      worker_receipt: ["received"],
      connect: ["pending", "accepted", "not_acknowledged", "bootstrap_rejected", "timeout", "send_failed"],
      retry: ["scheduled", "exhausted", "recovered"],
    },
  };

  const messageType = "AKU_BRIDGE_CAPTURE_DECISION";
  function write(event) {
    try { console.info("bridge_activity", event); } catch { /* Best effort. */ }
  }

  function publish(event) {
    if (["background_lease", "background_dispatch", "surface_delivery"].includes(event.operation) ||
        !globalThis.chrome?.runtime?.sendMessage) {
      write(event);
      return;
    }
    // Defer the observation until after the caller dispatches the real CONNECT.
    void Promise.resolve().then(() => chrome.runtime.sendMessage({ type: messageType, event }))
      .then(reply => { if (reply?.ok !== true) write(event); }, () => write(event));
  }

  function receive(event, expectedOperation) {
    if (!["capture_host", "x_post_roots"].includes(expectedOperation) || event?.operation !== expectedOperation) return false;
    const { phase, outcome, sequence } = event;
    const vocabulary = phases[expectedOperation];
    if (typeof phase !== "string" || !Object.hasOwn(vocabulary, phase) || !vocabulary[phase].includes(outcome) ||
        !Number.isSafeInteger(sequence) || sequence < 1) return false;
    write({ operation: expectedOperation, phase, sequence, outcome });
    return true;
  }

  function create(operation) {
    if (!Object.hasOwn(phases, operation)) return;
    const vocabulary = phases[operation];
    const observed = new Map();
    let recorder;
    return (phase, outcome) => {
      try {
        if (!Object.hasOwn(vocabulary, phase) || !vocabulary[phase].includes(outcome)) return;
        // A document can inspect the same DOM shapes hundreds of times. For
        // lifecycle operations retain transitions, including failure recovery.
        const key = operation === "x_post_roots" ? outcome : phase;
        if (observed.get(key) === outcome) return;
        recorder ??= globalThis.AkuDiagnosticRecorder.create(operation);
        recorder.advance(phase);
        recorder.disposition(outcome);
        const { location, sequence, disposition } = recorder.snapshot();
        publish({ ...location, sequence, outcome: disposition });
        observed.set(key, outcome);
      } catch { /* Diagnostics cannot interrupt capture or cleanup. */ }
    };
  }
  globalThis.AkuCaptureDecisionDiagnostics = Object.freeze({ create, receive, messageType });
})();
