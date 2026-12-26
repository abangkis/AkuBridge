(() => {
  const runtimeRevision = "media-acquisition-engine-v5";
  const policyVersion = "media-acquisition-v2";
  const sourceAdapters = globalThis.AkuSourceAdapters;
  const capturePolicy = globalThis.AkuBoundedCapturePolicy;
  const mediaPostProcessor = globalThis.AkuMediaPostProcessor;
  if (!sourceAdapters) throw new Error("AkuBridge source-adapter runtime was not loaded.");
  if (!capturePolicy) throw new Error("AkuBridge bounded-capture policy was not loaded.");
  if (!mediaPostProcessor) throw new Error("AkuBridge media-post processor was not loaded.");

  function observe({ source, container, candidateId, excludeRoot, initialMedia }) {
    const strategy = sourceAdapters.get(source).mediaAcquisition;
    if (!strategy.observeEvidence) return null;
    const evidence = strategy.observeEvidence(container, {
      candidateId, excludeRoot, collectRootCandidates, uniqueElements,
    });
    const expectedKinds = Object.freeze(normalizeKinds(evidence.expectedKinds));
    return Object.freeze({
      candidateId,
      initialMedia,
      expectedKinds,
      signal: expectedKinds.length || initialMedia?.length ? "owned" : evidence.ambiguous ? "ambiguous" : "absent",
      matchesOwner: evidence.matchesOwner,
      readAvailableCandidates: evidence.readAvailableCandidates,
    });
  }

  async function acquire({
    source,
    container,
    candidateId = null,
    recoveredPermalink = null,
    excludeRoot = null,
    initialMedia = [],
    contentKind = "",
    mediaRootDetected = false,
    mediaEvidence = null,
    skipMediaWait = false,
    attemptsAvailable = 0,
    settleMs = null,
    deadlineAtMs = Number.POSITIVE_INFINITY,
    captureVisibilityMode = "same_window",
    extractPrimary,
    delay,
    signal,
  }) {
    const adapter = sourceAdapters.get(source);
    const strategy = adapter.mediaAcquisition;
    const candidateDiagnostics = [];
    initialMedia = mediaEvidence?.initialMedia ?? initialMedia;
    recordDiagnostics(candidateDiagnostics, "initial_dom", initialMedia);
    const expectedKinds = mediaEvidence?.expectedKinds ?? normalizeKinds(strategy.detectExpectedKinds(container, {
      excludeRoot,
      uniqueElements,
    }));
    const base = {
      policyVersion,
      engineVersion: runtimeRevision,
      postProcessorVersion: mediaPostProcessor.runtimeRevision,
      strategyVersion: strategy?.version ?? "unsupported",
      source,
      expectedKinds,
      ...(mediaEvidence ? { evidenceSignal: mediaEvidence.signal } : {}),
      attempts: 0,
      recoveredCount: 0,
      method: "none",
      acquisitionStage: "none",
      visibilityRequirement: "none",
      foregroundRequired: false,
      limitation: "",
      trace: [],
      candidateDiagnostics,
    };
    const attemptLog = expectedKinds.includes("video") ? strategy.createAttemptLog?.(recoveredPermalink) : null;
    if (attemptLog) Object.assign(base, attemptLog.fields);
    const primary = normalizeMedia(source, initialMedia);
    let partial = primary;
    const guarded = typeof strategy.isComplete === "function" || typeof strategy.createOwnerGuard === "function";
    const complete = values => values.length > 0 && (strategy.isComplete?.(values, { contentKind, expectedKinds }) ?? true);
    const matchesOwner = strategy.createOwnerGuard?.(container, candidateId, recoveredPermalink) ?? (() => true);
    const ownerValid = () => matchesOwner() && (!mediaEvidence || mediaEvidence.matchesOwner());
    const cancellationReason = () => Date.now() >= deadlineAtMs
      ? "deadline_exceeded" : guarded && signal?.aborted ? "acquisition_aborted" : "";
    const ownerFailure = () => ownerValid() ? "" : "owner_unverified";
    const guardFailure = () => guarded ? cancellationReason() || ownerFailure() : "";
    const finish = (media, audit) => {
      const preserved = guarded && !media.length ? partial : media;
      if (strategy.isComplete && !complete(preserved) && preserved.length) {
        return result(preserved, { ...audit, outcome: "unresolved", limitation: "video_stream_not_resolved",
          trace: [...audit.trace.filter(stage => !stage.endsWith("_complete")), "video_stream_not_resolved"] });
      }
      return result(preserved, audit);
    };
    const structuredLookup = () => strategy.extractStructuredCandidates?.(container, {
      candidateId: mediaEvidence?.candidateId ?? candidateId, recoveredPermalink, excludeRoot, collectRootCandidates,
      uniqueElements, deadlineAtMs, signal, attemptLog,
    });
    let interruption = guardFailure();
    if (interruption) {
      attemptLog?.guard(interruption);
      return finish([], { ...base, outcome: "unavailable", trace: [interruption] });
    }
    const structured = normalizeMedia(
      source,
      await structuredLookup() ?? [],
    );
    interruption = guardFailure();
    if (interruption) return finish([], { ...base, outcome: "unavailable", trace: [interruption] });
    recordDiagnostics(candidateDiagnostics, "structured_state", structured);
    const processed = mediaPostProcessor.process(source, primary, structured);
    partial = processed.media;
    if (complete(processed.media)) {
      const enriched = processed.enrichedCount > 0;
      const structuredOnly = primary.length === 0 && structured.length > 0;
      return finish(processed.media, {
        ...base,
        outcome: enriched || structuredOnly ? "recovered" : "primary_complete",
        recoveredCount: enriched ? processed.enrichedCount : structuredOnly ? processed.media.length : 0,
        method: enriched ? "structured_enrichment" : structuredOnly ? "structured_state" : "none",
        acquisitionStage: enriched
          ? "structured_enrichment"
          : structuredOnly
            ? "structured_state"
            : "primary_dom",
        trace: enriched
          ? ["primary_complete", "structured_enrichment_complete"]
          : structuredOnly
            ? ["primary_missing", "structured_state_complete"]
            : ["primary_complete"],
      });
    }
    const rootDetected = mediaEvidence ? mediaEvidence.signal === "owned" : mediaRootDetected;
    if (!rootDetected && expectedKinds.length === 0) {
      return finish([], {
        ...base,
        outcome: "not_applicable",
        trace: ["primary_missing", mediaEvidence?.signal === "ambiguous" ? "media_signal_ambiguous" : "media_root_absent"],
      });
    }

    if (mediaEvidence && Date.now() < deadlineAtMs && (!guarded || ownerValid())) {
      const available = normalizeMedia(source, mediaEvidence.readAvailableCandidates());
      interruption = guardFailure();
      if (interruption) return finish([], { ...base, outcome: "unavailable", trace: [interruption] });
      recordDiagnostics(candidateDiagnostics, "alternate_dom_immediate", available);
      if (complete(available)) {
        return finish(available, {
          ...base,
          outcome: "recovered",
          recoveredCount: available.length,
          method: "alternate_dom_immediate",
          acquisitionStage: "alternate_dom",
          trace: ["primary_missing", "alternate_dom_immediate_complete"],
        });
      }
    }
    if (mediaEvidence && skipMediaWait) {
      return finish([], {
        ...base,
        outcome: "unavailable",
        limitation: "The post was usable without media and no media URL was available during capture.",
        trace: ["primary_missing", "media_root_detected", "optional_media_wait_skipped"],
      });
    }

    if (
      captureVisibilityMode === "managed_window" &&
      strategy.quietRecovery === "foreground_required"
    ) {
      return finish([], {
        ...base,
        outcome: "unavailable",
        visibilityRequirement: "foreground_window",
        foregroundRequired: true,
        limitation: "The source exposed a media container but requires foreground visibility before its media URL becomes available.",
        trace: [
          "primary_missing",
          "media_root_detected",
          "structured_state_empty",
          "quiet_recovery_unsupported",
        ],
      });
    }

    const settle = clampInteger(settleMs ?? strategy?.settleMs, 100, 2_000, 700);
    const retryInterruption = cancellationReason();
    if (
      !strategy ||
      typeof strategy.extractCandidates !== "function" ||
      attemptsAvailable < 1 ||
      retryInterruption ||
      (mediaEvidence || guarded) && Date.now() + settle >= deadlineAtMs
    ) {
      return finish([], {
        ...base,
        outcome: "unavailable",
        ...foregroundRequirement(strategy, captureVisibilityMode),
        limitation: "Rendered media was detected but no bounded acquisition attempt was available.",
        trace: ["primary_missing", "media_root_detected", retryInterruption || "attempt_unavailable"],
      });
    }

    const maximumAttempts = Math.min(
      Math.max(0, Math.trunc(attemptsAvailable)),
      clampInteger(strategy.maxAttempts, 1, 1, 1),
    );
    let attempts = 0;
    const trace = ["primary_missing", "media_root_detected", "structured_state_empty"];
    const recordInterruption = reason => {
      if (!reason) return false;
      attempts += 1;
      trace.push(reason);
      return true;
    };
    for (; attempts < maximumAttempts && !cancellationReason(); attempts += 1) {
      await delay(settle);
      if (recordInterruption(((guarded || mediaEvidence) && cancellationReason()) || ownerFailure())) break;
      const hydrated = normalizeMedia(source, extractPrimary?.() ?? []);
      if (recordInterruption(guardFailure())) break;
      recordDiagnostics(candidateDiagnostics, "primary_hydration", hydrated);
      if (complete(hydrated)) {
        return finish(hydrated, {
          ...base,
          outcome: "recovered",
          attempts: attempts + 1,
          recoveredCount: hydrated.length,
          method: "primary_hydration",
          acquisitionStage: "hydrated_dom",
          trace: [...trace, "primary_hydration_complete"],
        });
      }
      if (hydrated.length) partial = hydrated;
      trace.push("primary_hydration_empty");
      if (guarded) {
        const retried = normalizeMedia(source, await structuredLookup() ?? []);
        if (recordInterruption(guardFailure())) break;
        const enriched = mediaPostProcessor.process(source, partial, retried);
        partial = enriched.media;
        if (complete(partial)) return finish(partial, {
          ...base, outcome: "recovered", attempts: attempts + 1,
          recoveredCount: source === "instagram" ? partial.length : enriched.enrichedCount,
          method: "structured_enrichment", acquisitionStage: "structured_enrichment",
          trace: [...trace, "structured_enrichment_complete"],
        });
      }
      if (recordInterruption(guardFailure())) break;
      const alternateCandidates = mediaEvidence
        ? observe({ source, container, candidateId, excludeRoot: adapter.findQuotedRoot?.(container) ?? null })
          .readAvailableCandidates()
        : strategy.extractCandidates(container, {
          excludeRoot,
          collectRootCandidates: (root, options) => collectRootCandidates(root, {
            ...options, selectDOMPlayback: strategy.selectDOMPlayback,
          }),
          uniqueElements,
        });
      const alternate = normalizeMedia(source, alternateCandidates);
      if (recordInterruption(guardFailure())) break;
      recordDiagnostics(candidateDiagnostics, "alternate_dom", alternate);
      if (complete(alternate)) {
        return finish(alternate, {
          ...base,
          outcome: "recovered",
          attempts: attempts + 1,
          recoveredCount: alternate.length,
          method: "alternate_dom",
          acquisitionStage: "alternate_dom",
          trace: [...trace, "alternate_dom_complete"],
        });
      }
      if (!partial.length && alternate.length) partial = alternate;
      trace.push("alternate_dom_empty");
    }
    const cancellation = cancellationReason();
    if (cancellation && !trace.includes(cancellation)) trace.push(cancellation);
    return finish([], {
      ...base,
      outcome: "unavailable",
      attempts,
      ...foregroundRequirement(strategy, captureVisibilityMode),
      limitation: "Rendered media remained unavailable after bounded acquisition.",
      trace,
    });
  }

  function summarize(values) {
    const audits = (Array.isArray(values) ? values : []).filter(Boolean);
    const summary = {
      policyVersion,
      engineVersion: runtimeRevision,
      candidateCount: audits.length,
      attempts: 0,
      recoveredMediaCount: 0,
      foregroundRequiredCount: 0,
      expectedKindCounts: {},
      outcomes: { primary_complete: 0, recovered: 0, unresolved: 0, unavailable: 0, not_applicable: 0 },
      methods: [],
      stageCounts: {},
    };
    for (const audit of audits) {
      summary.attempts += Number(audit.attempts ?? 0);
      summary.recoveredMediaCount += Number(audit.recoveredCount ?? 0);
      if (audit.foregroundRequired === true) summary.foregroundRequiredCount += 1;
      if (Object.hasOwn(summary.outcomes, audit.outcome)) summary.outcomes[audit.outcome] += 1;
      if (audit.method && audit.method !== "none" && !summary.methods.includes(audit.method)) {
        summary.methods.push(audit.method);
      }
      for (const kind of normalizeKinds(audit.expectedKinds)) {
        summary.expectedKindCounts[kind] = (summary.expectedKindCounts[kind] ?? 0) + 1;
      }
      for (const stage of Array.isArray(audit.trace) ? audit.trace : []) {
        summary.stageCounts[stage] = (summary.stageCounts[stage] ?? 0) + 1;
      }
    }
    return summary;
  }

  function collectRootCandidates(root, { kind = "image", alt = "", excludeRoot = null, selectDOMPlayback } = {}) {
    const values = [];
    for (const image of root.matches?.("img") ? [root] : root.querySelectorAll?.("img") ?? []) {
      if (excludeRoot?.contains?.(image)) continue;
      const rect = image.getBoundingClientRect?.() ?? {};
      for (const url of imageUrls(image)) {
        values.push({ kind, url, posterUrl: kind === "video" ? url : null, alt: image.alt || alt, width: rect.width, height: rect.height });
      }
    }
    for (const video of root.matches?.("video") ? [root] : root.querySelectorAll?.("video") ?? []) {
      if (excludeRoot?.contains?.(video)) continue;
      const rect = video.getBoundingClientRect?.() ?? {};
      const posterUrl = video.poster || video.getAttribute?.("poster") || renderedBackgroundUrl(video);
      const playbackUrl = selectDOMPlayback ? selectDOMPlayback(video, posterUrl) : [
        video.currentSrc, video.src, ...[...(video.querySelectorAll?.("source[src]") ?? [])].map(entry => entry.src),
      ].find(value => /^https:\/\//i.test(value ?? ""));
      values.push({
        kind: "video",
        url: posterUrl,
        posterUrl,
        playbackUrl,
        playbackMode: playbackUrl ? "inline" : "native",
        alt: video.getAttribute?.("aria-label") || alt || "Video preview",
        width: rect.width,
        height: rect.height,
      });
    }
    for (const element of uniqueElements([root, ...(root.querySelectorAll?.("*") ?? [])])) {
      if (excludeRoot?.contains?.(element)) continue;
      const backgroundUrl = renderedBackgroundUrl(element);
      if (!backgroundUrl) continue;
      const rect = element.getBoundingClientRect?.() ?? root.getBoundingClientRect?.() ?? {};
      values.push({ kind, url: backgroundUrl, posterUrl: kind === "video" ? backgroundUrl : null, alt, width: rect.width, height: rect.height });
    }
    return values;
  }

  function imageUrls(image) {
    if (!image) return [];
    const srcsets = [image.srcset, image.getAttribute?.("srcset")].filter(Boolean);
    const srcsetUrls = srcsets.flatMap((srcset) => String(srcset).split(",")
      .map((candidate) => candidate.trim().split(/\s+/)[0])
      .filter(Boolean));
    return [...new Set([
      image.currentSrc,
      image.src,
      image.getAttribute?.("src"),
      image.getAttribute?.("data-src"),
      image.getAttribute?.("data-original"),
      ...srcsetUrls,
    ].filter(Boolean))];
  }

  function renderedBackgroundUrl(element) {
    if (!element) return null;
    try {
      const value = element.style?.backgroundImage || globalThis.getComputedStyle?.(element)?.backgroundImage;
      return capturePolicy.mediaUrlFromCssBackground(value);
    } catch {
      return null;
    }
  }

  function normalizeMedia(source, values) {
    if (Array.isArray(values) && values.diagnostics) return values;
    return capturePolicy.normalizeMediaCandidates(source, Array.isArray(values) ? values : []);
  }

  function recordDiagnostics(target, stage, values) {
    const diagnostics = values?.diagnostics;
    if (!diagnostics || typeof diagnostics !== "object") return;
    target.push(Object.freeze({
      stage,
      candidateCount: Number(diagnostics.candidateCount ?? 0),
      urlPresentCount: Number(diagnostics.urlPresentCount ?? 0),
      urlMissingCount: Number(diagnostics.urlMissingCount ?? 0),
      rejectedHostCount: Number(diagnostics.rejectedHostCount ?? 0),
      rejectedGeometryCount: Number(diagnostics.rejectedGeometryCount ?? 0),
      duplicateCount: Number(diagnostics.duplicateCount ?? 0),
      acceptedCount: Number(diagnostics.acceptedCount ?? 0),
      trustedUnknownGeometryAcceptedCount: Number(diagnostics.trustedUnknownGeometryAcceptedCount ?? 0),
      urlSources: Object.freeze({ ...(diagnostics.urlSources ?? {}) }),
    }));
  }

  function normalizeKinds(values) {
    return [...new Set((Array.isArray(values) ? values : [])
      .map((value) => String(value ?? "").trim().toLowerCase())
      .filter((value) => ["image", "video", "document", "unknown"].includes(value)))];
  }

  function foregroundRequirement(strategy, captureVisibilityMode) {
    const required = captureVisibilityMode === "managed_window" &&
      strategy?.foregroundAfterQuietExhaustion === true;
    return required ? {
      visibilityRequirement: "foreground_window",
      foregroundRequired: true,
    } : {};
  }

  function uniqueElements(values) {
    return [...new Set((Array.isArray(values) ? values : []).filter(Boolean))];
  }

  function result(media, audit) {
    return Object.freeze({
      media: Object.freeze([...media]),
      audit: Object.freeze(mediaPostProcessor.withPlaybackStatus(audit.source, media, audit)),
    });
  }

  function clampInteger(value, minimum, maximum, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
  }

  globalThis.AkuMediaAcquisitionEngine = Object.freeze({
    runtimeRevision,
    policyVersion,
    observe,
    acquire,
    summarize,
  });
})();
