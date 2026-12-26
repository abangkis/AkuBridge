(() => {
  const runtimeRevision = "media-post-processor-v3";
  const capturePolicy = globalThis.AkuBoundedCapturePolicy;
  if (!capturePolicy) throw new Error("AkuBridge bounded-capture policy was not loaded.");

  const defaults = Object.freeze({
    maxCandidates: 128,
    maxMediaPerCandidate: 20,
    ttlMs: 15 * 60 * 1_000,
  });

  function createEvidenceRuntime(options = {}) {
    const source = boundedString(options.source, 40);
    const candidateIdFromContainer = options.candidateIdFromContainer;
    const normalizeCandidateId = options.normalizeCandidateId;
    const normalizeMedia = options.normalizeMedia;
    if (!source || typeof candidateIdFromContainer !== "function" ||
        typeof normalizeCandidateId !== "function" || typeof normalizeMedia !== "function") {
      throw new Error("AkuBridge media evidence runtime requires source-specific identity and media policies.");
    }

    const now = typeof options.now === "function" ? options.now : () => Date.now();
    const maxCandidates = clampInteger(options.maxCandidates, 1, 512, defaults.maxCandidates);
    const maxMediaPerCandidate = clampInteger(
      options.maxMediaPerCandidate,
      1,
      20,
      defaults.maxMediaPerCandidate,
    );
    const ttlMs = clampInteger(options.ttlMs, 1_000, 60 * 60 * 1_000, defaults.ttlMs);
    const entries = new Map();
    const counters = { accepted: 0, rejected: 0, expired: 0, evicted: 0 };

    function ingestStructured(payload) {
      const candidates = Array.isArray(payload) ? payload : payload?.candidates;
      let acceptedCandidateCount = 0;
      for (const candidate of Array.isArray(candidates) ? candidates.slice(0, 24) : []) {
        const candidateId = normalizeCandidateId(candidate?.candidateId);
        if (!candidateId || !Array.isArray(candidate?.media)) {
          counters.rejected += 1;
          continue;
        }
        const media = candidate.media
          .slice(0, maxMediaPerCandidate)
          .map((value) => normalizeMedia(value))
          .filter(Boolean);
        if (media.length === 0) {
          counters.rejected += 1;
          continue;
        }
        put(candidateId, media, candidate.complete === true && media.length === candidate.media.length);
        acceptedCandidateCount += 1;
      }
      return acceptedCandidateCount;
    }

    function put(candidateId, media, complete) {
      purgeExpired();
      const previous = entries.get(candidateId);
      const expiresAtMs = now() + ttlMs;
      const fresh = media.map(value => ({ value: Object.freeze({ ...value }), expiresAtMs }));
      const slots = previous && !complete && options.refreshSubset
        ? options.refreshSubset(previous, fresh) : fresh;
      entries.delete(candidateId);
      entries.set(candidateId, slots.slice(0, maxMediaPerCandidate));
      counters.accepted += 1;
      while (entries.size > maxCandidates) {
        entries.delete(entries.keys().next().value);
        counters.evicted += 1;
      }
    }

    function lookup(candidateId) {
      const normalized = normalizeCandidateId(candidateId);
      if (!normalized) return [];
      purgeExpired();
      const entry = entries.get(normalized);
      if (!entry) return [];
      entries.delete(normalized);
      entries.set(normalized, entry);
      return entry.map(slot => slot.value);
    }

    function lookupContainer(container) {
      return lookup(candidateIdFromContainer(container));
    }

    function purgeExpired() {
      const current = now();
      for (const [candidateId, entry] of entries) {
        if (entry.every(slot => slot.expiresAtMs > current)) continue;
        const live = entry.filter(slot => slot.expiresAtMs > current);
        if (live.length) {
          entries.set(candidateId, live);
          continue;
        }
        entries.delete(candidateId);
        counters.expired += 1;
      }
    }

    function diagnostics() {
      purgeExpired();
      return Object.freeze({
        runtimeRevision,
        source,
        candidateCount: entries.size,
        maxCandidates,
        maxMediaPerCandidate,
        ttlMs,
        ...counters,
      });
    }

    return Object.freeze({
      runtimeRevision,
      ingestStructured,
      lookup,
      lookupContainer,
      diagnostics,
    });
  }

  function process(source, primaryValues, structuredValues) {
    const primary = capturePolicy.normalizeMediaCandidates(source, primaryValues);
    const structured = capturePolicy.normalizeMediaCandidates(source, structuredValues);
    if (structured.length === 0) {
      return Object.freeze({ media: primary, enrichedCount: 0, structuredCount: 0 });
    }

    const pair = globalThis.AkuSourceAdapters?.get?.(source)?.ownership?.mediaPairs;
    const matches = (a, b) => sameMediaAsset(a, b, source);
    const combined = [];
    let enrichedCount = 0;
    // A single video in each partial observation can still refer to different slides.

    // Structured carousel evidence carries the source order. Walk it first and
    // enrich matching DOM media in place so partially rendered neighboring
    // slides cannot move ahead of the actual first slide.
    const pairs = pair ? pair(primary, structured, matches) : legacyPairs(primary, structured, matches);
    for (const [match, structuredValue] of pairs) {
      if (!structuredValue) {
        combined.push(match);
        continue;
      }
      if (!match) {
        combined.push(structuredValue);
        continue;
      }
      if (source === "instagram" && match.playbackMode === "inline" && structuredValue.playbackMode === "native") {
        // A bound poster cannot confer its identity on an unverified DOM stream.
        combined.push(match);
        continue;
      }
      if (source === "x" && match.kind === "video" &&
          (structuredValue.kind !== "video" || capturePolicy.xPlaybackRank(match) > capturePolicy.xPlaybackRank(structuredValue))) {
        combined.push(capturePolicy.withXAlternative(match, structuredValue));
        continue;
      }
      const materiallyEnriched = match.kind !== structuredValue.kind ||
        match.playbackMode !== structuredValue.playbackMode ||
        match.playbackUrl !== structuredValue.playbackUrl ||
        (!match.width && Boolean(structuredValue.width)) ||
        (!match.height && Boolean(structuredValue.height));
      const enriched = source === "x" ? capturePolicy.withXAlternative(structuredValue, match) : structuredValue;
      combined.push({
        ...match,
        ...enriched,
        url: match.posterUrl || match.url || structuredValue.posterUrl || structuredValue.url,
        posterUrl: structuredValue.kind === "video"
          ? match.posterUrl || match.url || structuredValue.posterUrl || structuredValue.url
          : null,
        width: match.width || structuredValue.width,
        height: match.height || structuredValue.height,
      });
      if (materiallyEnriched) enrichedCount += 1;
    }

    const media = capturePolicy.normalizeMediaCandidates(source, combined);
    // Count newly recovered carousel entries as well as upgrades to existing media.
    if (source === "instagram" && primary.length) {
      enrichedCount = Math.min(media.length, enrichedCount + Math.max(0, media.length - primary.length));
    }
    return Object.freeze({ media, enrichedCount, structuredCount: structured.length });
  }

  function withPlaybackStatus(source, media, audit) {
    const strategy = globalThis.AkuSourceAdapters?.get?.(source)?.mediaAcquisition;
    if (typeof strategy?.isComplete === "function") {
      const expectedKinds = audit.expectedKinds ?? [];
      if (!strategy.isComplete(media, { expectedKinds })) {
        return { ...audit, outcome: "unresolved", limitation: "video_stream_not_resolved",
          trace: [...new Set([...(audit.trace ?? []).filter(stage => !stage.endsWith("_complete")), "video_stream_not_resolved"])] };
      }
      if (audit.limitation === "video_stream_not_resolved" && media.some(entry => entry.kind === "video")) {
        return { ...audit, outcome: "recovered", limitation: "",
          trace: (audit.trace ?? []).filter(stage => stage !== "video_stream_not_resolved") };
      }
      return audit;
    }
    if (source !== "x") return audit;
    const videos = media.filter(entry => entry.kind === "video");
    if (videos.some(entry => entry.playbackMode !== "inline" || !entry.playbackUrl)) {
      const trace = (audit.trace ?? []).filter(stage => stage !== "primary_complete");
      return {
        ...audit,
        outcome: "unresolved",
        limitation: "video_stream_not_resolved",
        trace: [...new Set([...trace, "video_stream_not_resolved"])],
      };
    }
    if (audit.outcome === "unresolved" && videos.length > 0) {
      return {
        ...audit,
        outcome: "recovered",
        recoveredCount: Math.max(audit.recoveredCount ?? 0, videos.length),
        method: "primary_hydration",
        acquisitionStage: "hydrated_dom",
        limitation: "",
        trace: [...(audit.trace ?? []).filter(stage => stage !== "video_stream_not_resolved"), "primary_hydration_complete"],
      };
    }
    if (audit.outcome !== "unresolved" && audit.limitation === "video_stream_not_resolved") {
      return {
        ...audit,
        limitation: "",
        trace: (audit.trace ?? []).filter(stage => stage !== "video_stream_not_resolved"),
      };
    }
    return audit;
  }

  function processSnapshots(source, snapshots, lookupStructured, onUpdated) {
    let enrichedBlockCount = 0;
    let structuredBlockCount = 0;
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      for (const block of Array.isArray(snapshot?.blocks) ? snapshot.blocks : []) {
        const structured = typeof lookupStructured === "function"
          ? lookupStructured(block?.platformId)
          : [];
        if (!Array.isArray(structured) || structured.length === 0) continue;
        structuredBlockCount += 1;
        const previousMedia = Array.isArray(block.media) ? block.media : [];
        const allowDeferred = globalThis.AkuSourceAdapters?.get?.(source)?.mediaAcquisition?.allowDeferred;
        if (allowDeferred && !allowDeferred(block, structured)) continue;
        const processed = process(source, previousMedia, structured);
        if (processed.media.length === 0) continue;
        block.media = processed.media;
        if (block.media.some((entry) => entry.kind === "video")) block.contentKind = "video";
        const recoveredCount = processed.enrichedCount > 0
          ? processed.enrichedCount
          : previousMedia.length === 0
            ? processed.media.length
            : 0;
        if (recoveredCount > 0) enrichedBlockCount += 1;
        const previousAudit = block.mediaRecovery && typeof block.mediaRecovery === "object"
          ? block.mediaRecovery
          : {};
        const totalRecovered = (Number(previousAudit.recoveredCount) || 0) + recoveredCount;
        block.mediaRecovery = withPlaybackStatus(source, block.media, {
          ...previousAudit,
          postProcessorVersion: runtimeRevision,
          outcome: recoveredCount > 0 ? "recovered" : previousAudit.outcome,
          recoveredCount: source === "instagram" ? Math.min(block.media.length, totalRecovered) : totalRecovered,
          ...(source === "instagram" && recoveredCount > 0 ? { limitation: "" } : {}),
          method: recoveredCount > 0 ? "structured_deferred" : previousAudit.method,
          acquisitionStage: recoveredCount > 0
            ? "structured_deferred"
            : previousAudit.acquisitionStage,
          trace: [...new Set([
            ...(Array.isArray(previousAudit.trace) ? previousAudit.trace : []),
            "structured_deferred_complete",
          ])],
        });
        onUpdated?.(snapshot, block);
      }
    }
    return Object.freeze({
      requested: true,
      received: true,
      enrichedBlockCount,
      structuredBlockCount,
    });
  }

  function createDeferredInbox(options = {}) {
    const now = typeof options.now === "function" ? options.now : () => Date.now();
    const schedule = typeof options.schedule === "function"
      ? options.schedule
      : (callback, delay) => setTimeout(callback, delay);
    const cancel = typeof options.cancel === "function" ? options.cancel : (timer) => clearTimeout(timer);
    const maxEntries = clampInteger(options.maxEntries, 1, 32, 8);
    const ttlMs = clampInteger(options.ttlMs, 250, 10_000, 2_000);
    const entries = new Map();
    const counters = { delivered: 0, expired: 0, evicted: 0 };

    function wait(requestId, waitMs = ttlMs) {
      const key = deferredRequestId(requestId);
      if (!key) return Promise.resolve(null);
      purgeExpired();
      const existing = entries.get(key);
      if (existing?.payload !== undefined) {
        entries.delete(key);
        return Promise.resolve(existing.payload);
      }
      if (existing?.promise) return existing.promise;
      const boundedWaitMs = clampInteger(waitMs, 50, ttlMs, ttlMs);
      let resolveWait;
      const promise = new Promise((resolve) => { resolveWait = resolve; });
      const entry = {
        expiresAtMs: now() + boundedWaitMs,
        promise,
        resolve: resolveWait,
        timer: null,
      };
      entry.timer = schedule(() => expire(key, entry), boundedWaitMs);
      entries.set(key, entry);
      enforceBound();
      return promise;
    }

    function deliver(requestId, payload) {
      const key = deferredRequestId(requestId);
      if (!key || !payload || typeof payload !== "object") return false;
      purgeExpired();
      const existing = entries.get(key);
      if (existing?.resolve) {
        if (existing.timer !== null) cancel(existing.timer);
        entries.delete(key);
        counters.delivered += 1;
        existing.resolve(payload);
        return true;
      }
      entries.delete(key);
      entries.set(key, { payload, expiresAtMs: now() + ttlMs });
      counters.delivered += 1;
      enforceBound();
      return true;
    }

    function expire(key, expected) {
      if (entries.get(key) !== expected) return;
      entries.delete(key);
      counters.expired += 1;
      expected.resolve?.(null);
    }

    function purgeExpired() {
      const current = now();
      for (const [key, entry] of entries) {
        if (entry.expiresAtMs > current) continue;
        if (entry.timer !== null && entry.timer !== undefined) cancel(entry.timer);
        entries.delete(key);
        counters.expired += 1;
        entry.resolve?.(null);
      }
    }

    function enforceBound() {
      while (entries.size > maxEntries) {
        const key = entries.keys().next().value;
        const entry = entries.get(key);
        if (entry?.timer !== null && entry?.timer !== undefined) cancel(entry.timer);
        entries.delete(key);
        counters.evicted += 1;
        entry?.resolve?.(null);
      }
    }

    function diagnostics() {
      purgeExpired();
      return Object.freeze({ runtimeRevision, entryCount: entries.size, maxEntries, ttlMs, ...counters });
    }

    return Object.freeze({ wait, deliver, diagnostics });
  }

  function deferredRequestId(value) {
    const text = typeof value === "string" ? value.trim() : "";
    return /^[a-z0-9:_-]{1,160}$/i.test(text) ? text : null;
  }

  function legacyPairs(primary, structured, matches) {
    const unused = new Set(primary);
    const pairs = structured.map(item => {
      const found = primary.find(value => unused.has(value) &&
        (value.videoBinding ? value.videoBinding === item.videoBinding : matches(value, item)));
      unused.delete(found);
      return [found, item];
    });
    for (const value of unused) pairs.push([value, undefined]);
    return pairs;
  }

  function sameMediaAsset(left, right, source) {
    const leftURL = left.posterUrl || left.url;
    const rightURL = right.posterUrl || right.url;
    if (leftURL && rightURL && assetIdentity(source, leftURL) === assetIdentity(source, rightURL)) return true;
    // X can render a different thumbnail URL for the same video. The master
    // must also belong to the rendered poster's asset before replacing it.
    return source === "x" && left.kind === "video" && right.kind === "video" &&
      Boolean(capturePolicy.xHlsMasterUrl(leftURL, right.playbackUrl));
  }

  function assetIdentity(source, value) {
    if (source === "x") return capturePolicy.xAssetIdentity(value);
    try {
      const url = new URL(value);
      url.hash = "";
      url.searchParams.sort();
      return url.href;
    } catch {
      return String(value ?? "");
    }
  }

  function boundedString(value, maximum) {
    return typeof value === "string" ? value.trim().slice(0, maximum) : "";
  }

  function clampInteger(value, minimum, maximum, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
  }

  globalThis.AkuMediaPostProcessor = Object.freeze({
    runtimeRevision,
    createEvidenceRuntime,
    createDeferredInbox,
    process,
    processSnapshots,
    withPlaybackStatus,
  });
})();
