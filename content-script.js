(() => {
  const runtimeRevision = "source-adapters-v227";
  const CAPTURE_DEADLINE_RESERVE_MS = 2_000;
  if (globalThis.__akuBrowserSourceBridgeRevision === runtimeRevision) return;
  if (globalThis.__akuBrowserSourceBridgeMessageHandler) {
    chrome.runtime.onMessage.removeListener(globalThis.__akuBrowserSourceBridgeMessageHandler);
  }
  globalThis.__akuBrowserSourceBridgeRevision = runtimeRevision;

  const capturePolicy = globalThis.AkuBoundedCapturePolicy;
  const capturePrimitives = globalThis.AkuCapturePrimitives;
  const qualityPolicy = globalThis.AkuCaptureQualityPolicy;
  const sourceAdapters = globalThis.AkuSourceAdapters;
  const freshnessRuntime = globalThis.AkuSourceFreshnessRuntime;
  const mediaAcquisitionEngine = globalThis.AkuMediaAcquisitionEngine;
  const mediaPostProcessor = globalThis.AkuMediaPostProcessor;
  let captureProgress;
  const xReplyDOM = new WeakMap();
  const deferredQualityFacts = new WeakMap();
  const activeProgress = new Map();
  try { captureProgress = newCaptureProgress(); } catch { /* Diagnostics are optional. */ }
  if (!capturePolicy) throw new Error("AkuBridge bounded-capture policy was not loaded.");
  if (!capturePrimitives) throw new Error("AkuBridge capture primitives were not loaded.");
  if (!qualityPolicy) throw new Error("AkuBridge capture-quality policy was not loaded.");
  if (!sourceAdapters) throw new Error("AkuBridge source-adapter runtime was not loaded.");
  if (!freshnessRuntime) throw new Error("AkuBridge source-freshness runtime was not loaded.");
  if (!mediaAcquisitionEngine) throw new Error("AkuBridge media-acquisition engine was not loaded.");
  if (!mediaPostProcessor) throw new Error("AkuBridge media-post processor was not loaded.");
  const deferredMediaInbox = mediaPostProcessor.createDeferredInbox({ maxEntries: 8, ttlMs: 2_000 });
  updateCaptureProgress("idle");

  const messageHandler = (message, _sender, sendResponse) => {
    if (message?.type === "AKU_BROWSER_CAPTURE_DIAGNOSTICS") {
      if (message.attemptId !== undefined) {
        const progress = activeProgress.get(message.attemptId);
        sendResponse(progress ? { ok: true, attemptId: message.attemptId,
          sequence: progress.snapshot().sequence, diagnostics: progress.latest() } : { ok: false });
        return false;
      }
      sendResponse({ ok: true, diagnostics: globalThis.__akuBrowserCaptureProgress });
      return false;
    }
    if (message?.type === "AKU_BROWSER_DIAGNOSTIC_STEP") {
      runDiagnosticStep(message).then(value => sendResponse({ ok: true, value }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    if (message?.type === "AKU_BROWSER_LINKEDIN_COMMENT_LOOKUP") {
      const adapter = sourceAdapters.get("linkedin");
      const expected = adapter.recapture.id(message.target);
      if (window.top !== window || document.readyState !== "complete" || !expected ||
          expected !== adapter.recapture.id(window.location.href)) return false;
      if (adapter.loginRequired() || document.querySelector('iframe[src*="captcha"], form[action*="challenge"]')) {
        sendResponse({ status: "verification" });
        return false;
      }
      const { candidates } = discoverSourceCandidates("linkedin", message.target);
      const { container } = adapter.recapture.select(adapter, candidates, expected, isVisibleInViewport);
      const directContext = container && adapter.lookupActorComments(container, message.target,
        message.actorUrl, { compactText, structuredText });
      sendResponse(directContext?.length ? { status: "found", postUrl: message.target, directContext } :
        { status: directContext ? "not_found" : "pending" });
      return false;
    }
    if (message?.type === "AKU_BROWSER_LINKEDIN_SIDEBAR_PROBE" || message?.type === "AKU_BROWSER_LINKEDIN_IDENTITY_PROBE") {
      const owner = () => {
        if (window.top !== window || document.readyState !== "complete" ||
            window.location.href !== message.boundUrl) return null;
        const adapter = sourceAdapters.get("linkedin");
        const expected = adapter.recapture.id(message.target);
        if (!expected || expected !== adapter.recapture.id(window.location.href)) return null;
        const { candidates } = discoverSourceCandidates("linkedin", message.target);
        return adapter.recapture.select(adapter, candidates, expected, isVisibleInViewport).container;
      };
      if (message.type === "AKU_BROWSER_LINKEDIN_IDENTITY_PROBE") {
        sourceAdapters.get("linkedin").recapture.probeIdentity(owner, message.target)
          .then(identity => sendResponse({ identity })).catch(() => sendResponse({ identity: null }));
        return true;
      }
      globalThis.AkuLinkedInPromotionPolicy.probeSidebar(owner, isVisibleInViewport)
        .then(sidebar => sendResponse({ sidebar })).catch(() => sendResponse({ sidebar: null }));
      return true;
    }
    if (message?.type === "AKU_BROWSER_PASSIVE_SAMPLE") {
      const source = message.source;
      const diagnostics = globalThis.AkuPageDiagnostics;
      if (window.top !== window || window.location.protocol !== "https:" ||
          !["feed", "feed_variant"].includes(diagnostics.route(source, window.location))) {
        sendResponse({ ok: false });
        return false;
      }
      const readiness = probeSourceReadiness(source, false, true);
      const page = globalThis.AkuPageDiagnostics.sample(window, source, isVisibleInViewport,
        readiness.windowVisibleSelectorCandidateCount);
      sendResponse({ ok: true, adapterVersion: readiness.adapterVersion, sample: {
        state: readiness.state, visible: document.visibilityState === "visible",
        documentFocused: document.hasFocus(), candidates: readiness.selectorCandidateCount,
        cards: readiness.passiveCards ?? null, page,
        preloadFrame: Array.from(document.querySelectorAll("iframe[src]")).slice(0, 24).some(frame => {
          try { return diagnostics.route(source, new URL(frame.src)) === "preload"; }
          catch { return false; }
        }),
      } });
      return false;
    }
    if (message?.type === "AKU_BROWSER_LINKEDIN_LAYOUT_RETRY") {
      if (!_sender?.id || _sender.id !== chrome.runtime.id || _sender.tab || window.top !== window ||
          !Number.isFinite(message.deadline) || Date.now() >= message.deadline ||
          location.href !== message.feedUrl || document.hasFocus() || document.readyState !== "complete" ||
          !globalThis.AkuSourceFeedRoutes?.matchesManagedFeed("linkedin", location.href)) {
        sendResponse({ ok: false });
        return false;
      }
      const sample = probeSourceReadiness("linkedin", true);
      let resizeDispatched = false;
      if (sample.state === "feed_not_visible") {
        sample.pageSample = globalThis.AkuPageDiagnostics?.sample(window, "linkedin", isVisibleInViewport,
          sample.windowVisibleSelectorCandidateCount);
      }
      if (message.requestLayout === true && sample.state === "feed_not_visible" &&
          !sample.loadingIndicator && sample.feedRootPresent && !sample.availability &&
          Date.now() < message.deadline) {
        window.dispatchEvent(new Event("resize"));
        resizeDispatched = true;
      }
      sendResponse({ ok: Date.now() < message.deadline, sample, resizeDispatched });
      return false;
    }
    if (message?.type === "AKU_BROWSER_LINKEDIN_PAINT_SAMPLE") {
      if (!_sender?.id || _sender.id !== chrome.runtime.id || _sender.tab || window.top !== window ||
          !Number.isFinite(message.deadline) || Date.now() >= message.deadline ||
          location.href !== message.feedUrl || document.hasFocus() ||
          !globalThis.AkuSourceFeedRoutes?.matchesManagedFeed("linkedin", location.href)) {
        sendResponse({ ok: false });
        return false;
      }
      const sample = probeSourceReadiness("linkedin");
      sendResponse({ ok: Date.now() < message.deadline, visible: sample.visibleSelectorCandidateCount > 0 });
      return false;
    }
    if (message?.type === "AKU_BROWSER_INSTAGRAM_PAINT_SAMPLE") {
      if (!_sender?.id || _sender.id !== chrome.runtime.id || _sender.tab || window.top !== window ||
          !Number.isFinite(message.deadline) || Date.now() >= message.deadline ||
          location.href !== globalThis.AkuSourceFeedRoutes.routes.instagram.feedUrl) {
        sendResponse({ ok: false });
        return false;
      }
      const sample = probeSourceReadiness("instagram", false, false, null, true);
      if (!sample.instagramDOM || Date.now() >= message.deadline) {
        sendResponse({ ok: false });
        return false;
      }
      const { instagramDOM, feedRootPresent, structuralCandidateCount,
        selectorCandidateCount, visibleSelectorCandidateCount } = sample;
      sendResponse({ ok: true, sampledAt: Date.now(), readiness: {
        instagramDOM, feedRootPresent, structuralCandidateCount, selectorCandidateCount, visibleSelectorCandidateCount,
      } });
      return false;
    }
    if (message?.type === "AKU_BROWSER_PROBE_SOURCE_READY") {
      const readiness = probeSourceReadiness(message.source, message.captureLayout === true, false, null, false, message.recaptureTarget);
      if (message.captureLayout) {
        const page = globalThis.AkuPageDiagnostics?.sample(window, message.source, isVisibleInViewport,
          readiness.windowVisibleSelectorCandidateCount);
        if (page) readiness.pageSample = page;
      }
      if (message.source === "x") {
        const navigation = readWindowedXNavigation();
        if (navigation) readiness.windowedNavigation = navigation;
      }
      sendResponse({ ok: true, readiness });
      return false;
    }
    if (message?.type === "AKU_BROWSER_REVEAL_READY_CANDIDATE") {
      let reveal = { moved: false, reason: Date.now() < message.deadline ? "guard_failed" : "deadline" };
      if (_sender?.id && _sender.id === chrome.runtime.id && !_sender.tab && Date.now() < message.deadline &&
          window === window.top && !document.hasFocus() && location.href === message.feedUrl &&
          globalThis.AkuSourceFeedRoutes.matchesManagedFeed(message.source, location.href)) {
        // Recompute the filtered set synchronously in the pinned document.
        // A previous probe cannot supply a selector, element or scroll distance.
        reveal.reason = "state_changed";
        probeSourceReadiness(message.source, false, false, (adapter, context, candidates) => {
          reveal = Date.now() < message.deadline
            ? revealVerifiedCandidate(adapter, context, candidates, message.preserveLeadIn === true)
            : { moved: false, reason: "deadline" };
        });
      }
      sendResponse({ ok: true, ...reveal });
      return false;
    }
    if (message?.type === "AKU_BROWSER_RECOVER_SOURCE_READINESS") {
      const challenge = detectXAccessChallenge(message.source);
      if (challenge) {
        sendResponse({ ok: true, recovery: {
          attempted: false,
          outcome: "challenge_required",
          challengeCategory: challenge.category,
        } });
        return false;
      }
      const adapter = sourceAdapters.get(message.source);
      const recovery = adapter.recoverReadiness?.(message.readiness ?? {}) ?? {
        attempted: false,
        outcome: "unsupported",
      };
      sendResponse({ ok: true, recovery });
      return false;
    }
    if (message?.type === "AKU_BROWSER_PROBE_SOURCE_FRESHNESS") {
      const challenge = detectXAccessChallenge(message.source);
      if (challenge) {
        sendResponse({ ok: false, code: challenge.code, challengeCategory: challenge.category });
        return false;
      }
      const freshness = freshnessRuntime.probe(message.source);
      if (message.source === "instagram" && message.notificationSample) {
        sourceAdapters.get(message.source).observeNotification?.(message.notificationSample);
      }
      sendResponse({ ok: true, freshness });
      return false;
    }
    if (message?.type === "AKU_BROWSER_REVEAL_PENDING_CONTENT") {
      try {
        assertNoXAccessChallenge(message.source);
      } catch (error) {
        sendResponse(challengeResponse(error));
        return false;
      }
      freshnessRuntime.reveal(message.source, message.options)
        .then((freshness) => sendResponse({ ok: true, freshness }))
        .catch((error) => sendResponse(challengeResponse(error)
          ?? { ok: false, message: String(error?.message ?? error) }));
      return true;
    }
    if (message?.type === "AKU_BROWSER_STRUCTURED_MEDIA_READY") {
      sendResponse({
        ok: deferredMediaInbox.deliver(message.requestId, message.evidence),
      });
      return false;
    }
    if (message?.type !== "AKU_BROWSER_COLLECT_VISIBLE") return undefined;
    const report = createCaptureReport(message.payload);
    const actions = message.payload.source === "linkedin" ? { lastAction: "none", embedAttempted: false } : null;
    collectBoundedObservation(message.payload, report.progress, actions)
      .then(observation => ({ ok: true, observation }))
      .catch(error => challengeResponse(error) ?? { ok: false, message: String(error?.message ?? error),
        ...(error?.continuation ? { continuation: error.continuation } : {}) })
      .then(response => {
        if (actions) response.linkedInActions = actions;
        if (message.payload.sourceReadiness) {
          const page = globalThis.AkuPageDiagnostics?.sample(window, message.payload.source, isVisibleInViewport);
          if (page) response.pageSample = page;
        }
        sendResponse(response);
      })
      .finally(() => report.dispose());
    return true;
  };
  globalThis.__akuBrowserSourceBridgeMessageHandler = messageHandler;
  chrome.runtime.onMessage.addListener(messageHandler);

  function readWindowedXNavigation() {
    const { location } = window;
    if (window.top !== window || location.origin !== "https://x.com" || location.pathname !== "/home") return;
    try {
      const entries = performance.getEntriesByType("navigation");
      if (entries.length !== 1) return { state: "not_observed" };
      const entry = entries[0];
      const url = new URL(entry.name);
      // A reused tab may have reached /home through a same-document route change.
      if (url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search) {
        return { state: "not_observed" };
      }
      const result = { state: "matched", httpStatusSource: "not_observed" };
      const status = entry.responseStatus;
      if (Number.isInteger(status) && status >= 200 && status <= 599) {
        result.httpStatus = status;
        result.httpStatusSource = "navigation_timing";
      }
      if (["http/1.1", "h2", "h3"].includes(entry.nextHopProtocol)) result.protocol = entry.nextHopProtocol;
      if (["navigate", "reload", "back_forward", "prerender"].includes(entry.type)) result.navigationType = entry.type;
      if (Number.isInteger(entry.redirectCount) && entry.redirectCount >= 0 && entry.redirectCount <= 20) {
        result.redirectCount = entry.redirectCount;
      }
      if (["cache", "navigational-prefetch"].includes(entry.deliveryType)) result.deliveryType = entry.deliveryType;
      if (Number.isFinite(entry.workerStart)) result.serviceWorkerInvolved = entry.workerStart > 0;
      if (typeof navigator.userAgent === "string") result.userAgentHeadless = /\bHeadlessChrome\//i.test(navigator.userAgent);
      const brands = navigator.userAgentData?.brands;
      if (Array.isArray(brands)) result.clientHintsHeadless = brands.some(brand => brand?.brand === "HeadlessChrome");
      return result;
    } catch {
      return { state: "unavailable" };
    }
  }

  // Only the original visible cards can participate in the combined experiment.
  const diagnosticBatches = new WeakMap();
  async function runDiagnosticStep({ source, step, adapterVersion, batch }) {
    const adapter = sourceAdapters.get(source);
    const active = () => window.top === window && document.visibilityState === "visible" &&
      document.hasFocus() && window.location.protocol === "https:" &&
      ["feed", "feed_variant"].includes(globalThis.AkuPageDiagnostics.route(source, window.location)) &&
      sourceMatchesPage(source);
    if (adapter.version !== adapterVersion || !active()) throw new Error("Inactive diagnostic document");
    assertNoXAccessChallenge(source);
    if (step === "probe") return freshnessRuntime.probe(source);
    let expansionAction = null;
    const report = event => {
      if (event.isTrusted) return;
      const control = event.target.closest?.('button, [role="button"], [role="menuitem"], a[href]');
      const label = control?.getAttribute("aria-label") || control?.textContent || "";
      const expansionClick = expansionAction && adapter.contentExpansion?.buttonSelector &&
        event.target.closest?.(adapter.contentExpansion.buttonSelector);
      const kind = expansionClick ? expansionAction : (/\bembed this post\b/i.test(label) ? "embed"
        : /\b(close|dismiss)\b/i.test(label) ? "close"
        : control?.getAttribute("aria-haspopup") === "menu" || /\b(more|control menu)\b/i.test(label)
          ? "menu" : control ? "button" : "other");
      chrome.runtime.sendMessage({ type: "AKU_BROWSER_STAGE_CLICK", kind, focused: document.hasFocus() })
        .catch(() => undefined);
    };
    window.addEventListener("click", report, true);
    try {
      if (step === "reveal") return await freshnessRuntime.reveal(source);
      const isolated = step === "expansion";
      if (!(isolated ? adapter.contentExpansion : ["permalinks", "expand"].includes(step) && adapter.recoverPermalinks) ||
          probeSourceReadiness(source).state !== "feed_ready") throw new Error("Recovery unavailable");
      let controlWait;
      if (isolated) {
        const started = performance.now();
        // Match the previous wake observation window without running freshness.
        controlWait = { firstControlMs: null, elapsedMs: 0, initial: null, final: null };
        await waitForValue(() => {
          if (!active()) throw new Error("Diagnostic lost focus");
          const current = discoverSourceCandidates(source).candidates;
          const scroll = getScrollContext(source, current);
          const count = current.filter(card => isVisibleInViewport(card, scroll) && isVisibleInViewport(card, window))
            .slice(0, Math.min(8, adapter.maxBlocksPerSnapshot ?? 8))
            .filter(card => capturePrimitives.findExpansionButton(card, adapter, "more")).length;
          controlWait.elapsedMs = Math.round(performance.now() - started);
          controlWait.initial ??= count;
          controlWait.final = count;
          if (count) controlWait.firstControlMs ??= controlWait.elapsedMs;
          return count > 0 && controlWait.elapsedMs >= 4000;
        }, 28, 250);
        if (!active() || probeSourceReadiness(source).state !== "feed_ready") throw new Error("Feed changed");
      }
      const { candidates } = discoverSourceCandidates(source);
      const root = getScrollContext(source, candidates);
      const cards = candidates.filter(card => isVisibleInViewport(card, root) && isVisibleInViewport(card, window))
        .slice(0, Math.min(8, adapter.maxBlocksPerSnapshot ?? 8));
      if (step === "expand" || isolated) {
        if (!isolated && !batch) throw new Error("Missing diagnostic batch");
        const results = [];
        const deadline = Date.now() + 5000;
        for (const card of cards) {
          if (!isolated) {
            if (diagnosticBatches.get(card) !== batch) continue;
            diagnosticBatches.delete(card);
          }
          if (!active()) throw new Error("Diagnostic lost focus");
          if (!card.isConnected || !isVisibleInViewport(card, window)) continue;
          const trace = isolated ? globalThis.AkuExpansionDiagnostics.create(card, adapter,
            root => readExpansionText(root, source, adapter)) : null;
          trace?.sample("before");
          expansionAction = "expand";
          const expansion = await expandSourceContent(card, source, deadline, active);
          const state = expansion.state;
          if (!active()) throw new Error("Diagnostic lost focus");
          trace?.sample("after");
          expansionAction = null;
          if (trace && state === "expand_failed" && Date.now() + 750 < deadline) {
            await delay(750);
            if (!active()) throw new Error("Diagnostic lost focus");
            trace.sample("settled");
          }
          expansionAction = "restore";
          const restore = await restoreSourceContent(expansion);
          expansionAction = null;
          if (expansion.expanded) trace?.sample("restored");
          results.push({ state, expanded: expansion.expanded, restore,
            ...(trace ? { diagnostic: trace.snapshot() } : {}) });
          if (!active() || Date.now() >= deadline) break;
        }
        return { cards: results, controlWait };
      }
      if (batch) for (const card of cards) diagnosticBatches.set(card, batch);
      const missing = cards.filter(card => !findPermalinkDetails(card, source, card.querySelector("time")));
      const links = await adapter.recoverPermalinks(missing, Date.now() + 5000, {
        findPermalinkDetails, isVisibleInViewport, diagnosticScrollRoot: root, diagnosticSnapshotIndex: 0,
        diagnosticCandidateIndex: card => candidates.indexOf(card),
        diagnosticMenuTracker: source === "linkedin" ? globalThis.AkuLinkedInRecoveryDiagnostics?.createMenuTracker?.() : null,
        waitForValue: (read, attempts, interval) => waitForValue(() => {
          if (!active()) throw new Error("Diagnostic lost focus");
          return read();
        }, attempts, interval),
      });
      return { candidates: cards.length, direct: cards.length - missing.length,
        attempted: missing.filter(card => links.has(card)).length,
        recovered: missing.filter(card => links.get(card)?.url).length,
        blocked: missing.filter(card => links.get(card)?.blockerDiagnostic).length };
    } finally {
      window.removeEventListener("click", report, true);
    }
  }

  function probeSourceReadiness(source, captureLayout = false, passive = false, reveal = null, paintSample = false, recaptureTarget = null) {
    if (!sourceMatchesPage(source)) {
      return {
        ...readiness("wrong_page", source, 0, 0, false, false),
        ...xDOMShadow(source, { access: "wrong_route" }),
      };
    }
    const challenge = source === "x"
      ? capturePrimitives.detectXAccessChallenge(document, window.location)
      : null;
    if (challenge) {
      return {
        ...readiness(
          "challenge_required", source, 0, 0, false, false, "window", 0, 0, 0,
          {}, null, 0, 0, { diagnosis: "access_challenge" }, challenge,
        ),
        ...xDOMShadow(source, { access: "challenge_required" }),
      };
    }
    const adapter = sourceAdapters.get(source);
    const loginRequired = adapter.loginRequired?.() === true;
    const availability = adapter.availability?.() ??
      (recaptureTarget && !loginRequired ? adapter.recapture?.availability?.() : null) ?? null;
    const discovery = discoverSourceCandidates(source, recaptureTarget);
    const readinessCandidates = discovery.readinessCandidates ?? discovery.candidates;
    const hasReadinessFilter = typeof adapter.captureReadinessRejections === "function";
    const rejections = new Map();
    const candidates = hasReadinessFilter
      ? discovery.candidates.filter((element) => {
        const reasons = adapter.captureReadinessRejections(element, { compactText, uniqueElements });
        if (!reasons) return true;
        rejections.set(element, reasons);
        return false;
      })
      : discovery.candidates;
    const loading = Boolean(document.querySelector(
      '[aria-busy="true"], .artdeco-loader, [data-test-id*="loading" i]',
    ));
    const feedRoot = adapter.feedRootPresent?.() === true;
    const scrollContext = getScrollContext(source, discovery.candidates);
    const visible = element => candidateVisible(adapter, element, scrollContext);
    const visibleCandidates = candidates.filter(visible);
    const visibleReadinessCandidates = readinessCandidates === candidates ? visibleCandidates : readinessCandidates.filter(visible);
    const visualHydration = summarizeVisualHydration(source, visibleCandidates);
    const windowVisibleCandidates = scrollContext === window ? visibleCandidates :
      candidates.filter(element => candidateVisible(adapter, element, window));
    const baseState = capturePrimitives.sourceReadinessState({
      availability, loginRequired, loading, documentReady: document.readyState === "complete",
      visibleCandidateCount: visibleCandidates.length,
      visibleStructuralCandidateCount: visibleReadinessCandidates.length,
      candidateCount: candidates.length, structuralCandidateCount: readinessCandidates.length,
      feedRootPresent: feedRoot,
    });
    const assessment = sourceAdapters.assessReadiness(source, {
      state: baseState,
      loadingIndicator: loading,
      feedRootPresent: feedRoot,
      selectorCandidateCount: candidates.length,
      visibleSelectorCandidateCount: visibleCandidates.length,
      structuralCandidateCount: readinessCandidates.length,
      visibleStructuralCandidateCount: visibleReadinessCandidates.length,
      documentReadyState: document.readyState,
      ...visualHydration,
    });
    const result = readiness(
      assessment?.state ?? baseState,
      source,
      candidates.length,
      visibleCandidates.length,
      loading,
      feedRoot,
      describeScrollContext(scrollContext),
      windowVisibleCandidates.length,
      hasReadinessFilter ? candidates.length : discovery.semanticCandidateCount,
      discovery.actionAnchoredCandidateCount,
      visualHydration,
      availability,
      readinessCandidates.length,
      visibleReadinessCandidates.length,
      assessment,
    );
    if (discovery.linkedInDetail) result.linkedInDetail = discovery.linkedInDetail;
    if (source === "instagram" && (captureLayout || paintSample) && !loginRequired && !availability) {
      result.instagramDOM = {
        articles: discovery.selectorCounts?.main_article,
        permalinkLinks: discovery.selectorCounts?.native_permalink_links,
        visibility: document.visibilityState,
        focused: document.hasFocus?.(),
      };
    }
    if (passive && result.state === "feed_ready") {
      const cards = windowVisibleCandidates.slice(0, 8);
      const counts = { checked: cards.length, author: 0, text: 0, permalink: 0, authorAndText: 0 };
      for (const card of cards) {
        const author = compactText(adapter.findAuthor(card, { compactText }));
        const text = structuredText(adapter.extractText?.(card, { compactText, structuredText }) ?? card);
        const direct = findPermalinkDetails(card, source, card.querySelector("time"));
        if (author) counts.author++;
        if (text) counts.text++;
        if (direct?.url) counts.permalink++;
        if (author && text) counts.authorAndText++;
      }
      result.passiveCards = counts;
    }
    if (captureLayout && !loginRequired && !availability &&
        ["feed_hydrating", "feed_not_visible", "feed_empty", "selector_mismatch", "page_shell", "loading"].includes(result.state)) {
      const layout = globalThis.AkuReadinessLayout?.sample({ view: window, scrollContext,
        candidates: readinessCandidates, visible: visibleReadinessCandidates, rejections,
        childVisible: child => isVisibleInViewport(child, scrollContext),
        inspectPermalinkWrapper: adapter.inspectPermalinkWrapper, inspectArticleLinks: adapter.inspectArticleLinks });
      if (layout) result.layout = layout;
    }
    if (hasReadinessFilter) {
      const visibleRejections = visibleReadinessCandidates.map((element) => rejections.get(element)).filter(Boolean);
      result.candidateRejections = {
        visibleRejected: visibleRejections.length,
        missingAuthor: visibleRejections.filter((rejection) => rejection.missingAuthor).length,
        missingText: visibleRejections.filter((rejection) => rejection.missingText).length,
        missingMediaOrQuote: visibleRejections.filter((rejection) => rejection.missingMediaOrQuote).length,
        missingPermalink: visibleRejections.filter((rejection) => rejection.missingPermalink).length,
      };
      if (reveal && !passive && capturePolicy.canRevealCandidate(result)) {
        reveal(adapter, scrollContext, candidates);
      }
    }
    return {
      ...result,
      ...xDOMShadow(source, {
        adapter, candidates: readinessCandidates, loading, feedRoot,
        visible: element => isVisibleInViewport(element, scrollContext),
        access: loginRequired ? "login_required"
          : result.state === "source_unavailable" ? "unavailable" : "available",
      }),
    };
  }

  function xDOMShadow(source, sample) {
    if (source === "linkedin") {
      try {
        const diagnostic = globalThis.AkuLinkedInDOMShadow?.assess({ adapter: sourceAdapters.get(source), ...sample });
        return diagnostic ? { sharedDOMShadow: diagnostic } : {};
      } catch { return {}; }
    }
    if (source === "instagram") {
      try {
        const diagnostic = globalThis.AkuInstagramDOMShadow?.assess({ adapter: sourceAdapters.get(source), ...sample });
        return diagnostic ? { sharedDOMShadow: diagnostic } : {};
      } catch { return {}; }
    }
    const diagnostic = source === "x" ? globalThis.AkuXDOMShadow?.assess(sample) : null;
    return diagnostic ? { sharedDOMShadow: diagnostic } : {};
  }
  function readiness(
    state,
    source,
    selectorCandidateCount,
    visibleSelectorCandidateCount,
    loadingIndicator,
    feedRootPresent,
    scrollContext = "window",
    windowVisibleSelectorCandidateCount = 0,
    semanticSelectorCandidateCount = 0,
    actionAnchoredCandidateCount = 0,
    visualHydration = {},
    availability = null,
    structuralCandidateCount = selectorCandidateCount,
    visibleStructuralCandidateCount = visibleSelectorCandidateCount,
    assessment = null,
    challenge = null,
  ) {
    return {
      runtimeRevision,
      adapterRuntimeRevision: sourceAdapters.runtimeRevision,
      adapterVersion: sourceAdapters.get(source).version,
      state,
      source,
      selectorCandidateCount,
      visibleSelectorCandidateCount,
      loadingIndicator,
      feedRootPresent,
      scrollContext,
      windowVisibleSelectorCandidateCount,
      semanticSelectorCandidateCount,
      actionAnchoredCandidateCount,
      structuralCandidateCount,
      visibleStructuralCandidateCount,
      diagnosis: assessment?.diagnosis ?? null,
      recoveryHint: assessment?.recovery ?? null,
      ...(challenge ? { challengeCategory: challenge.category } : {}),
      ...visualHydration,
      availability,
      documentReadyState: document.readyState,
      checkedAt: new Date().toISOString(),
    };
  }

  async function collectBoundedObservation(payload, reportProgress = updateCaptureProgress, actions = null) {
    const source = payload.source;
    if (!sourceMatchesPage(source)) {
      throw new Error(`The active source page does not match ${source}.`);
    }
    assertNoXAccessChallenge(source);
    const structuredMediaPolicy = sourceAdapters.get(source).structuredMediaEvidence;
    const structuredMediaRuntime = structuredMediaPolicy?.runtime?.() ?? null;
    let structuredMediaPayload = structuredMediaPolicy?.payloadField
      ? payload[structuredMediaPolicy.payloadField]
      : null;
    let structuredMediaAcceptedCandidateCount = structuredMediaRuntime?.ingestStructured?.(
      structuredMediaPayload,
    ) ?? 0;
    const deferredMediaRequest = payload.structuredMediaRequest;
    const deferredMediaPromise = deferredMediaRequest?.requestId
      ? deferredMediaInbox.wait(
          deferredMediaRequest.requestId,
          deferredMediaRequest.waitMs,
        )
      : Promise.resolve(null);

    const plan = capturePolicy.normalizeCapturePlan(payload);
    const strategy = sourceAdapters.get(source);
    const delivery = payload.adapterGrant ? capturePolicy.deliveryWindow(payload) : null;
    const continuation = delivery && strategy.continuation;
    const snapshotPlan = {
      ...strategy.snapshotOptions?.({ actions, delivery }), ...plan,
      ...(strategy.recapture?.applies(payload.mode) ? {
        recaptureTarget: payload.targetUrl ?? "",
        recoverTargetVideo: strategy.recapture.prepareVideo?.(payload),
      } : {}),
    };
    const captureVisibilityMode =
      payload.tabAcquisition?.captureVisibilityMode ?? "same_window";
    reportProgress("capture_started", { source, scrolls: plan.scrolls });
    const startedAt = performance.now();
    const timing = continuation ? linkedInCaptureTiming(startedAt) : null;
    let operationDeadlineAtMs = Math.min(delivery?.deadline ?? Infinity, Date.now() + Math.max(
      1_000,
      plan.captureTimeoutMs - CAPTURE_DEADLINE_RESERVE_MS,
    ));
    let scrollContext = getScrollContext(source);
    const sourceFreshness = payload.sourceFreshness ?? await recoverActiveTabFreshness(source, plan);
    const currentPosition = readScrollPosition(scrollContext);
    const preActionPosition = {
      x: currentPosition.x,
      y: sourceFreshness.feedMutation && Number.isFinite(sourceFreshness.preActionScrollY)
        ? sourceFreshness.preActionScrollY
        : currentPosition.y,
    };
    const pendingNewContentSignal = sourceFreshness.pendingContentDetected
      ? { label: sourceFreshness.pendingContentLabel }
      : null;
    const pendingNewContentAction = sourceFreshness.pendingContentAction;
    const pendingContentActivationEvidence = sourceFreshness.feedMutation
      ? sourceFreshness.evidence
      : "";
    const feedMutation = sourceFreshness.feedMutation === true;
    if (feedMutation && !strategy.blocksFeedScroll?.()) {
      scrollContext = getScrollContext(source);
      scrollToContext(scrollContext, { x: 0, y: 0 });
      await delay(120);
    }
    const eligibility = delivery && strategy.scrollEligibility?.({
      targeted: Boolean(payload.targetUrl), continuing: Boolean(plan.continuation), seq: payload.adapterDelivery.seq,
      feedMutation, windowRoot: scrollContext === window, restore: plan.restoreScroll,
    });
    const firstInstagram = eligibility === "eligible";
    const guardInstagramFeed = source === "instagram" && !payload.targetUrl &&
      (firstInstagram || payload.tabAcquisition?.ownership === "managed");
    const instagramDeadline = firstInstagram ? Math.min(operationDeadlineAtMs,
      payload.instagramCommandStartMs + payload.adapterGrant.browserMs - payload.adapterDelivery.usedMs -
        CAPTURE_DEADLINE_RESERVE_MS, delivery.deadline - CAPTURE_DEADLINE_RESERVE_MS) : 0;
    const scrollSelection = eligibility
      ? { version: 1, before: {}, after: { reason: "not_requested" } } : null;
    function readNotificationTiming() {
      const state = payload.tabAcquisition?.notificationTiming;
      if (source !== "instagram" || !firstInstagram || !state || scrollSelection.notificationTiming) return;
      let summary;
      try {
        if (state === "bound") summary = strategy.notificationTiming?.(payload.diagnosticAttempt);
      } catch { /* A failed diagnostic cannot change the action or the capture. */ }
      scrollSelection.notificationTiming = summary ?? { version: 1, status: "unavailable" };
    }
    const markProbe = probe => { probe.atMs = Math.round(performance.now() - startedAt); };
    let initialFeed;
    function selectInternalFeed(probe) {
      markProbe(probe);
      function skip(reason) {
        probe.reason = reason;
        return null;
      }
      if (!firstInstagram) return skip(eligibility);
      if (!capturePolicy.instagramInternalScroll) return skip("disabled");
      if (!plan.scrolls) return skip("no_steps");
      if (delivery.full()) return skip("quota");
      if (!Number.isFinite(instagramDeadline)) return skip("invalid_deadline");
      if (Date.now() + plan.scrollSettleMs >= instagramDeadline) return skip("budget");
      try {
        const select = sourceAdapters.get(source).internalFeedScroll;
        if (!select) return skip("unsupported");
        if (!initialFeed) {
          initialFeed = { doc: document.scrollingElement, main: document.querySelector("main") };
        } else if (initialFeed.doc !== document.scrollingElement || initialFeed.main !== document.querySelector("main")) {
          return skip("feed_replaced");
        }
        return select({
          tab: payload.tabAcquisition, visible: isVisibleInViewport,
          deadline: instagramDeadline, settleMs: plan.scrollSettleMs, probe,
        });
      } catch {
        return skip("probe_error");
      }
    }
    let internalFeed = scrollSelection && selectInternalFeed(scrollSelection.before);
    if (internalFeed) {
      scrollContext = internalFeed.root;
      operationDeadlineAtMs = instagramDeadline;
    }
    let restorePosition = readScrollPosition(scrollContext);
    const canContinue = continuation?.enabled(payload.adapterDelivery);
    const recovery = continuation && payload.adapterDelivery.seq > 1
      ? continuation.begin(payload, plan, {
        deadline: operationDeadlineAtMs, now: Date.now, sleep: delay,
        position: () => readScrollPosition(scrollContext).y,
        height: () => viewportHeight(scrollContext),
        scroll: y => scrollToContext(scrollContext, { x: restorePosition.x, y }),
        sameFeed: (url, root) => window.location.href === url && root === scrollContext &&
          (root === window || root.isConnected) && sourceMatchesPage(source),
        ready: () => document.readyState !== "loading" && getScrollContext(source) === scrollContext,
        peek: () => {
          const adapter = sourceAdapters.get(source);
          return discoverSourceCandidates(source).candidates
            .filter(element => candidateVisible(adapter, element, scrollContext))
            .slice(0, plan.maxBlocksPerSnapshot)
            .map(element => {
              try { return extractBlock(element, source, plan.maxBlockCharacters, scrollContext); }
              catch { return null; }
            }).filter(Boolean);
        },
      }) : null;
    if (plan.continuation && !recovery) {
      if (guardInstagramFeed && strategy.blocksFeedScroll?.()) {
        throw new Error("The Instagram follow-up frontier is blocked by a dialog.");
      }
      if (delivery && Date.now() + plan.continuation.settleMs >= delivery.deadline) {
        throw new Error("Adapter time allowance cannot fit the continuation settle.");
      }
      scrollToContext(scrollContext, {
        x: restorePosition.x,
        y: plan.continuation.startScrollY,
      });
      await delay(plan.continuation.settleMs);
    }
    let captureStartPosition = readScrollPosition(scrollContext);
    const snapshots = [];
    const linkedinRecoveryBlockers = [];
    const linkedinPermalinkRecoveryFailures = [];
    const linkedinAnchorMismatchPolls = [];
    const linkedinAnchorGeometrySamples = [];
    const diagnosticMenuTracker = source === "linkedin" ? globalThis.AkuLinkedInRecoveryDiagnostics?.createMenuTracker?.() : null;
    let xRecaptureSelection = null;
    let linkedInRecaptureSelection = null;
    const uniqueCandidates = new Set();
    const scrollDeltas = [];
    let performedScrolls = 0;
    let linkedInScrollDecision;
    let xContinuationStep;
    // Window continuations cannot replay element-relative coordinates.
    let continuationReady = internalFeed ? false : undefined;
    let unseenAhead;
    let instagramLateMount;
    let instagramScroll = internalFeed?.trace;
    let windowScrollRequested = false;
    let scrollStopReason = plan.scrolls === 0 ? "not_requested" : "budget_exhausted";
    let restoreAttempted = false;
    let restored = false;
    let continuationAnchorMatched = false;
    try {
      if (recovery) {
        await recovery.seek();
        delivery.seed(recovery.history);
        captureStartPosition = readScrollPosition(scrollContext);
      }
      const scrollLimit = plan.scrolls - (recovery?.trace.adjustments ?? 0);
      for (let index = 0; index <= scrollLimit; index += 1) {
        if (payload.signal?.aborted) {
          scrollStopReason = "cancelled";
          break;
        }
        if (delivery && !recovery && Date.now() >= delivery.deadline && index === 0) {
          throw new Error("Adapter time allowance expired before the first snapshot.");
        }
        if (index > 0 && Date.now() >= operationDeadlineAtMs) {
          scrollStopReason = "deadline";
          break;
        }
        recovery?.guard();
        assertNoXAccessChallenge(source);
        const sample = timing?.beginSnapshot();
        reportProgress("snapshot_started", { source, snapshotIndex: index });
        const {
          xRecaptureSelection: selection,
          linkedInRecaptureSelection: linkedInSelection,
          linkedinRecoveryBlockers: recoveryBlockers = [],
          linkedinPermalinkRecoveryFailures: recoveryFailures = [],
          linkedinAnchorMismatchPolls: anchorMismatchPolls = [],
          linkedinAnchorGeometrySamples: anchorGeometrySamples = [],
          ...snapshot
        } = await captureVisibleSnapshot(
          source,
          snapshotPlan,
          scrollContext,
          operationDeadlineAtMs,
          captureVisibilityMode,
          structuredMediaRuntime,
          reportProgress,
          index,
          diagnosticMenuTracker,
          sample,
        );
        if (selection) xRecaptureSelection = selection;
        if (linkedInSelection) linkedInRecaptureSelection = linkedInSelection;
        snapshot.index = index;
        if (index === 0 && recovery) {
          recovery.verify(snapshot.blocks);
          continuationAnchorMatched = true;
        } else if (index === 0 && plan.continuation) {
          continuationAnchorMatched = snapshotMatchesContinuation(
            snapshot,
            plan.continuation.anchorKeys,
          );
          if (!continuationAnchorMatched) {
            throw new Error(
              `The ${source} follow-up frontier no longer matched the prior observation.`,
            );
          }
        }
        if (delivery) {
          const before = delivery.discovered;
          snapshot.blocks = delivery.take(snapshot.blocks);
          snapshot.newCandidateCount = delivery.discovered - before;
        } else {
          snapshot.newCandidateCount = capturePolicy.countNewCandidates(snapshot.blocks, uniqueCandidates);
        }
        sample?.finish(snapshot.newCandidateCount);
        snapshots.push(snapshot);
        linkedinRecoveryBlockers.push(...recoveryBlockers.slice(0, 8 - linkedinRecoveryBlockers.length));
        linkedinPermalinkRecoveryFailures.push(...recoveryFailures.slice(0, 8 - linkedinPermalinkRecoveryFailures.length));
        linkedinAnchorMismatchPolls.push(...anchorMismatchPolls.slice(0, 8 - linkedinAnchorMismatchPolls.length));
        linkedinAnchorGeometrySamples.push(...anchorGeometrySamples.slice(0, 8 - linkedinAnchorGeometrySamples.length));
        reportProgress("snapshot_completed", {
          source,
          snapshotIndex: index,
          blockCount: snapshot.blocks.length,
        });

        if (index === 0 && scrollSelection) {
          const { before, after } = scrollSelection;
          const notification = firstInstagram && before.reason === "dialog" &&
            before.dialogDiagnostic?.category === "notifications";
          if (notification) readNotificationTiming();
          if (firstInstagram) {
            const visibility = strategy.finishNotificationObservation?.(
              payload.instagramCommandStartMs, sourceFreshness.probeCount, notification,
              payload.tabAcquisition?.renderPilot === true && notification
                ? { attempt: payload.diagnosticAttempt, initialFeed, deadline: instagramDeadline } : null);
            if (visibility) scrollSelection.notificationVisibility = visibility;
          }
          const canDeferPrompt = notification && before.dialogOwnsFocus &&
            payload.mode === "catch_up" && payload.acquisitionRound === 1 &&
            payload.captureLeaseId && plan.sameTabMutationAllowed && !payload.foregroundAuthorized &&
            snapshot.blocks.some(block => block.platformId || block.permalink);
          if (delivery.full()) after.reason = "quota";
          else if (Date.now() + plan.scrollSettleMs >= delivery.deadline) after.reason = "budget";
          else if (before.retryable || canDeferPrompt) {
            // Keep snapshot zero even if the prompt cannot be deferred. Never
            // use a successful dismissal as permission to scroll the window.
            if (canDeferPrompt) {
              const trace = {};
              scrollSelection.notificationPrompt = await strategy.deferNotificationPrompt({
                tab: payload.tabAcquisition, initialFeed, deadline: instagramDeadline, trace,
                settleMs: plan.scrollSettleMs, sleep: delay, signal: payload.signal,
              });
              scrollSelection.notificationDiagnostic = trace;
              if (scrollSelection.notificationPrompt !== "deferred") {
                after.reason = scrollSelection.notificationPrompt === "budget" ? "budget" : "dialog";
                scrollStopReason = after.reason === "budget" ? "deadline" : "context_changed";
                break;
              }
            }
            // Reprobe once and require a captured anchor before any scroll.
            internalFeed = selectInternalFeed(after);
            if ((!internalFeed && canDeferPrompt) ||
                ["feed_replaced", "not_home", "visible_or_focused", "dialog", "budget"].includes(after.reason)) {
              scrollStopReason = after.reason === "budget" ? "deadline" : "context_changed";
              break;
            }
            if (internalFeed) {
              scrollContext = internalFeed.root;
              operationDeadlineAtMs = instagramDeadline;
              restorePosition = readScrollPosition(scrollContext);
              captureStartPosition = restorePosition;
              instagramScroll = internalFeed.trace;
              continuationReady = false;
              scrollSelection.switchedAfterSnapshot = true;
            }
          } else if (!internalFeed) after.reason = "not_retryable";
          if (notification && !scrollSelection.notificationDiagnostic) {
            scrollSelection.notificationDiagnostic = {
              version: 1, phase: "eligibility", clickAttempted: false,
              reason: after.reason === "quota" || after.reason === "budget" ? after.reason
                : !before.dialogOwnsFocus ? "focus_outside" : "not_eligible",
            };
          }
        }
        if (delivery?.full() || (delivery && Date.now() + plan.scrollSettleMs >= delivery.deadline)) {
          scrollStopReason = "adapter_exhausted";
          break;
        }
        const stop = captureStepStop(strategy, {
          index, scrollLimit, performedScrolls, discovered: snapshot.newCandidateCount,
          retained: snapshot.blocks.length, targeted: Boolean(payload.targetUrl),
        }, operationDeadlineAtMs, payload.signal);
        if (stop) {
          scrollStopReason = stop;
          break;
        }
        if (index >= scrollLimit) {
          if (capturePolicy.xUnseenAhead === true && delivery && plan.restoreScroll && !payload.targetUrl &&
              strategy.shouldProbeAhead?.({ performedScrolls, discovered: delivery.discovered, blocks: snapshot.blocks }) &&
              Date.now() < operationDeadlineAtMs && sourceMatchesPage(source)) {
            try {
              unseenAhead = sourceAdapters.get(source).unseenAhead({
                root: scrollContext, candidates: discoverSourceCandidates(source).candidates, seen: delivery.seen,
                reach: Math.max(320, viewportHeight(scrollContext) * plan.scrollFraction),
              });
            } catch {
              // A stale DOM during the optional probe must not discard captured posts.
              unseenAhead = undefined;
            }
          }
          if (delivery && strategy.inspectFrontier && !internalFeed) {
            const route = window.location.href;
            continuationReady = await strategy.inspectFrontier({
              root: scrollContext, discover: () => discoverSourceCandidates(source).candidates, seen: delivery.seen,
              advanced: performedScrolls > 0 && snapshot.newCandidateCount > 0,
              allowWait: capturePolicy.discoveryTrialSource === source && plan.restoreScroll &&
                !plan.continuation && !payload.targetUrl,
              now: Date.now, deadline: operationDeadlineAtMs,
              sleep: async requestedMs => {
                const before = Date.now();
                if (before + requestedMs >= operationDeadlineAtMs || payload.signal?.aborted) return;
                await delay(requestedMs);
                instagramLateMount = { requestedMs, elapsedMs: Math.max(0, Date.now() - before) };
              },
              valid: () => !payload.signal?.aborted && window.location.href === route && sourceMatchesPage(source) &&
                getScrollContext(source) === scrollContext && !delivery.full(),
            });
          }
          break;
        }
        if (performance.now() - startedAt >= plan.captureTimeoutMs) {
          scrollStopReason = "deadline";
          break;
        }

        assertNoXAccessChallenge(source);
        const beforeScrollY = readScrollPosition(scrollContext).y;
        const adapter = sourceAdapters.get(source);
        const captureTuning = adapter.captureTuning ?? {};
        const scrollStepMultiplier = captureTuning.scrollStepMultiplier ?? 1;
        const height = viewportHeight(scrollContext);
        let step = Math.max(320, height * plan.scrollFraction * scrollStepMultiplier);
        if (delivery && index === 0 && scrollContext === window && adapter.firstWindowStep) {
          const adjustment = adapter.firstWindowStep({
            payload, plan, freshness: sourceFreshness, snapshot, anchorMatched: continuationAnchorMatched,
            allowContinuation: capturePolicy.xUnseenAhead === true, step, position: beforeScrollY, height,
            discover: () => discoverSourceCandidates(source).candidates, seen: delivery.seen,
          });
          if (adjustment && Date.now() + plan.scrollSettleMs >= operationDeadlineAtMs) {
            scrollStopReason = "deadline";
            break;
          }
          if (adjustment?.step >= step && adjustment.step <= height) {
            step = adjustment.step;
            xContinuationStep = adjustment.decision;
          }
        }
        if (canContinue && index > 0 && index === scrollLimit - 1 &&
            continuation.finalScroll && captureTuning.scrollStrategy !== "next_candidate") {
          const decision = continuation.finalScroll({
            allowRepeat: capturePolicy.linkedInRepeatedFrontier === true, recovery, discovered: delivery.discovered,
            snapshot, root: scrollContext, step, history: snapshotPlan.recoveryHistory,
            discover: () => discoverSourceCandidates(source).candidates,
          });
          linkedInScrollDecision = decision.decision;
          if (decision.stop) {
            scrollStopReason = decision.stop;
            break;
          }
        }
        reportProgress("scrolling", { source, afterSnapshotIndex: index });
        if (internalFeed) {
          let phase = "advance";
          try {
            const validation = index === 0 && !scrollSelection.switchedAfterSnapshot
              ? scrollSelection.after : undefined;
            if (validation) markProbe(validation);
            if (!internalFeed.advance(snapshot.blocks, step, validation)) {
              scrollStopReason = instagramScroll.outcome;
              break;
            }
            phase = "settle";
            reportProgress("scroll_settling", { source, afterSnapshotIndex: index,
              milliseconds: plan.scrollSettleMs, strategy: "internal_feed" });
            await delay(plan.scrollSettleMs);
            phase = "verify";
            if (!internalFeed.verify()) {
              scrollStopReason = instagramScroll.outcome;
              break;
            }
            performedScrolls++;
            scrollDeltas.push(instagramScroll.delta);
          } catch {
            instagramScroll.errorPhase = phase;
            instagramScroll.outcome = "unavailable";
            scrollStopReason = "no_movement";
            break;
          }
          continue;
        }
        // A rejected Instagram dialog must never fall through to an ordinary
        // window scroll. Recheck after the snapshot and before each write.
        if (guardInstagramFeed && (scrollSelection?.before.reason === "dialog" ||
            adapter.blocksFeedScroll?.(scrollSelection?.after))) {
          if (scrollSelection && scrollSelection.before.reason !== "dialog") scrollSelection.after.reason = "dialog";
          scrollStopReason = "context_changed";
          break;
        }
        let checkScroll;
        if (index === 0 && firstInstagram) {
          try {
            checkScroll = adapter.beginScrollCheck?.({
              tab: payload.tabAcquisition, step, sleep: delay, settleMs: plan.scrollSettleMs,
              enabled: capturePolicy.instagramScrollRecovery === true,
              deadline: instagramDeadline,
              valid: () => !delivery.full() && sourceMatchesPage(source) && getScrollContext(source) === scrollContext,
            });
          } catch {
            instagramScroll = { outcome: "unavailable" };
          }
        }
        windowScrollRequested = true;
        const advancedToNextCandidate = captureTuning.scrollStrategy === "next_candidate"
          && scrollNextEligibleCandidateIntoView(adapter, scrollContext);
        if (!advancedToNextCandidate) {
          scrollByContext(scrollContext, step);
        }
        const immediateDelta = checkScroll ? Math.round(window.scrollY - beforeScrollY) : null;
        reportProgress("scroll_settling", {
          source,
          afterSnapshotIndex: index,
          milliseconds: plan.scrollSettleMs,
          strategy: advancedToNextCandidate ? "next_candidate" : "viewport",
        });
        const settling = timing?.elapsed();
        await delay(plan.scrollSettleMs);
        timing?.endSettle(settling);
        if (guardInstagramFeed && adapter.blocksFeedScroll?.(scrollSelection?.after)) {
          if (scrollSelection) scrollSelection.after.reason = "dialog";
          instagramScroll = { attempted: false, outcome: "context_changed" };
          scrollStopReason = "context_changed";
          break;
        }
        if (checkScroll) {
          try {
            instagramScroll = await checkScroll(immediateDelta);
          } catch {
            instagramScroll = { outcome: "unavailable" };
          }
          if (instagramScroll.attempted && instagramScroll.outcome !== "recovered") {
            scrollStopReason = instagramScroll.outcome === "budget" ? "deadline"
              : instagramScroll.outcome === "context_changed" ? "context_changed" : "no_movement";
            break;
          }
        }
        const delta = Math.round(readScrollPosition(scrollContext).y - beforeScrollY);
        if (Math.abs(delta) < 2) {
          scrollStopReason = "no_movement";
          break;
        }
        performedScrolls += 1;
        scrollDeltas.push(delta);
      }
    } finally {
      if (plan.restoreScroll) {
        reportProgress("restoring_scroll", { source });
        restoreAttempted = internalFeed ? internalFeed.trace.attempted : !firstInstagram || windowScrollRequested;
        const restoreRetry = internalFeed?.restore ??
          (instagramScroll?.attempted ? sourceAdapters.get(source).restoreAfterScrollRetry : null);
        restored = restoreAttempted
          ? await restoreScrollContext(scrollContext, restorePosition, restoreRetry)
          : Math.abs(readScrollPosition(scrollContext).y - restorePosition.y) < 2;
        if (internalFeed && !scrollContext.isConnected) restored = false;
      }
    }

    const deferredMediaPayload = await deferredMediaPromise;
    let deferredMediaEnrichment = Object.freeze({
      requested: Boolean(deferredMediaRequest?.requestId),
      received: false,
      enrichedBlockCount: 0,
      structuredBlockCount: 0,
    });
    if (deferredMediaPayload && structuredMediaRuntime) {
      structuredMediaPayload = deferredMediaPayload;
      structuredMediaAcceptedCandidateCount += structuredMediaRuntime.ingestStructured?.(
        deferredMediaPayload,
      ) ?? 0;
      deferredMediaEnrichment = enrichSnapshots(source, snapshots, structuredMediaRuntime);
    }

    const xReplyDiagnostics = source === "x" ? globalThis.AkuXReplyDiagnostics : null;
    const replyReport = xReplyDiagnostics?.createReport();
    let detailDiagnostics = null;
    if (source === "x") {
      const detailId = payload.mode === "capture_single_post" ? strategy.recapture?.id(payload.targetUrl) : null;
      let detailReply = null;
      if (detailId && strategy.recapture.id(window.location.href) === detailId) {
        const early = globalThis.AkuXDetailDocumentReply?.lookup(detailId);
        const current = capturePrimitives.xDetailReplyTarget(document, detailId);
        detailDiagnostics = { documentStart: globalThis.AkuXDetailDocumentReply?.diagnostics() ?? null,
          remainingInlineMatch: Boolean(current) };
        detailReply = early && current && early.parentId !== current.parentId
          ? { ambiguous: true } : early ?? current;
      }
      const parents = new Map();
      for (const { index: snapshotIndex, blocks } of snapshots) {
        for (const [id, blockIndex] of capturePrimitives.xReplySnapshotOwners(blocks)) {
          if (!parents.has(id)) {
            try {
              parents.set(id, xReplyDiagnostics?.lookup(structuredMediaRuntime, `x:status:${id}`)
                ?? { parentId: structuredMediaRuntime.lookupReplyTo(`x:status:${id}`) });
            }
            catch { parents.set(id, null); }
          }
          const entry = parents.get(id);
          const block = blocks[blockIndex];
          let merged = capturePrimitives.mergeXResponseReply(block, entry?.parentId);
          if (id === detailId && detailReply) {
            if (detailReply.ambiguous || entry?.status === "ambiguous" ||
                (entry?.parentId && entry.parentId !== detailReply.parentId)) {
              merged = capturePrimitives.markXReplyContextAmbiguous(merged);
            } else {
              merged = capturePrimitives.mergeXResponseReply(merged, detailReply.parentId);
            }
          }
          blocks[blockIndex] = merged;
          replyReport?.record({ snapshotIndex, id, dom: xReplyDOM.get(block), lookupStatus: entry?.status, post: merged });
        }
      }
    }
    const xReplyReport = replyReport?.snapshot();

    const candidateCount = delivery?.observed ?? uniqueCandidates.size;
    const observedBlockCount = snapshots.reduce((sum, snapshot) => sum + snapshot.blocks.length, 0);
    const fieldCoverage = summarizeFieldCoverage(snapshots);
    const captureQuality = qualityPolicy.summarize(
      snapshots.flatMap((snapshot) => snapshot.qualityReports ?? []),
      { retryBudget: plan.qualityRetryBudget },
    );
    const mediaAcquisition = mediaAcquisitionEngine.summarize(
      snapshots.flatMap((snapshot) => snapshot.blocks ?? []).map((block) => block.mediaRecovery),
    );
    const lastSnapshot = snapshots.at(-1);
    const frontierAnchorKeys = (lastSnapshot?.blocks ?? [])
      .filter(block => !delivery || continuation || block.platformId || block.permalink)
      .map(blockIdentity).filter(Boolean).slice(0, 20);
    if (canContinue && !delivery.full() && performedScrolls > 0 && scrollStopReason === "budget_exhausted" &&
        lastSnapshot?.newCandidateCount > 0 && frontierAnchorKeys.length) {
      continuation.remember(payload, snapshots, window.location.href, scrollContext,
        blockIdentity, recovery?.history);
    }
    const finalScrollY = Math.round(readScrollPosition(scrollContext).y);
    // Also cover a dialog detected only by the final scroll guard, including
    // the normal, unfocused case where initial selection rejected the surface.
    readNotificationTiming();
    reportProgress("capture_completed", { source, observedBlockCount });
    return {
      source,
      pageUrl: window.location.href,
      pageTitle: document.title,
      capturedAt: new Date().toISOString(),
      snapshots,
      coverage: {
        status: candidateCount > 0 ? "partial" : "unavailable",
        checkedThrough: new Date().toISOString(),
        candidateCount,
        ...(delivery ? { discoveredKeys: delivery.discovered } : {}),
        observedBlockCount,
        browserAdapter: "aku-bridge",
        captureMethod: "native_dom",
        ...(xReplyReport ? { xReplyDiagnostics: xReplyReport } : {}),
        ...(detailDiagnostics ? { xDetailReply: detailDiagnostics } : {}),
        ...(xRecaptureSelection ? { xRecaptureSelection } : {}),
        ...(linkedInRecaptureSelection ? { linkedInRecaptureSelection } : {}),
        ...(["x", "instagram", "linkedin"].includes(source) && payload.sourceReadiness?.sharedDOMShadow
          ? { sharedDOMShadow: payload.sourceReadiness.sharedDOMShadow } : {}),
        adapterVersion: sourceAdapters.get(source).version,
        adapterCapabilities: sourceAdapters.capabilities(),
        adapterHealth: {
          state: candidateCount === 0
            ? snapshots.some((snapshot) => snapshot.structuralCandidateCount > 0)
              ? "feed_empty"
              : "selector_mismatch"
            : captureQuality.verdict === "complete"
              ? "healthy"
              : "degraded",
          strategies: [...new Set(snapshots.map((snapshot) => snapshot.selectorStrategy))],
          selectorCounts: snapshots.at(-1)?.selectorCounts ?? {},
          fieldCoverage,
          domSignature: snapshots.map((snapshot) =>
            `${snapshot.selectorStrategy}:${snapshot.selectorCandidateCount}:${snapshot.visibleContainerCount}`
          ).join("|"),
        },
        captureQuality,
        mediaAcquisition,
        structuredMediaEvidence: structuredMediaPolicy ? {
          source,
          resolver: structuredMediaPayload?.diagnostics ?? null,
          cache: structuredMediaRuntime?.diagnostics?.() ?? null,
          avatarCache: structuredMediaRuntime?.avatarDiagnostics?.() ?? null,
          responseObserver: structuredMediaRuntime?.responseDiagnostics?.() ?? null,
          acceptedCandidateCount: structuredMediaAcceptedCandidateCount,
          deferred: deferredMediaEnrichment,
        } : null,
        sourceFreshness,
        frontier: {
          scrollY: internalFeed ? preActionPosition.y : lastSnapshot?.scrollY ?? captureStartPosition.y,
          anchorKeys: internalFeed ? [] : frontierAnchorKeys,
          ...(continuationReady === undefined ? {} : { continuationReady }),
          ...(instagramLateMount ? { instagramLateMount: { ...instagramLateMount, found: continuationReady } } : {}),
          newCandidateCount: lastSnapshot?.newCandidateCount ?? 0,
          hasMoreCandidateSignal:
            continuationReady !== false && scrollStopReason === "budget_exhausted" &&
              ((lastSnapshot?.newCandidateCount ?? 0) > 0 || unseenAhead === true),
          // Omission means unavailable. A negative probe never vetoes fresh keys.
          ...(typeof unseenAhead === "boolean" ? { unseenAhead } : {}),
        },
        sourceEvents: sourceEvents({
          pendingNewContentSignal,
          pendingNewContentAction,
          candidateCount,
        }),
        fallbackUsed: mediaAcquisition.outcomes.recovered > 0,
        scrollContainer: internalFeed ? "instagram_feed" : describeScrollContext(scrollContext),
        pendingNewContent: Boolean(pendingNewContentSignal),
        pendingNewContentLabel: pendingNewContentSignal?.label ?? "",
        pendingNewContentAction,
        pendingContentActivationEvidence,
        pendingContentPolicy: plan.pendingContentPolicy,
        feedMutation,
        sameTabMutation: feedMutation,
        restorationScope: feedMutation ? "post_reveal_start" : "pre_run_position",
        preActionScrollY: Math.round(preActionPosition.y),
        acquisitionRound: plan.acquisitionRound,
        continuationRequested: Boolean(plan.continuation),
        continuationAnchorMatched,
        ...(recovery ? { linkedInContinuation: recovery.trace } : {}),
        captureStartScrollY: Math.round(captureStartPosition.y),
        requestedScrolls: plan.scrolls,
        performedScrolls,
        snapshotCount: snapshots.length,
        ...(linkedinRecoveryBlockers.length ? { linkedinRecoveryBlockers } : {}),
        ...(linkedinPermalinkRecoveryFailures.length ? { linkedinPermalinkRecoveryFailures } : {}),
        ...(linkedinAnchorMismatchPolls.length ? { linkedinAnchorMismatchPolls } : {}),
        ...(linkedinAnchorGeometrySamples.length ? { linkedinAnchorGeometrySamples } : {}),
        scrollDeltas,
        ...(scrollSelection && { instagramScrollSelection: scrollSelection }),
        ...(instagramScroll && { instagramScroll }),
        scrollStopReason,
        ...(linkedInScrollDecision ? { linkedInScrollDecision } : {}),
        ...(xContinuationStep && { xContinuationStep }),
        originalScrollY: Math.round(restorePosition.y),
        finalScrollY,
        restoreAttempted,
        restored,
        ...(timing ? timing.finish() : { elapsedMs: Math.round(performance.now() - startedAt) }),
        notes: [
          `${snapshots.length} visible viewport snapshot(s).`,
          "No claim of full-feed coverage.",
          plan.scrolls === 0
            ? "No scrolling was requested."
            : `${performedScrolls} of ${plan.scrolls} native scroll(s) performed; stop reason: ${scrollStopReason}.`,
          plan.restoreScroll
            ? restored
              ? feedMutation
                ? `Scroll position restored to the post-reveal baseline at ${Math.round(restorePosition.y)}; the pre-run feed view at ${Math.round(preActionPosition.y)} was intentionally replaced.`
                : `Scroll position restored to ${Math.round(restorePosition.y)}.`
              : `Scroll restoration was attempted but ended at ${finalScrollY}.`
            : "Scroll restoration was not requested.",
          pendingNewContentSignal
            ? pendingNewContentAction === "activated"
              ? `Pending new content signal activated in the same source tab: ${pendingNewContentSignal.label}.`
              : `Pending new content signal detected: ${pendingNewContentSignal.label}. It was not activated.`
            : "No pending new content signal was detected.",
          plan.continuation
            ? `Provider-directed follow-up started at ${Math.round(captureStartPosition.y)} and matched a prior-observation frontier anchor.`
            : "Initial acquisition round; no continuation frontier was requested.",
          ...snapshots.map(
            (snapshot) =>
              `${snapshot.adapterVersion}: ${snapshot.selectorCandidateCount} eligible candidate(s), ` +
              `${snapshot.structuralCandidateCount} structural, ${snapshot.visibleContainerCount} visible, ${snapshot.newCandidateCount} new.`,
          ),
          payload.sourceReadiness
            ? `Source readiness: ${payload.sourceReadiness.state}; ${payload.sourceReadiness.selectorCandidateCount} selector candidate(s) after ${payload.sourceReadiness.waitMs ?? 0}ms.`
            : null,
          payload.sourceReadiness?.visualHydrationRequired
            ? `Source visual hydration: ${payload.sourceReadiness.visualHydrationReady ? "ready" : "incomplete"}; ${payload.sourceReadiness.hydratedPrimaryAvatarCount ?? 0}/${payload.sourceReadiness.primaryAvatarContainerCount ?? 0} primary avatar(s), ${payload.sourceReadiness.hydratedMediaContainerCount ?? 0}/${payload.sourceReadiness.mediaContainerCount ?? 0} media container(s).`
            : null,
          `Capture quality: ${captureQuality.verdict}; ${captureQuality.candidateReportCount} candidate report(s), ${captureQuality.retryAttempts} bounded retry attempt(s).`,
          `Media acquisition: ${mediaAcquisition.outcomes.recovered} recovered, ` +
            `${mediaAcquisition.outcomes.unavailable} unavailable, ${mediaAcquisition.attempts} bounded attempt(s), ` +
            `${mediaAcquisition.foregroundRequiredCount} foreground-required.`,
          structuredMediaPolicy
            ? `${structuredMediaPolicy.label}: ${structuredMediaAcceptedCandidateCount} structured candidate(s) accepted into the bounded source-media cache.`
            : null,
          payload.tabAcquisition?.opened
            ? "AkuBridge opened one inactive canonical source tab for this initial acquisition."
            : null,
          payload.tabAcquisition?.activatedForReadiness
            ? "The source tab was temporarily activated for bounded feed readiness and the previous tab was restored."
            : null,
          payload.tabAcquisition?.backgroundAtDispatch
            ? "The source tab was in the background when the command was dispatched."
            : null,
          payload.tabAcquisition?.captureSurface?.available
            ? `Capture surface: window=${payload.tabAcquisition.captureSurface.windowState}/${payload.tabAcquisition.captureSurface.windowFocused ? "focused" : "unfocused"}; tab=${payload.tabAcquisition.captureSurface.tabActive ? "active" : "inactive"}/${payload.tabAcquisition.captureSurface.tabStatus}.`
            : `Capture surface telemetry unavailable: ${payload.tabAcquisition?.captureSurface?.reason ?? "not_reported"}.`,
          `Source freshness: ${sourceFreshness.outcome}; verification=${sourceFreshness.verification}; ` +
            `wake=${sourceFreshness.wakeAttempted}; probes=${sourceFreshness.probeCount}.`,
          payload.tabAcquisition?.recoveryCount > 0
            ? "AkuBridge discarded one stale initial tab reference and rebound to a newly discovered eligible source tab."
            : null,
        ],
        sourceReadinessState: payload.sourceReadiness?.state ?? null,
        sourceReadinessWaitMs: payload.sourceReadiness?.waitMs ?? 0,
        ...(payload.sourceReadiness?.managedFeedReload
          ? { managedFeedReload: payload.sourceReadiness.managedFeedReload } : {}),
        ...(source === "linkedin" && payload.sourceReadiness?.linkedInReadiness
          ? { linkedInReadiness: payload.sourceReadiness.linkedInReadiness } : {}),
        ...(source === "linkedin" && payload.sourceReadiness?.linkedInPaint
          ? { linkedInPaint: payload.sourceReadiness.linkedInPaint } : {}),
        ...(payload.sourceReadiness?.candidateScroll && {
          readinessCandidateScroll: payload.sourceReadiness.candidateScroll,
        }),
        sourceSelectorCandidateCount:
          payload.sourceReadiness?.selectorCandidateCount ?? 0,
        sourceVisibleSelectorCandidateCount:
          payload.sourceReadiness?.visibleSelectorCandidateCount ?? 0,
        sourceStructuralCandidateCount:
          payload.sourceReadiness?.structuralCandidateCount ?? 0,
        sourceVisibleStructuralCandidateCount:
          payload.sourceReadiness?.visibleStructuralCandidateCount ?? 0,
        sourceLoadingIndicator: payload.sourceReadiness?.loadingIndicator === true,
        sourceFeedRootPresent: payload.sourceReadiness?.feedRootPresent === true,
        sourceVisualHydrationRequired:
          payload.sourceReadiness?.visualHydrationRequired === true,
        sourceVisualHydrationReady:
          payload.sourceReadiness?.visualHydrationReady === true,
        sourcePrimaryAvatarContainerCount:
          payload.sourceReadiness?.primaryAvatarContainerCount ?? 0,
        sourceHydratedPrimaryAvatarCount:
          payload.sourceReadiness?.hydratedPrimaryAvatarCount ?? 0,
        sourceMediaContainerCount:
          payload.sourceReadiness?.mediaContainerCount ?? 0,
        sourceHydratedMediaContainerCount:
          payload.sourceReadiness?.hydratedMediaContainerCount ?? 0,
        sourceTabOpened: payload.tabAcquisition?.opened === true,
        sourceTabActivatedForReadiness:
          payload.tabAcquisition?.activatedForReadiness === true,
        sourceTabBackgroundAtDispatch:
          payload.tabAcquisition?.backgroundAtDispatch === true,
        sourceTabRecoveryCount: payload.tabAcquisition?.recoveryCount ?? 0,
        sourceTabOwnership: payload.tabAcquisition?.ownership ?? "shared",
        sourceTabOpenedDisposition:
          payload.tabAcquisition?.openedTabDisposition ?? "preserve",
        captureVisibilityPolicy:
          payload.tabAcquisition?.captureVisibilityPolicy ?? "quiet",
        captureVisibilityMode:
          payload.tabAcquisition?.captureVisibilityMode ?? "same_window",
        captureSurfaceAvailable:
          payload.tabAcquisition?.captureSurface?.available === true,
        captureSurfaceReason:
          payload.tabAcquisition?.captureSurface?.reason ?? null,
        captureWindowState:
          payload.tabAcquisition?.captureSurface?.windowState ?? "unknown",
        captureWindowType:
          payload.tabAcquisition?.captureSurface?.windowType ?? "unknown",
        captureWindowFocused:
          payload.tabAcquisition?.captureSurface?.windowFocused === true,
        captureWindowWidth:
          payload.tabAcquisition?.captureSurface?.windowWidth ?? 0,
        captureWindowHeight:
          payload.tabAcquisition?.captureSurface?.windowHeight ?? 0,
        captureTabActive:
          payload.tabAcquisition?.captureSurface?.tabActive === true,
        captureTabDiscarded:
          payload.tabAcquisition?.captureSurface?.tabDiscarded === true,
        captureTabStatus:
          payload.tabAcquisition?.captureSurface?.tabStatus ?? "unknown",
        workingTabPreserved: false,
        workingFocusRestored: false,
        sourceTabClosedAfterCapture: false,
        sourceReadinessRetryCount: payload.sourceReadinessRetryCount ?? 0,
      },
    };
  }

  // Round boundaries on one monotonic clock so nested spans cannot double count.
  // Strategies can shorten a command. Only the controller may schedule interactions.
  function captureStepStop(adapter, facts, deadline, signal) {
    if (signal?.aborted) return "cancelled";
    if (Date.now() >= deadline) return "deadline";
    if (!adapter.nextCaptureStep) return null;
    const action = adapter.nextCaptureStep(Object.freeze(facts));
    if (signal?.aborted) return "cancelled";
    if (Date.now() >= deadline) return "deadline";
    if (action === "continue") return null;
    if (action === "stop") return "source_stop";
    if (action === "partial") return "source_partial";
    return "action_denied";
  }

  function linkedInCaptureTiming(startedAt) {
    const elapsed = () => Math.round(performance.now() - startedAt);
    const snapshots = [];
    let settleMs = 0;
    return {
      elapsed,
      endSettle(start) { settleMs += elapsed() - start; },
      beginSnapshot() {
        const start = elapsed();
        let permalinkStart, permalinkMs = 0, permalinkCandidates = 0, reused = 0;
        return {
          beginPermalinks() { permalinkStart = elapsed(); },
          endPermalinks(count, reusedCount = 0) {
            reused = reusedCount;
            permalinkMs = elapsed() - permalinkStart;
            permalinkCandidates = count;
          },
          finish(newCandidates) {
            snapshots.push({ snapshotMs: elapsed() - start, permalinkMs, permalinkCandidates, newCandidates,
              ...(reused ? { reusedPermalinks: reused } : {}) });
          },
        };
      },
      finish() {
        const elapsedMs = elapsed();
        const otherContentMs = elapsedMs - settleMs - snapshots.reduce((sum, s) => sum + s.snapshotMs, 0);
        return { elapsedMs, linkedInTiming: { version: 1, snapshots, settleMs, otherContentMs } };
      },
    };
  }

  async function hydratePersistentAvatarEvidence(
    containers,
    operationDeadlineAtMs,
    structuredMediaRuntime,
    structuredMediaPolicy,
  ) {
    if (
      typeof chrome?.runtime?.sendMessage !== "function" ||
      !structuredMediaRuntime?.avatarKeysForContainer ||
      !structuredMediaRuntime?.ingestPersistentAvatarEvidence ||
      !structuredMediaPolicy?.persistentAvatarLookupMessage
    ) return 0;
    const keys = [...new Set((Array.isArray(containers) ? containers : [])
      .flatMap((container) => structuredMediaRuntime.avatarKeysForContainer(container)))]
      .slice(0, 48);
    if (keys.length === 0) return 0;
    const lookupBudgetMs = Math.min(250, Math.max(0, operationDeadlineAtMs - Date.now()));
    if (lookupBudgetMs === 0) return 0;
    try {
      const response = await Promise.race([
        chrome.runtime.sendMessage({
          type: structuredMediaPolicy.persistentAvatarLookupMessage,
          keys,
        }),
        new Promise((resolve) => setTimeout(() => resolve(null), lookupBudgetMs)),
      ]);
      if (!response?.ok) return 0;
      return structuredMediaRuntime.ingestPersistentAvatarEvidence(response.evidence);
    } catch {
      // Persistent avatar reuse is a best-effort fallback and never blocks capture.
      return 0;
    }
  }

  async function captureVisibleSnapshot(
    source,
    payload,
    scrollContext,
    operationDeadlineAtMs,
    captureVisibilityMode,
    structuredMediaRuntime,
    reportProgress = updateCaptureProgress,
    snapshotIndex = null,
    diagnosticMenuTracker = null,
    timingSample = null,
  ) {
    assertNoXAccessChallenge(source);
    const capturedAt = new Date().toISOString();
    const adapter = sourceAdapters.get(source);
    const recaptureTarget = payload.recaptureTarget ?? null;
    const targetId = recaptureTarget === null ? null : adapter.recapture.id(recaptureTarget);
    const selectTarget = candidates => adapter.recapture.select(adapter, candidates, targetId,
      element => isVisibleInViewport(element, scrollContext));
    let discovery = discoverSourceCandidates(source, recaptureTarget);
    let targetSelection = recaptureTarget === null ? null
      : selectTarget(discovery.candidates);
    const settleMs = payload.qualityRetrySettleMs;
    if (targetSelection?.diagnostics.outcome === "target_not_identified" &&
        payload.qualityRetryBudget > 0 && Date.now() + settleMs < operationDeadlineAtMs) {
      await delay(settleMs);
      assertNoXAccessChallenge(source);
      discovery = discoverSourceCandidates(source, recaptureTarget);
      targetSelection = selectTarget(discovery.candidates);
      targetSelection.diagnostics.rescanned = true;
    }
    const selectorCandidates = discovery.candidates;
    const structuralCandidates = discovery.readinessCandidates ?? selectorCandidates;
    const containers = selectorCandidates.filter(element => candidateVisible(adapter, element, scrollContext));
    const boundedContainers = targetSelection
      ? targetSelection.container ? [targetSelection.container] : []
      : containers.slice(0, Math.min(
        payload.maxBlocksPerSnapshot,
        adapter.maxBlocksPerSnapshot ?? payload.maxBlocksPerSnapshot,
      ));
    const retryBudget = payload.qualityRetryBudget - (targetSelection?.diagnostics.rescanned ? 1 : 0);
    reportProgress("snapshot_candidates_ready", {
      source,
      visibleContainerCount: containers.length,
      boundedContainerCount: boundedContainers.length,
    });

    if (structuredMediaRuntime) {
      await hydratePersistentAvatarEvidence(
        boundedContainers,
        operationDeadlineAtMs,
        structuredMediaRuntime,
        sourceAdapters.get(source).structuredMediaEvidence,
      );
    }

    timingSample?.beginPermalinks();
    reportProgress("permalink_recovery_started", { source });
    const recoveryCandidates = adapter.resolvePostIdentity
      ? boundedContainers.filter(container => adapter.resolvePostIdentity(container).status === "missing")
      : boundedContainers;
    const recoveredPermalinks = await (adapter.recoverPermalinks?.(
      recoveryCandidates,
      operationDeadlineAtMs,
      { findPermalinkDetails, waitForValue, isVisibleInViewport,
        ...(targetSelection?.recordRejection && { traceIdentity: true, detailTarget: recaptureTarget }),
        actions: payload.actions, recoveryHistory: payload.recoveryHistory, snapshotIndex, scrollRoot: scrollContext,
        diagnosticMenuTracker, diagnosticScrollRoot: scrollContext, diagnosticSnapshotIndex: snapshotIndex,
        diagnosticCandidateIndex: container => selectorCandidates.indexOf(container) },
    ) ?? new WeakMap());
    timingSample?.endPermalinks(recoveryCandidates.length,
      recoveryCandidates.filter(node => recoveredPermalinks.get(node)?.reused).length);
    reportProgress("permalink_recovery_completed", { source });

    const blocks = [];
    const qualityReports = [];
    const identityRejections = {};
    for (const [containerIndex, container] of boundedContainers.entries()) {
      if (Date.now() >= operationDeadlineAtMs) {
        if (targetSelection) targetSelection.diagnostics.outcome = "target_deadline";
        break;
      }
      reportProgress("extracting_block", { source, containerIndex });
      const rejectTarget = (block, phase) => {
        if (!targetSelection) return null;
        const rejection = adapter.recapture.reject(block, targetId);
        if (rejection && targetSelection.recordRejection) {
          targetSelection.diagnostics.outcome = rejection;
          targetSelection.recordRejection(phase, block, recoveredPermalinks.get(container));
        }
        return rejection;
      };
      const initialIdentity = adapter.resolvePostIdentity?.(container);
      const status = initialIdentity?.status;
      if (status === "conflicting" || status === "unverified") {
        const reason = status === "conflicting" ? "ambiguous_identity" : "identity_unverified";
        targetSelection?.recordRejection?.("before_extraction", null, recoveredPermalinks.get(container), reason);
        identityRejections[reason] = (identityRejections[reason] ?? 0) + 1;
        continue;
      }
      const ownership = adapter.ownership;
      const pin = ownership?.capture === "pin" || (ownership?.capture === "pin_if_known" && initialIdentity?.id);
      if (pin && status !== "identified") continue;
      const matchesCapture = pin ? adapter.mediaAcquisition.createOwnerGuard(container, initialIdentity.id) : null;
      const expansion = await expandSourceContent(container, source, operationDeadlineAtMs, null, payload.actions);
      let block;
      let captureQuality;
      let mediaRecovery;
      let candidateKey;
      const observeMedia = () => mediaAcquisitionEngine.observe({
        source,
        container,
        candidateId: block.platformId,
        excludeRoot: sourceAdapters.get(source).findQuotedRoot?.(container) ?? null,
        initialMedia: block.media,
      });
      try {
        block = extractBlock(
          container,
          source,
          payload.maxBlockCharacters,
          scrollContext,
          recoveredPermalinks.get(container),
          expansion,
          capturedAt,
        );
        const firstRejection = rejectTarget(block, "initial");
        const ownerDecision = initialIdentity?.id && ownership?.assess({
          role: "primary", postId: block?.platformId, expectedPostId: initialIdentity.id, provenance: "dom",
        });
        if (!block || firstRejection || (ownerDecision && ownerDecision.status !== "verified")) {
          if (targetSelection) targetSelection.diagnostics.outcome = firstRejection;
          continue;
        }
        candidateKey = provisionalCandidateKey(source, block, containerIndex, capturedAt);
        let mediaEvidence = observeMedia();
        let qualityAttempt = 0;
        const assess = remaining => evaluateBlockQuality(container, source, block, candidateKey,
          qualityAttempt, remaining, mediaEvidence, matchesCapture || structuredMediaRuntime ? deferredQualityFacts : null);
        captureQuality = assess(retryBudget - qualityAttempt);
        while (
          captureQuality.verdict === "retryable" &&
          qualityAttempt < retryBudget &&
          Date.now() < operationDeadlineAtMs
        ) {
          const attemptsAvailable = retryBudget - qualityAttempt;
          const recoveryOwnerId = block.platformId;
          qualityAttempt += 1;
          reportProgress("quality_retry", {
            source,
            containerIndex,
            attempt: qualityAttempt,
          });
          const mediaIssue = captureQuality.issues.some(
            (issue) => issue.field === "media" && issue.recoverable === true,
          );
          if (mediaIssue) {
            const quotedRoot = sourceAdapters.get(source).findQuotedRoot?.(container) ?? null;
            mediaRecovery = await mediaAcquisitionEngine.acquire({
              source,
              container,
              candidateId: block.platformId,
              recoveredPermalink: recoveredPermalinks.get(container),
              excludeRoot: quotedRoot,
              initialMedia: block.media,
              contentKind: block.contentKind,
              mediaRootDetected: true,
              mediaEvidence,
              attemptsAvailable,
              settleMs: payload.qualityRetrySettleMs,
              deadlineAtMs: operationDeadlineAtMs,
              captureVisibilityMode,
              extractPrimary: () => findMedia(container, source, {
                excludeRoot: mediaEvidence
                  ? sourceAdapters.get(source).findQuotedRoot?.(container) ?? null
                  : quotedRoot,
              }),
              delay,
            });
          } else {
            await delay(payload.qualityRetrySettleMs);
          }
          if (matchesCapture && !matchesCapture()) {
            block = null;
            break;
          }
          block = extractBlock(
            container,
            source,
            payload.maxBlockCharacters,
            scrollContext,
            recoveredPermalinks.get(container),
            expansion,
            capturedAt,
          );
          if (!block || rejectTarget(block, "retry")) break;
          const changedOwner = ownership && recoveryOwnerId && ownership.assess({
            role: "primary", postId: block.platformId, expectedPostId: recoveryOwnerId, provenance: "retry",
          }).status !== "verified";
          if (changedOwner || (mediaEvidence && block.platformId !== mediaEvidence.candidateId) ||
              (typeof adapter.mediaAcquisition.isComplete === "function" &&
                (!recoveryOwnerId || block.platformId !== recoveryOwnerId))) {
            mediaRecovery = null;
            candidateKey = provisionalCandidateKey(source, block, containerIndex, capturedAt);
          }
          if (mediaRecovery?.media?.length > 0) {
            block.media = matchesCapture || typeof adapter.mediaAcquisition.isComplete === "function"
              ? mediaPostProcessor.process(source, block.media, mediaRecovery.media).media
              : capturePolicy.normalizeMediaCandidates(
              source,
              [...block.media, ...mediaRecovery.media],
            );
            if (block.media.some((entry) => entry.kind === "video")) {
              block.contentKind = "video";
            }
          }
          mediaEvidence = observeMedia();
          captureQuality = assess(retryBudget - qualityAttempt);
        }
        const rejection = rejectTarget(block, "revalidation");
        if (!block || rejection) {
          if (targetSelection) targetSelection.diagnostics.outcome = rejection;
          continue;
        }
        if (captureQuality.verdict === "retryable") {
          captureQuality = assess(0);
        }
        if (!mediaRecovery) {
          mediaRecovery = await mediaAcquisitionEngine.acquire({
            source,
            container,
            candidateId: block.platformId,
            recoveredPermalink: recoveredPermalinks.get(container),
            excludeRoot: sourceAdapters.get(source).findQuotedRoot?.(container) ?? null,
            initialMedia: block.media,
            contentKind: block.contentKind,
            mediaRootDetected: captureQuality.issues.some((issue) => issue.field === "media"),
            mediaEvidence,
            skipMediaWait: captureQuality.evidenceModalities.length > 0,
            attemptsAvailable: 0,
            settleMs: payload.qualityRetrySettleMs,
            deadlineAtMs: operationDeadlineAtMs,
            captureVisibilityMode,
            extractPrimary: () => block.media,
            delay,
          });
          const ownedResult = block.platformId && adapter.mediaAcquisition.createOwnerGuard?.(
            container, block.platformId, recoveredPermalinks.get(container),
          )();
          if ((mediaEvidence || matchesCapture || ownedResult) && mediaRecovery.media.length > 0) {
            block.media = mediaRecovery.media;
            if (block.media.some((entry) => entry.kind === "video")) block.contentKind = "video";
            captureQuality = assess(0);
          }
        }
        block.mediaRecovery = mediaPostProcessor.withPlaybackStatus(source, block.media, mediaRecovery.audit);
        block.captureQuality = captureQuality;
      } finally {
        await restoreSourceContent(expansion);
        if (block?.presentation) block.presentation.contentExpansion = legacyExpansionState(expansion?.state);
      }
      if (matchesCapture && (!matchesCapture() || block.platformId !== initialIdentity.id)) {
        targetSelection?.recordRejection?.("after_restore", block, recoveredPermalinks.get(container), "owner_changed");
        continue;
      }
      if (rejectTarget(block, "after_restore")) continue;
      qualityReports.push(captureQuality);
      if (captureQuality.verdict === "invalid") {
        if (targetSelection) targetSelection.diagnostics.outcome = "target_quality_rejected";
        continue;
      }
      const dedupKey = admittedBlockKey(block, source);
      if (blocks.some((existing) => admittedBlockKey(existing, source) === dedupKey)) continue;
      block.feedPosition = selectorCandidates.indexOf(container) + 1;
      blocks.push(block);
      if (targetSelection) targetSelection.diagnostics.outcome = "target_captured";
      if (blocks.length >= payload.maxBlocksPerSnapshot) break;
    }

    if (!blocks.length && snapshotIndex === 0 && targetSelection?.container && payload.recoverTargetVideo &&
        Date.now() < operationDeadlineAtMs) {
      const recovered = await payload.recoverTargetVideo(
        targetSelection, operationDeadlineAtMs, recoveredPermalinks.get(targetSelection.container),
      );
      if (recovered) {
        blocks.push(recovered);
        targetSelection.diagnostics.outcome = "target_video_recovered";
      }
    }

    return {
      adapterVersion: sourceAdapters.get(source).version ?? "unknown-dom-v1",
      selectorStrategy: discovery.strategy ?? "unknown",
      selectorCounts: discovery.selectorCounts ?? {},
      selectorCandidateCount: selectorCandidates.length,
      structuralCandidateCount: structuralCandidates.length,
      visibleContainerCount: containers.length,
      ...(source === "linkedin" && boundedContainers.some(container => recoveredPermalinks.get(container)?.blockerDiagnostic)
        ? { linkedinRecoveryBlockers: boundedContainers.map(container => recoveredPermalinks.get(container)?.blockerDiagnostic).filter(Boolean).slice(0, 8) } : {}),
      ...(source === "linkedin" && boundedContainers.some(container => recoveredPermalinks.get(container)?.failureDiagnostic)
        ? { linkedinPermalinkRecoveryFailures: boundedContainers.map(container => recoveredPermalinks.get(container)?.failureDiagnostic).filter(Boolean).slice(0, 8) } : {}),
      ...(source === "linkedin" && boundedContainers.some(container => recoveredPermalinks.get(container)?.anchorMismatchDiagnostic)
        ? { linkedinAnchorMismatchPolls: boundedContainers.map(container => recoveredPermalinks.get(container)?.anchorMismatchDiagnostic).filter(Boolean).slice(0, 8) } : {}),
      ...(source === "linkedin" && boundedContainers.some(container => recoveredPermalinks.get(container)?.anchorGeometryDiagnostic)
        ? { linkedinAnchorGeometrySamples: boundedContainers.map(container => recoveredPermalinks.get(container)?.anchorGeometryDiagnostic).filter(Boolean).slice(0, 8) } : {}),
      ...(targetSelection && source === "x" ? { xRecaptureSelection: targetSelection.diagnostics } : {}),
      ...(targetSelection && source === "linkedin" ? { linkedInRecaptureSelection: targetSelection.diagnostics } : {}),
      candidateDiagnostics: normalizeCandidateDiagnostics(
        Object.keys(identityRejections).length ? { ...discovery.candidateDiagnostics,
          rejectedReasons: { ...discovery.candidateDiagnostics?.rejectedReasons, ...identityRejections } } : discovery.candidateDiagnostics,
        structuralCandidates.length,
        selectorCandidates.length,
        containers.length,
      ),
      capturedAt,
      scrollY: Math.round(readScrollPosition(scrollContext).y),
      viewportHeight: Math.round(viewportHeight(scrollContext)),
      blocks,
      qualityReports,
    };
  }

  function candidateVisible(adapter, element, scrollContext) {
    if (adapter.internalFeedScroll && scrollContext !== window &&
        (!scrollContext.contains(element) || !isVisibleInViewport(element, window))) return false;
    return adapter.isCandidateVisible
      ? adapter.isCandidateVisible(element, node => isVisibleInViewport(node, scrollContext))
      : isVisibleInViewport(element, scrollContext);
  }

  function assertNoXAccessChallenge(source) {
    const challenge = detectXAccessChallenge(source);
    if (!challenge) return;
    const error = new Error(challenge.message);
    error.code = challenge.code;
    error.details = { source, challengeCategory: challenge.category };
    throw error;
  }

  function detectXAccessChallenge(source) {
    return source === "x"
      ? capturePrimitives.detectXAccessChallenge(document, window.location)
      : null;
  }

  function challengeResponse(error) {
    if (error?.code !== "challenge_required") return null;
    return {
      ok: false,
      code: "challenge_required",
      challengeCategory: error?.details?.challengeCategory ?? null,
    };
  }

  function normalizeCandidateDiagnostics(
    value,
    structuralCandidates,
    eligibleCandidates,
    visibleEligibleCandidates,
  ) {
    if (!value || typeof value !== "object") return null;
    const normalizeCount = (count) => Math.max(
      0,
      Math.min(1_000, Math.trunc(Number(count) || 0)),
    );
    const normalizeReasons = (reasons) => Object.fromEntries(
      Object.entries(reasons && typeof reasons === "object" ? reasons : {})
        .filter(([reason]) => /^[a-z0-9_:-]{1,64}$/i.test(reason))
        .slice(0, 12)
        .map(([reason, count]) => [reason, normalizeCount(count)]),
    );
    return {
      structuralCandidates: normalizeCount(
        value.structuralCandidates ?? structuralCandidates,
      ),
      eligibleCandidates: normalizeCount(
        value.eligibleCandidates ?? eligibleCandidates,
      ),
      visibleEligibleCandidates: normalizeCount(visibleEligibleCandidates),
      actionAnchoredCandidates: normalizeCount(value.actionAnchoredCandidates),
      admittedReasons: normalizeReasons(value.admittedReasons),
      rejectedReasons: normalizeReasons(value.rejectedReasons),
    };
  }

  function evaluateBlockQuality(
    container,
    source,
    block,
    candidateKey,
    attempt,
    retriesRemaining,
    mediaEvidence = null,
    factsByBlock = null,
  ) {
    const adapter = sourceAdapters.get(source);
    const saved = factsByBlock?.get(block);
    let facts = saved ?? qualityPolicy.observeCandidateFacts({
      container, adapter, candidate: block, mediaEvidence,
    });
    if (saved && typeof adapter.mediaAcquisition.isComplete === "function") {
      facts = qualityPolicy.terminalFacts(adapter, block, saved, block.mediaRecovery?.expectedKinds);
    }
    factsByBlock?.set(block, facts);
    const quality = qualityPolicy.evaluateCandidate({
      candidate: block,
      facts,
      profileId: adapter.qualityProfile,
      evidenceProfile: adapter.evidenceProfile,
      candidateKey,
      attempt,
      retriesRemaining,
    });
    return Object.freeze({
      ...quality,
      textCompleteness: block.presentation?.textCompleteness ?? "unknown",
      identityComparison: block.presentation?.identityComparison ?? null,
    });
  }

  function enrichSnapshots(source, snapshots, runtime) {
    const lookup = candidateId => {
      const ownership = sourceAdapters.get(source).ownership;
      const claim = ownership?.assess({ role: "primary", postId: candidateId, provenance: "snapshot" });
      if (claim && claim.status !== "verified") return [];
      return runtime.lookup?.(candidateId) ?? [];
    };
    return mediaPostProcessor.processSnapshots(source, snapshots, lookup, (snapshot, block) => {
      // The feed can recycle a DOM card before the deferred media arrives.
      if (!deferredQualityFacts.has(block)) return;
      const previous = block.captureQuality;
      const report = evaluateBlockQuality(null, source, block, block.platformId, previous.attempt, 0, null, deferredQualityFacts);
      const index = snapshot.qualityReports.indexOf(previous);
      if (index >= 0) snapshot.qualityReports[index] = report;
      block.captureQuality = report;
    });
  }

  function admittedBlockKey(block, source) {
    if (block?.platformId) return `platform:${block.platformId}`;
    if (block?.permalink) return `permalink:${block.permalink}`;
    const text = fallbackTextKey(source, block);
    return text ? `text:${stableTextHash(text)}` : `candidate:${provisionalCandidateKey("unknown", block, 0, "")}`;
  }

  function fallbackTextKey(source, block) {
    const text = compactText(block?.text).toLowerCase();
    return text && source === "linkedin" ? JSON.stringify([compactText(block.author).toLowerCase(), text]) : text;
  }

  function provisionalCandidateKey(source, block, containerIndex, capturedAt) {
    if (block?.platformId) return block.platformId;
    if (block?.permalink) return block.permalink;
    const text = fallbackTextKey(source, block);
    if (text) return `${source}:text:${stableTextHash(text)}`;
    return `${source}:dom:${capturedAt}:${containerIndex + 1}`;
  }

  function stableTextHash(value) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  function extractBlock(
    container,
    source,
    maxCharacters,
    scrollContext,
    recoveredPermalink = null,
    contentExpansion = null,
    capturedAt = new Date().toISOString(),
  ) {
    const adapter = sourceAdapters.get(source);
    if (recoveredPermalink?.url && adapter.validateRecoveredPermalink &&
        !adapter.validateRecoveredPermalink(container, recoveredPermalink)) return null;
    const rawText = structuredText(
      adapter.extractText?.(container, { compactText, structuredText }) ?? container,
    );
    const text = rawText.slice(0, maxCharacters);
    const quotedRoot = adapter.findQuotedRoot?.(container) ?? null;
    const sharedIdentity = adapter.resolveIdentity?.(container, quotedRoot);
    if (sharedIdentity && sharedIdentity.status !== "identified") return null;
    const ownTimes = source === "x"
      ? [...container.querySelectorAll("time")].filter((node) => !quotedRoot?.contains(node))
      : [];
    const legacyTime = source === "x" && quotedRoot ? ownTimes[0]
      : adapter.ownsPostNode ? [...container.querySelectorAll("time")].find(node => adapter.ownsPostNode(container, node))
      : container.querySelector("time");
    const time = sharedIdentity ? ownTimes.find((node) =>
      capturePrimitives.canonicalizeXPermalink(node.closest("a[href]")?.href) === sharedIdentity.permalink) : legacyTime;
    const postIdentity = adapter.resolvePostIdentity?.(container);
    if (postIdentity && !["missing", "identified"].includes(postIdentity.status)) return null;
    const directPermalink = findPermalinkDetails(container, source, legacyTime, postIdentity);
    const usableRecovery = !postIdentity || postIdentity.status === "missing" ? recoveredPermalink : null;
    const legacyPermalink = directPermalink?.url ?? usableRecovery?.url ?? null;
    const permalink = sharedIdentity ? sharedIdentity.permalink : legacyPermalink;
    const semantics = adapter.extractSemantics(container, {
      compactText,
      normalizeHttpUrl,
    });
    const presentation = adapter.extractPresentation?.(container, {
      compactText,
      normalizeHttpUrl,
    }) ?? {};
    const attachments = adapter.extractAttachments?.(container, {
      compactText,
      normalizeHttpUrl,
      normalizeHttpsUrl,
    }) ?? [];
    const sourceTimestamp = adapter.extractTimestamp?.(container, { permalink, capturedAt });
    const nativePublishedAt = sourceTimestamp
      ? sourceTimestamp.estimated ? null : sourceTimestamp.publishedAt
      : normalizeDate(time?.getAttribute("datetime"));
    const relativeTimestamp = sourceTimestamp
      ? sourceTimestamp.estimated ? sourceTimestamp : null
      : !nativePublishedAt
      ? adapter.estimateRelativeTimestamp?.(presentation.timestampText, capturedAt) ?? null
      : null;
    presentation.timestampSource = sourceTimestamp?.source ?? (nativePublishedAt
      ? "native_datetime"
      : relativeTimestamp
        ? "relative_text_estimate"
        : presentation.promoted
          ? "not_exposed_promoted"
          : "unavailable");
    if (sourceTimestamp?.text) presentation.timestampText = sourceTimestamp.text;
    if (sourceTimestamp?.estimated) presentation.timestampCapturedAt = capturedAt;
    presentation.timestampEstimated = Boolean(relativeTimestamp);
    presentation.timestampPrecision = sourceTimestamp?.precision ?? relativeTimestamp?.precision
      ?? (nativePublishedAt ? "exact" : "unknown");
    const quoteEvidence = adapter.extractQuotedPost?.(container, {
      compactText,
      normalizeHttpUrl,
      structuredText,
      findMedia: (root) => findMedia(root, source),
      capturedAt,
    });
    const quotedPost = normalizeQuotedPost(quoteEvidence);
    presentation.permalinkSource = sharedIdentity?.source ?? directPermalink?.source ?? usableRecovery?.source ?? "unavailable";
    if (source === "instagram" && ["native_post_anchor", "time_anchor"].includes(presentation.permalinkSource)) {
      presentation.instagramRouteSource = "dom_anchor";
    }
    presentation.permalinkReason = permalink
      ? ""
      : recoveredPermalink?.reason ?? "No stable native post permalink was exposed by this source.";
    presentation.contentExpansion = legacyExpansionState(contentExpansion?.state);
    presentation.textCompleteness = capturePrimitives.textCompleteness({
      textStatus: rawText.length > maxCharacters ? "truncated" : "unknown",
      expansionState: contentExpansion?.state ?? "unknown",
    });
    adapter.annotateIdentity?.({ presentation, ownTimes, directPermalink, sharedIdentity, recoveredPermalink,
      legacyPermalink, quoteEvidence, quotedPost, permalink });
    const contentRoot = findContentRoot(container, source);
    const media = findMedia(container, source, { excludeRoot: quotedRoot });
    let directContext = [], replyDOM;
    try {
      const observed = adapter.extractDirectContext?.(container, {
        compactText, structuredText, normalizeHttpUrl, permalink, quotedPost,
        ...(source === "x" ? { recordReplyDOM: value => { replyDOM = value; } } : {}),
      }) ?? [];
      if (!Array.isArray(observed)) throw new Error("Invalid direct context result");
      directContext = observed.slice(0, 8);
    } catch {
      // Context is optional evidence. Its failure must not discard the post.
      presentation.directContextStatus = "extraction_failed";
      replyDOM ??= "error";
    }
    const block = {
      text,
      author: sourceAdapters.get(source).findAuthor(container, { compactText }),
      avatarUrl: findAvatar(container, source, quotedRoot),
      publishedAt: nativePublishedAt ?? relativeTimestamp?.publishedAt ?? null,
      permalink,
      platformId: postIdentity ? postIdentity.id ?? capturePolicy.platformIdFromCandidates(source, [permalink])
        : sharedIdentity ? capturePolicy.platformIdFromCandidates(source, [permalink])
        : findPlatformId(container, source, permalink),
      contentKind: media.some((entry) => entry.kind === "video")
        ? "video"
        : semantics.contentKind ?? "post",
      relationshipType: semantics.relationshipType ?? "original",
      parentPermalink: normalizeHttpUrl(sharedIdentity && quotedRoot ? quotedPost?.permalink : semantics.parentPermalink),
      quotedPost,
      directContext,
      engagement: semantics.engagement ?? {},
      presentation,
      attachments,
      media,
      links: [...(contentRoot?.querySelectorAll("a[href]") ?? [])]
        .filter(anchor => adapter.ownsPostNode?.(container, anchor) !== false)
        .map((anchor) => ({
          text: compactText(anchor.innerText).slice(0, 300),
          href: normalizeHttpUrl(anchor.href),
        }))
        .filter((link) => link.href)
        .filter((link, index, all) => all.findIndex((candidate) => candidate.href === link.href) === index)
        .slice(0, 10),
    };
    if (source === "x" && replyDOM) xReplyDOM.set(block, replyDOM);
    return block;
  }

  function normalizeQuotedPost(value) {
    if (!value || typeof value !== "object") return null;
    const text = structuredText(value.text).slice(0, 4_000);
    if (!text && !value.media?.length && !value.permalink) return null;
    const links = Array.isArray(value.links)
      ? value.links
          .map((link) => ({
            text: compactText(link?.text).slice(0, 300),
            href: normalizeHttpUrl(link?.href),
          }))
          .filter((link) => link.href)
          .slice(0, 10)
      : [];
    return {
      author: compactText(value.author).slice(0, 300),
      avatarUrl: normalizeHttpUrl(value.avatarUrl),
      text,
      permalink: normalizeHttpUrl(value.permalink),
      publishedAt: normalizeDate(value.publishedAt),
      ...(value.presentation ? { presentation: value.presentation } : {}),
      links,
      media: Array.isArray(value.media) ? value.media.slice(0, 20) : [],
    };
  }

  function readExpansionText(root, source, adapter) {
    return source === "x" || source === "linkedin" || source === "instagram"
      ? adapter.extractText(root, { compactText, structuredText })
      : cleanExpandedText(structuredText(root));
  }

  async function expandSourceContent(container, source, deadlineAt, stillActive = null, actions = null) {
    const adapter = sourceAdapters.get(source);
    if (!adapter.contentExpansion) return { state: "not_applicable", expanded: false };
    const identity = adapter.resolveIdentity?.(container);
    if (identity && identity.status !== "identified") return { state: "not_applicable", expanded: false };
    return capturePrimitives.expandContent({
      container,
      adapter,
      readText: root => readExpansionText(root, source, adapter),
      route: () => window.location.href,
      canExpand: () => Date.now() < deadlineAt && (!stillActive || stillActive()),
      onControlClick: actions ? action => { actions.lastAction = action; } : undefined,
      deadlineAt,
      wait: delay,
    });
  }

  async function restoreSourceContent(expansion) {
    return capturePrimitives.restoreContent(expansion, {
      route: () => window.location.href,
      wait: delay,
      deadlineAt: Date.now() + 300,
    });
  }

  function legacyExpansionState(state) {
    return state === "no_collapse_observed" ? "already_complete" : state ?? "not_applicable";
  }

  function cleanExpandedText(value) {
    return structuredText(value).replace(/(?:\s+|^)(?:…\s*)?(?:show |see )?(?:more|less)$/i, "").trim();
  }

  function findContentRoot(container, source) {
    const adapter = sourceAdapters.get(source);
    if (adapter.resolveContentRoot) return adapter.resolveContentRoot(container);
    const quotedRoot = adapter.findQuotedRoot?.(container) ?? null;
    const selector = adapter.contentRootSelector;
    const root = selector
      ? [...container.querySelectorAll(selector)].find((candidate) => !quotedRoot?.contains?.(candidate))
      : null;
    return root ?? container;
  }


  function firstOutside(container, selector, excludeRoot) {
    if (!excludeRoot) return container.querySelector(selector);
    return [...container.querySelectorAll(selector)].find(element => !excludeRoot.contains(element));
  }

  function findAvatar(container, source, quotedRoot) {
    const adapter = sourceAdapters.get(source);
    const adapterAvatar = adapter.findAvatar?.(container, {
      compactText,
      normalizeHttpUrl,
      quotedRoot,
    });
    if (normalizeHttpUrl(adapterAvatar)) return normalizeHttpUrl(adapterAvatar);
    for (const selector of adapter.avatarFallbackSelectors ?? []) {
      const image = adapter.ownsPostNode
        ? [...container.querySelectorAll(selector)].find(node => !quotedRoot?.contains(node) && adapter.ownsPostNode(container, node))
        : firstOutside(container, selector, quotedRoot);
      const url = normalizeHttpUrl(readImageUrl(image));
      if (url) return url;
    }
    if (adapter.avatarBackgroundSelectors?.length) {
      const avatarRoots = container.querySelectorAll(adapter.avatarBackgroundSelectors.join(", "));
      for (const avatarRoot of avatarRoots) {
        if (quotedRoot?.contains(avatarRoot) || adapter.ownsPostNode?.(container, avatarRoot) === false) continue;
        const url = renderedBackgroundUrl(avatarRoot);
        if (url) return url;
      }
    }
    return null;
  }

  function summarizeVisualHydration(source, candidates) {
    const adapter = sourceAdapters.get(source);
    const visualHydration = adapter.visualHydration;
    if (!visualHydration) {
      return {
        visualHydrationRequired: false,
        visualHydrationReady: true,
        primaryAvatarContainerCount: 0,
        hydratedPrimaryAvatarCount: 0,
        mediaContainerCount: 0,
        hydratedMediaContainerCount: 0,
      };
    }
    let primaryAvatarContainerCount = 0;
    let hydratedPrimaryAvatarCount = 0;
    let mediaContainerCount = 0;
    let hydratedMediaContainerCount = 0;
    for (const container of candidates.slice(0, 20)) {
      const quotedRoot = adapter.findQuotedRoot?.(container);
      const avatarRoot = firstOutside(container, visualHydration.avatarRootSelector, quotedRoot);
      if (avatarRoot) {
        primaryAvatarContainerCount += 1;
        const imageUrl = readImageUrl(avatarRoot.matches?.("img") ? avatarRoot : avatarRoot.querySelector("img"));
        if (imageUrl || renderedBackgroundUrl(avatarRoot)) {
          hydratedPrimaryAvatarCount += 1;
        }
      }
      const mediaSelector = sourceAdapters.get(source).qualitySelectors?.media;
      const mediaRoot = mediaSelector ? container.querySelector(mediaSelector) : null;
      if (mediaRoot) {
        mediaContainerCount += 1;
        if (findMedia(container, source).length > 0) hydratedMediaContainerCount += 1;
      }
    }
    return {
      visualHydrationRequired: true,
      visualHydrationReady:
        primaryAvatarContainerCount > 0 &&
        hydratedPrimaryAvatarCount === primaryAvatarContainerCount &&
        hydratedMediaContainerCount === mediaContainerCount,
      primaryAvatarContainerCount,
      hydratedPrimaryAvatarCount,
      mediaContainerCount,
      hydratedMediaContainerCount,
    };
  }

  function findMedia(container, source, { excludeRoot = null } = {}) {
    if (source === "x") return capturePolicy.extractXDOMMedia(container, sourceAdapters.get(source), { excludeRoot }).media;
    const candidates = [];
    const adapter = sourceAdapters.get(source);
    const rendering = adapter.mediaRendering ?? {};
    for (const image of container.querySelectorAll(adapter.imageSelector ?? "img")) {
      if (excludeRoot?.contains?.(image) || adapter.ownsPostNode?.(container, image) === false) continue;
      if (adapter.shouldSkipImage?.(image)) continue;
      const rect = image.getBoundingClientRect();
      const trustedRoot = rendering.trustedRootSelector
        ? image.closest(rendering.trustedRootSelector)
        : null;
      const trustedRect = trustedRoot?.getBoundingClientRect?.() ?? {};
      const videoRoot = rendering.videoRootSelector ? image.closest(rendering.videoRootSelector) : null;
      const imageCandidate = readImageCandidate(image);
      const imageUrl = imageCandidate?.url ?? null;
      candidates.push({
        kind: videoRoot
          ? "video"
          : rendering.embeddedVideoPattern?.test(image.alt || "")
            ? "video"
          : "image",
        url: imageUrl,
        posterUrl: imageUrl,
        playbackMode: videoRoot || rendering.embeddedVideoPattern?.test(image.alt || "")
          ? "native"
          : undefined,
        alt: image.alt || "",
        width: rect.width || image.naturalWidth || trustedRect.width,
        height: rect.height || image.naturalHeight || trustedRect.height,
        trustedMediaRoot: Boolean(trustedRoot),
        urlSource: imageCandidate?.source ?? "missing",
      });
    }
    for (const video of container.querySelectorAll("video")) {
      if (excludeRoot?.contains?.(video) || adapter.ownsPostNode?.(container, video) === false) continue;
      const rect = video.getBoundingClientRect();
      const posterUrl = [
        video.poster,
        video.getAttribute("poster"),
        renderedBackgroundUrl(video),
      ].map(normalizeHttpUrl).find(Boolean) ?? null;
      const select = adapter.mediaAcquisition?.selectDOMPlayback;
      const playbackUrl = select ? select(video, posterUrl) : [
        video.currentSrc, video.src, ...[...video.querySelectorAll("source[src]")].map(element => element.src),
      ].find(value => /^https:\/\//i.test(value ?? ""));
      candidates.push({
        kind: "video",
        url: posterUrl,
        posterUrl,
        playbackUrl,
        playbackMode: playbackUrl ? "inline" : "native",
        alt: video.getAttribute("aria-label") || "Video preview",
        width: rect.width || video.videoWidth,
        height: rect.height || video.videoHeight,
        trustedMediaRoot: rendering.trustedVideo === true,
        urlSource: video.poster || video.getAttribute("poster") ? "poster" : "css_background",
      });
    }
    for (const group of rendering.backgroundGroups ?? []) {
      for (const element of container.querySelectorAll(group.selector)) {
        if (excludeRoot?.contains?.(element)) continue;
        const rect = element.getBoundingClientRect();
        const url = capturePolicy.mediaUrlFromCssBackground(
          element.style.backgroundImage || getComputedStyle(element).backgroundImage,
        );
        candidates.push({
          kind: group.kind,
          url,
          posterUrl: group.kind === "video" ? url : undefined,
          playbackMode: group.kind === "video" ? "native" : undefined,
          alt: (group.closestSelector ? element.closest(group.closestSelector) : element)?.getAttribute("aria-label") || group.fallbackAlt,
          width: rect.width,
          height: rect.height,
          trustedMediaRoot: true,
          urlSource: "css_background",
        });
      }
    }
    return capturePolicy.normalizeMediaCandidates(source, candidates);
  }

  function findPermalinkDetails(container, source, time, postIdentity) {
    const adapter = sourceAdapters.get(source);
    if (adapter.resolvePostIdentity) {
      const identity = postIdentity ?? adapter.resolvePostIdentity(container);
      return identity.status === "identified" ? identity : null;
    }
    const normalizePermalink = (value) => adapter.canonicalizePermalink?.(value) ?? normalizeHttpUrl(value);
    const specialized = adapter.findPermalinkDetails?.(container, { normalizeHttpUrl, time });
    if (source === "x" && specialized?.url) return specialized;
    const timedLink = time?.closest("a[href]")?.href;
    if (normalizePermalink(timedLink)) return { url: normalizePermalink(timedLink), source: "time_anchor" };
    if (specialized?.url) return specialized;
    const anchors = [...container.querySelectorAll("a[href]")];
    const match = anchors.find((anchor) => (adapter.permalinkPatterns ?? []).some(
      (pattern) => pattern.test(anchor.pathname) || pattern.test(anchor.href),
    ));
    const linkedUrl = normalizePermalink(match?.href);
    if (linkedUrl) return { url: linkedUrl, source: "direct_anchor" };
    const domEvidence = adapter.findDomPermalink?.(container) ?? null;
    return domEvidence
      ? { url: domEvidence, source: "dom_urn" }
      : null;
  }

  function findPlatformId(container, source, permalink) {
    const candidates = [
      container.getAttribute("data-urn"),
      container.getAttribute("data-id"),
      ...[...container.querySelectorAll("[data-urn], [data-id]")]
        .slice(0, 10)
        .flatMap((element) => [element.getAttribute("data-urn"), element.getAttribute("data-id")]),
      permalink,
    ].filter(Boolean);
    return capturePolicy.platformIdFromCandidates(source, candidates);
  }

  function isVisibleInViewport(element, scrollContext = window) {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    const viewport =
      scrollContext === window
        ? { top: 0, right: window.innerWidth, bottom: window.innerHeight, left: 0 }
        : scrollContext.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.bottom > viewport.top &&
      rect.top < viewport.bottom &&
      rect.right > viewport.left &&
      rect.left < viewport.right
    );
  }

  function getScrollContext(source, knownCandidates = null) {
    const adapter = sourceAdapters.get(source);
    if (adapter.scrollContext !== "nearest_scrollable") return window;

    const candidates = knownCandidates ?? discoverSourceCandidates(source).candidates;
    for (const candidate of candidates.slice(0, 5)) {
      const ancestor = nearestScrollableAncestor(candidate);
      if (ancestor) return ancestor;
    }

    for (const selector of adapter.scrollRootSelectors ?? []) {
      let element = document.querySelector(selector);
      while (element) {
        if (isScrollableElement(element)) return element;
        element = element.parentElement;
      }
    }
    return window;
  }

  function nearestScrollableAncestor(element) {
    let current = element?.parentElement ?? null;
    while (current) {
      if (isScrollableElement(current)) return current;
      current = current.parentElement;
    }
    return null;
  }

  function isScrollableElement(element) {
    if (!(element instanceof Element)) return false;
    const overflowY = getComputedStyle(element).overflowY;
    return /^(auto|scroll)$/.test(overflowY) && element.scrollHeight > element.clientHeight + 2;
  }

  function readScrollPosition(scrollContext) {
    return scrollContext === window
      ? { x: window.scrollX, y: window.scrollY }
      : { x: scrollContext.scrollLeft, y: scrollContext.scrollTop };
  }

  function scrollByContext(scrollContext, top) {
    if (scrollContext === window) {
      window.scrollTo(window.scrollX, window.scrollY + top);
      return;
    }
    scrollContext.scrollTop += top;
  }

  function revealVerifiedCandidate(adapter, scrollContext, verified, preserveLeadIn) {
    const viewport = scrollContext === window
      ? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
      : scrollContext.getBoundingClientRect();
    const height = viewport.bottom - viewport.top;
    if (!(height > 0)) return { moved: false, reason: "invalid_viewport" };
    let nearest = Infinity, target = Infinity, distance = Infinity;
    let reason = "detached";
    for (const candidate of verified) {
      if (!candidate.isConnected || (scrollContext !== window && !scrollContext.contains(candidate))) continue;
      if (reason === "detached") reason = "hidden";
      if (candidate.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
      const style = getComputedStyle(candidate);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) continue;
      const rect = candidate.getBoundingClientRect();
      reason = "outside_path";
      if (!(rect.width > 0 && rect.height > 0 && rect.top >= viewport.bottom &&
            rect.right > viewport.left && rect.left < viewport.right)) continue;
      const offset = rect.top - viewport.top;
      nearest = Math.min(nearest, offset);
      const step = capturePolicy.readinessScrollDistance(rect, viewport, adapter.readinessRevealViewports);
      if (step > 0 && offset < target) {
        target = offset;
        distance = step;
      }
    }
    if (!Number.isFinite(nearest)) return { moved: false, reason };
    const geometry = {
      targetTopPx: Math.min(65535, Math.round(Number.isFinite(target) ? target : nearest)),
      viewportHeightPx: Math.round(height),
    };
    if (!Number.isFinite(distance)) return { moved: false, reason: "too_far", ...geometry };
    if (preserveLeadIn && scrollContext === window && adapter.readinessLeadIn) {
      const lead = adapter.readinessLeadIn({ target, distance, height });
      if (Number.isInteger(lead) && lead > 0 && lead < distance && lead <= height / 2) {
        distance -= lead;
        geometry.leadInPx = lead;
      }
    }
    scrollByContext(scrollContext, distance);
    return { moved: true, reason: "requested", ...geometry, distancePx: Math.round(distance) };
  }

  function scrollNextEligibleCandidateIntoView(adapter, scrollContext) {
    const viewport = scrollContext === window
      ? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
      : scrollContext.getBoundingClientRect();
    const discovery = adapter.discoverCandidates({ uniqueElements });
    const candidates = uniqueElements(discovery.candidates ?? []);
    const target = candidates.find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.top >= viewport.bottom - 2 && rect.height > 0 && rect.width > 0;
    });
    if (!target) return false;
    const rect = target.getBoundingClientRect();
    scrollByContext(scrollContext, Math.max(0, rect.top - viewport.top - 24));
    return true;
  }

  function scrollToContext(scrollContext, position) {
    if (scrollContext === window) {
      window.scrollTo(position.x, position.y);
      return;
    }
    scrollContext.scrollLeft = position.x;
    scrollContext.scrollTop = position.y;
  }

  async function restoreScrollContext(scrollContext, position, restoreRetry) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (restoreRetry) {
        try { restoreRetry(position); }
        catch { scrollToContext(scrollContext, position); }
      } else {
        scrollToContext(scrollContext, position);
      }
      await delay(150 + attempt * 100);
      if (Math.abs(readScrollPosition(scrollContext).y - position.y) < 2) return true;
    }
    return false;
  }

  function viewportHeight(scrollContext) {
    return scrollContext === window ? window.innerHeight : scrollContext.clientHeight;
  }

  function describeScrollContext(scrollContext) {
    if (scrollContext === window) return "window";
    if (scrollContext.id) return `#${scrollContext.id}`;
    return scrollContext.tagName.toLowerCase();
  }

  async function recoverActiveTabFreshness(source, plan) {
    const probe = freshnessRuntime.probe(source);
    if (probe.pendingContentDetected && plan.pendingContentPolicy === "reveal_if_present") {
      const revealed = await freshnessRuntime.reveal(source, {
        timeoutMs: plan.pendingContentTimeoutMs,
        settleMs: plan.pendingContentSettleMs,
      });
      return {
        policyVersion: "source-freshness-recovery-v1",
        adapterFreshnessVersion: probe.strategy.version,
        source,
        status: "ready",
        outcome: "pending_content_revealed",
        verification: "feed_change",
        evidence: revealed.evidence,
        backgroundAtDispatch: false,
        opened: false,
        wakeAttempted: false,
        activated: false,
        probeCount: 1,
        pendingContentDetected: true,
        pendingContentLabel: revealed.label,
        pendingContentAction: "activated",
        feedChanged: true,
        feedMutation: true,
        waitMs: 0,
        preActionScrollY: revealed.preActionScrollY,
      };
    }
    return {
      policyVersion: "source-freshness-recovery-v1",
      adapterFreshnessVersion: probe.strategy.version,
      source,
      status: "ready",
      outcome: "active_feed_ready",
      verification: "active_dispatch",
      evidence: "active_at_dispatch",
      backgroundAtDispatch: false,
      opened: false,
      wakeAttempted: false,
      activated: false,
      probeCount: 1,
      pendingContentDetected: probe.pendingContentDetected,
      pendingContentLabel: probe.pendingContentLabel,
      pendingContentAction: probe.pendingContentDetected ? "not_activated" : "not_detected",
      feedChanged: false,
      feedMutation: false,
      waitMs: 0,
      preActionScrollY: probe.scrollY,
    };
  }

  function snapshotMatchesContinuation(snapshot, anchorKeys) {
    const observed = new Set(snapshot.blocks.map(blockIdentity).filter(Boolean));
    return anchorKeys.some((key) => observed.has(key));
  }

  function blockIdentity(block) {
    if (block?.platformId) return block.platformId;
    if (block?.permalink) return block.permalink;
    return compactText(block?.text).toLowerCase().slice(0, 300);
  }

  function summarizeFieldCoverage(snapshots) {
    const blocks = snapshots.flatMap((snapshot) => snapshot.blocks);
    const fields = ["author", "publishedAt", "permalink", "platformId", "contentKind"];
    return Object.fromEntries(fields.map((field) => [
      field,
      { present: blocks.filter((block) => Boolean(block[field])).length, total: blocks.length },
    ]));
  }

  function sourceEvents({ pendingNewContentSignal, pendingNewContentAction, candidateCount }) {
    const events = [];
    if (pendingNewContentSignal) {
      events.push({
        type: "source_new_content_available",
        state: pendingNewContentAction,
        label: pendingNewContentSignal.label,
      });
    }
    if (candidateCount === 0) events.push({ type: "source_feed_unavailable", state: "observed" });
    return events;
  }

  function discoverSourceCandidates(source, recaptureTarget = null) {
    return sourceAdapters.get(source).discoverCandidates({ compactText, uniqueElements, recaptureTarget });
  }

  function sourceMatchesPage(source) {
    return sourceAdapters.get(source).matchesPage();
  }

  function normalizeHttpUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value, window.location.href);
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
    } catch {
      return null;
    }
  }

  function normalizeHttpsUrl(value) {
    const normalized = normalizeHttpUrl(value);
    if (!normalized) return null;
    try {
      return new URL(normalized).protocol === "https:" ? normalized : null;
    } catch {
      return null;
    }
  }

  function normalizeDate(value) {
    if (!value) return null;
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  }

  function structuredText(value) {
    return capturePrimitives.structuredText(value);
  }

  function readImageUrl(image) {
    return readImageCandidate(image)?.url ?? null;
  }

  function readImageCandidate(image) {
    for (const candidate of readImageCandidates(image)) {
      const url = normalizeHttpUrl(candidate.url);
      if (url) return { url, source: candidate.source };
    }
    return null;
  }

  function readImageCandidates(image) {
    if (!image) return [];
    const srcsets = [image.srcset, image.getAttribute?.("srcset")].filter(Boolean);
    const srcsetUrls = srcsets.flatMap((srcset) => String(srcset).split(",")
      .map((candidate) => candidate.trim().split(/\s+/)[0])
      .filter(Boolean));
    const candidates = [
      { source: "current_src", url: image.currentSrc },
      { source: "src_property", url: image.src },
      { source: "src_attribute", url: image.getAttribute?.("src") },
      ...srcsetUrls.map((url) => ({ source: "srcset", url })),
      { source: "data_src", url: image.getAttribute?.("data-src") },
      { source: "data_original", url: image.getAttribute?.("data-original") },
    ].filter((candidate) => candidate.url);
    const seen = new Set();
    return candidates.filter((candidate) => {
      if (seen.has(candidate.url)) return false;
      seen.add(candidate.url);
      return true;
    });
  }

  function renderedBackgroundUrl(root) {
    if (!root) return null;
    for (const element of [root, ...root.querySelectorAll("*")]) {
      const backgroundImage = element.style?.backgroundImage || getComputedStyle(element).backgroundImage;
      const url = normalizeHttpUrl(capturePolicy.mediaUrlFromCssBackground(backgroundImage));
      if (url) return url;
    }
    return null;
  }

  function compactText(value) {
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  }

  function uniqueElements(values) {
    return [...new Set(values)];
  }

  function updateCaptureProgress(stage, details = {}) {
    try {
      const sample = captureProgress?.update(stage, details);
      if (sample) globalThis.__akuBrowserCaptureProgress = sample;
    } catch { /* Progress recording cannot change capture. */ }
  }

  function newCaptureProgress() {
    return globalThis.AkuBridgeDiagnostics.createProgress({
      runtimeRevision, adapterRuntimeRevision: sourceAdapters.runtimeRevision,
      clock: () => new Date().toISOString(),
    });
  }

  function createCaptureReport(payload) {
    let recorder, publisher, attemptId;
    try {
      recorder = newCaptureProgress();
      const id = payload?.diagnosticAttempt;
      if (globalThis.AkuBridgeDiagnostics.validAttempt(id) && !activeProgress.has(id) && activeProgress.size < 8) {
        attemptId = id;
        activeProgress.set(id, recorder);
        publisher = globalThis.AkuChromeDiagnostics.createPublisher({
          attemptId: id, validAttempt: globalThis.AkuBridgeDiagnostics.validAttempt,
          project: globalThis.AkuBridgeDiagnostics.project,
          send: message => chrome.runtime.sendMessage(message),
          dropped: () => recorder.incomplete(),
        });
      }
    } catch { /* Capture remains available without diagnostic transport. */ }
    return {
      progress(stage, details) {
        try {
          const sample = recorder?.update(stage, details);
          if (sample) globalThis.__akuBrowserCaptureProgress = sample;
          publisher?.publish(recorder.snapshot().sequence, sample);
        } catch { /* A failed observation cannot change the capture result. */ }
      },
      dispose() {
        publisher?.dispose();
        if (attemptId && activeProgress.get(attemptId) === recorder) activeProgress.delete(attemptId);
      },
    };
  }

  async function delay(milliseconds) {
    const duration = Math.max(0, Math.min(2_000, Math.trunc(Number(milliseconds) || 0)));
    try {
      const response = await chrome.runtime.sendMessage({
        type: "AKU_BROWSER_CAPTURE_DELAY",
        milliseconds: duration,
      });
      if (response?.ok) return;
    } catch {
      // A local timer remains a safe fallback if the extension is reloading.
    }
    await new Promise((resolve) => setTimeout(resolve, duration));
  }

  async function waitForValue(read, attempts, intervalMs) {
    const deadlineAtMs = Date.now() + attempts * intervalMs;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const value = read();
      if (value) return value;
      const remainingMs = deadlineAtMs - Date.now();
      if (remainingMs <= 0) return null;
      await delay(Math.min(intervalMs, remainingMs));
    }
    return read() || null;
  }
})();
