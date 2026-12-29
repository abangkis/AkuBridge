(() => {
  const runtimeRevision = "source-freshness-runtime-v2";
  const sourceAdapters = globalThis.AkuSourceAdapters;
  if (!sourceAdapters) throw new Error("AkuBridge source-adapter runtime was not loaded.");

  function probe(source) {
    const adapter = sourceAdapters.get(source);
    const strategy = adapter.freshness;
    const candidates = adapter.discoverCandidates({ compactText, uniqueElements }).candidates ?? [];
    const visibleCandidates = candidates.filter(isVisibleInWindow).slice(0, 3);
    const byID = !!strategy.visiblePostIDs && adapter.feedIdentity.matchesFeedURL(window.location.href);
    const pending = detectPendingControl(
      strategy.pendingContentPattern,
      strategy.rejectInsideFeedCandidate ? candidates : [],
    );
    return {
      runtimeRevision,
      source,
      strategy: {
        version: strategy.version,
        wakeWhenBackground: strategy.wakeWhenBackground,
        settledWakeIsCurrent: strategy.settledWakeIsCurrent,
        wakeObservationMs: strategy.wakeObservationMs,
        stableNewFeedMs: strategy.visiblePostIDs && !byID ? undefined : strategy.stableNewFeedMs,
        probeIntervalMs: strategy.probeIntervalMs,
        revealSupported: strategy.revealSupported,
        revealObservationMs: strategy.revealObservationMs,
        rejectInsideFeedCandidate: strategy.rejectInsideFeedCandidate === true,
      },
      documentVisibility: document.visibilityState,
      pendingContentDetected: Boolean(pending),
      pendingContentLabel: pending?.label ?? "",
      ...(byID && { fingerprintByID: true }),
      feedFingerprint: byID ? strategy.visiblePostIDs(visibleCandidates) : fingerprint(visibleCandidates),
      visibleCandidateCount: visibleCandidates.length,
      scrollY: Math.round(readScrollY(candidates)),
      checkedAt: new Date().toISOString(),
    };
  }

  async function reveal(source, { timeoutMs = 5_000, settleMs = 700 } = {}) {
    const adapter = sourceAdapters.get(source);
    if (adapter.freshness.revealSupported !== true) {
      throw new Error(`The ${source} adapter does not support pending-content reveal.`);
    }
    const candidates = adapter.discoverCandidates({ compactText, uniqueElements }).candidates ?? [];
    const signal = detectPendingControl(
      adapter.freshness.pendingContentPattern,
      adapter.freshness.rejectInsideFeedCandidate ? candidates : [],
    );
    if (!signal?.element?.isConnected || typeof signal.element.click !== "function") {
      throw new Error("The pending new-content control was no longer available.");
    }
    const before = probe(source);
    if (adapter.freshness.visiblePostIDs && (!before.fingerprintByID || !before.feedFingerprint ||
        !signal.element.isConnected || before.pendingContentLabel !== signal.label)) {
      throw new Error("Cannot verify the visible feed before revealing pending posts.");
    }
    signal.element.click();
    const observationMs = Math.max(
      clampInteger(timeoutMs, 500, 15_000, 5_000),
      clampInteger(adapter.freshness.revealObservationMs, 500, 15_000, 5_000),
    );
    const deadline = Date.now() + observationMs;
    let after = before;
    while (Date.now() < deadline) {
      await delay(Math.min(100, deadline - Date.now()));
      after = probe(source);
      if (globalThis.AkuBoundedCapturePolicy.hasChangedFeedProbe(before, after)) break;
    }
    if (!globalThis.AkuBoundedCapturePolicy.hasChangedFeedProbe(before, after)) {
      throw new Error(
        `The ${source} pending-content control "${signal.label}" did not reveal a changed, visible feed within ${observationMs}ms.`,
      );
    }
    await delay(clampInteger(settleMs, 100, 2_000, 700));
    if (!adapter.matchesPage() || (before.fingerprintByID && !adapter.feedIdentity.matchesFeedURL(window.location.href))) {
      throw new Error(`The ${source} pending-content action left the approved source page.`);
    }
    const settled = probe(source);
    if (before.fingerprintByID && !globalThis.AkuBoundedCapturePolicy.hasChangedFeedProbe(before, settled)) {
      throw new Error("The changed post was no longer visible after settling.");
    }
    return {
      evidence: "feed_fingerprint_changed",
      label: signal.label,
      preActionScrollY: before.scrollY,
      postActionScrollY: settled.scrollY,
    };
  }

  // The capture host owns waiting and identity verification. Keep control
  // discovery shared, but fence the synchronous click to its exact feed route
  // and deadline so an expired evaluation cannot mutate a later page.
  function activatePending(source, { expectedPageUrl, deadlineAt } = {}) {
    const adapter = sourceAdapters.get(source);
    const fail = (code) => { throw Object.assign(new Error(code), { code }); };
    const check = () => {
      if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt) fail("freshness_deadline");
      if (typeof expectedPageUrl !== "string" || location.href !== expectedPageUrl || !adapter.matchesPage()) {
        fail("freshness_route_changed");
      }
      const contract = adapter.feedIdentity;
      if (typeof contract?.matchesFeedURL !== "function" || !contract.matchesFeedURL(location.href)) {
        fail("freshness_route_changed");
      }
    };
    if (adapter.freshness.revealSupported !== true || adapter.freshness.verification?.enabled !== true) {
      fail("freshness_reveal_unsupported");
    }
    check();
    const candidates = adapter.discoverCandidates({ compactText, uniqueElements }).candidates ?? [];
    const signal = detectPendingControl(adapter.freshness.pendingContentPattern,
      adapter.freshness.rejectInsideFeedCandidate ? candidates : []);
    if (!signal?.element?.isConnected || typeof signal.element.click !== "function") {
      fail("freshness_control_unavailable");
    }
    check();
    signal.element.click();
    return { activated: true, label: signal.label.slice(0, 160) };
  }

  function detectPendingControl(pattern, feedCandidates = []) {
    for (const element of document.querySelectorAll('button,[role="button"]')) {
      if (!isVisibleInWindow(element)) continue;
      if (feedCandidates.some((candidate) => candidate === element || candidate.contains(element))) {
        continue;
      }
      const label = compactText(element.innerText || element.textContent);
      if (pattern.test(label)) return { label, element };
    }
    return null;
  }

  function fingerprint(candidates) {
    return candidates
      .map((element) => compactText(element.innerText).slice(0, 400))
      .filter(Boolean)
      .join("|");
  }

  function readScrollY(candidates) {
    for (const candidate of candidates.slice(0, 5)) {
      let current = candidate?.parentElement ?? null;
      while (current) {
        const overflowY = getComputedStyle(current).overflowY;
        if (/^(auto|scroll)$/.test(overflowY) && current.scrollHeight > current.clientHeight + 2) {
          return current.scrollTop;
        }
        current = current.parentElement;
      }
    }
    return window.scrollY;
  }

  function isVisibleInWindow(element) {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight &&
      rect.right > 0 && rect.left < window.innerWidth;
  }

  function compactText(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
  }

  function uniqueElements(elements) {
    return [...new Set(elements.filter((element) => element instanceof Element))];
  }

  function clampInteger(value, minimum, maximum, fallback) {
    return Number.isInteger(value) ? Math.max(minimum, Math.min(maximum, value)) : fallback;
  }

  function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, milliseconds)));
  }

  globalThis.AkuSourceFreshnessRuntime = Object.freeze({
    runtimeRevision,
    probe,
    reveal,
    activatePending,
  });
})();
