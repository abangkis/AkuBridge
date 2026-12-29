(() => {
  if (globalThis.AkuBoundedCapturePolicy?.hasChangedFeedProbe) return;

  // Independent build switches keep the Instagram trial running during LinkedIn rollback.
  const discoveryTrialSource = "instagram";
  const limits = Object.freeze({
    maxScrolls: 6,
    minScrollFraction: 0.5,
    maxScrollFraction: 0.9,
    maxScrollSettleMs: 2_000,
    maxCaptureTimeoutMs: 45_000,
    maxPendingContentTimeoutMs: 5_000,
    maxPendingContentSettleMs: 2_000,
    maxBlocksPerSnapshot: 20,
    maxBlockCharacters: 4_000,
    maxMediaPerBlock: 20,
    maxQualityRetryBudget: 1,
    maxQualityRetrySettleMs: 1_000,
  });

  // Only an already-filtered, offscreen candidate can justify moving the
  // viewport. Successful scrolling is never evidence of capture readiness.
  function canRevealCandidate(sample) {
    return sample?.state === "feed_hydrating" && sample.documentReadyState === "complete" &&
      sample.feedRootPresent === true && sample.loadingIndicator === false && !sample.availability &&
      sample.selectorCandidateCount > 0 && sample.visibleSelectorCandidateCount === 0 &&
      sample.windowVisibleSelectorCandidateCount === 0 && sample.visibleStructuralCandidateCount > 0 &&
      sample.candidateRejections?.visibleRejected === sample.visibleStructuralCandidateCount;
  }

  function readinessScrollDistance(rect, viewport, maxViewports = 2) {
    const height = viewport.bottom - viewport.top;
    if (!(height > 0 && rect.width > 0 && rect.height > 0 && rect.top >= viewport.bottom &&
          rect.right > viewport.left && rect.left < viewport.right)) return 0;
    // Preserve the ordinary landing point whenever the short step is sufficient.
    const limit = maxViewports === 4 ? 4 : 2;
    const offset = rect.top - viewport.top;
    const reach = height - Math.min(rect.height, height / 4);
    const steps = offset <= 2 * height + reach ? 2 : limit;
    const distance = Math.min(steps * height, offset - 24);
    // Do not move at all if the bounded step cannot expose the candidate.
    return Number.isFinite(distance) && distance > 0 &&
      rect.top - distance <= viewport.bottom - Math.min(rect.height, height / 4) ? distance : 0;
  }

  function normalizeCapturePlan(payload = {}) {
    const delivery = payload.adapterDelivery;
    const streaming = ["linkedin", "x", "instagram"].includes(payload.source) && payload.adapterGrant?.version === 2 &&
      payload.adapterGrant.source === payload.source && delivery?.stream === true;
    if (streaming && (!Number.isSafeInteger(delivery.seq) || delivery.seq < 2 ||
        delivery.seq !== payload.acquisitionRound || delivery.final !== false ||
        !Number.isSafeInteger(delivery.expiresAtMs) || !Number.isSafeInteger(delivery.remainingKeys) ||
        !Number.isSafeInteger(payload.adapterGrant.deadlineMs))) {
      throw new Error("Invalid adapter stream delivery.");
    }
    const acquisitionRound = streaming ? delivery.seq : clampInteger(payload.acquisitionRound, 1, 2, 1);
    const continuation = acquisitionRound > 1 ? normalizeContinuation(payload.continuation) : null;
    if (streaming && !continuation) throw new Error("Missing adapter continuation.");
    const sameTabMutationAllowed =
      acquisitionRound === 1 &&
      payload.pendingContentPolicy === "reveal_if_present" &&
      payload.sameTabMutationAllowed === true;
    return Object.freeze({
      source: payload.source,
      scrolls: Math.max(0, clampInteger(payload.scrolls, 0, limits.maxScrolls, 0) -
        (payload.sourceReadiness?.candidateScroll?.reserved === true ? 1 : 0)),
      scrollFraction: clampNumber(
        payload.scrollFraction,
        limits.minScrollFraction,
        limits.maxScrollFraction,
        0.75,
      ),
      scrollSettleMs: clampInteger(
        payload.scrollSettleMs,
        100,
        limits.maxScrollSettleMs,
        900,
      ),
      captureTimeoutMs: clampInteger(
        payload.captureTimeoutMs,
        1_000,
        limits.maxCaptureTimeoutMs,
        limits.maxCaptureTimeoutMs,
      ),
      pendingContentPolicy:
        sameTabMutationAllowed ? "reveal_if_present" : "detect_only",
      sameTabMutationAllowed,
      pendingContentTimeoutMs: clampInteger(
        payload.pendingContentTimeoutMs,
        500,
        limits.maxPendingContentTimeoutMs,
        limits.maxPendingContentTimeoutMs,
      ),
      pendingContentSettleMs: clampInteger(
        payload.pendingContentSettleMs,
        100,
        limits.maxPendingContentSettleMs,
        700,
      ),
      maxBlocksPerSnapshot: clampInteger(
        payload.maxBlocksPerSnapshot,
        1,
        limits.maxBlocksPerSnapshot,
        limits.maxBlocksPerSnapshot,
      ),
      maxBlockCharacters: clampInteger(
        payload.maxBlockCharacters,
        40,
        limits.maxBlockCharacters,
        limits.maxBlockCharacters,
      ),
      qualityRetryBudget: clampInteger(
        payload.qualityRetryBudget,
        0,
        limits.maxQualityRetryBudget,
        0,
      ),
      qualityRetrySettleMs: clampInteger(
        payload.qualityRetrySettleMs,
        100,
        limits.maxQualityRetrySettleMs,
        300,
      ),
      acquisitionRound,
      continuation,
      restoreScroll: true,
    });
  }

  const normalized = value => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  function linkedInIdentity(block) {
    const author = normalized(block.author);
    const text = normalized(block.text);
    const native = block.platformId || block.permalink || "";
    const published = block.presentation?.timestampEstimated ? "" : block.publishedAt || "";
    return {
      native, published, kind: block.contentKind || "",
      fallback: JSON.stringify([author, text]),
      strong: Boolean(author && text.length >= 80),
    };
  }

  function compatiblePosts(a, b) {
    return a.strong && b.strong && a.fallback === b.fallback &&
      (!a.kind || !b.kind || a.kind === b.kind) &&
      (!a.published || !b.published || a.published === b.published);
  }

  // Posts with identical text can be distinct. Count native IDs
  // across commands and keep repeated snapshots available for reconciliation.
  function nativeDeliveryWindow(source, delivery, deadline) {
    function key(value) {
      if (source === "instagram") {
        const shortcode = value?.match(/^instagram:(?:post|p|reel|tv):([\w-]+)$/)?.[1] ??
          value?.match(/^https:\/\/(?:www\.)?instagram\.com\/(?:p|reel|tv)\/([\w-]+)/)?.[1];
        return shortcode ? "instagram:post:" + shortcode : value;
      }
      const id = value?.match(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(?:i\/web|[^/]+)\/status\/(\d+)/)?.[1];
      return id ? "x:status:" + id : value;
    }
    const prior = new Set((delivery.priorIdentities ?? []).map(key));
    const observed = new Set();
    let added = 0;
    return {
      deadline,
      seen: value => prior.has(key(value)) || observed.has(key(value)),
      full: () => added >= delivery.remainingKeys,
      take: blocks => blocks.filter(block => {
        const id = key(block.platformId || block.permalink) || block.evidenceKey ||
          normalized(block.text);
        if (!id || observed.has(id)) return true;
        if (!prior.has(id)) {
          if (added >= delivery.remainingKeys) return false;
          added++;
        }
        observed.add(id);
        return true;
      }),
      get discovered() { return added; },
      get observed() { return observed.size; },
    };
  }

  // The command is bounded to a handful of identities. Keep evidence intact
  // and use the same decision for discovery counts and slot accounting.
  function deliveryWindow(payload) {
    const grant = payload.adapterGrant;
    const delivery = payload.adapterDelivery;
    if (!["linkedin", "x", "instagram"].includes(payload.source) || grant?.version !== 2 || grant.source !== payload.source ||
        !Number.isSafeInteger(delivery?.expiresAtMs) || !Number.isSafeInteger(grant.deadlineMs) ||
        !Number.isSafeInteger(delivery.remainingKeys)) return null;
    if (payload.source !== "linkedin") {
      return nativeDeliveryWindow(payload.source, delivery, Math.min(delivery.expiresAtMs, grant.deadlineMs));
    }
    const prior = new Set(delivery.priorIdentities ?? []);
    const records = [];
    let added = 0;
    let previous = [];
    function admit(block) {
      const id = linkedInIdentity(block);
      if (id.native && records.some(entry => entry.native === id.native)) return true;
      const matches = records.filter(entry => compatiblePosts(entry, id));
      if (!id.native) {
        if (matches.length === 1) return true;
        if (records.some(entry => !entry.native && entry.fallback === id.fallback &&
            entry.kind === id.kind && entry.published === id.published)) return true;
      } else if (matches.length === 1 && !matches[0].native) {
        matches[0].native = id.native;
        return true;
      }
      const aliases = previous.filter(entry => compatiblePosts(entry, id));
      const overlap = aliases.length > 0 && new Set(aliases.map(entry => entry.native).filter(Boolean)).size <= 1 &&
        (!id.native || aliases.every(entry => !entry.native || entry.native === id.native));
      if (!prior.has(id.native) && !overlap) {
        if (added >= delivery.remainingKeys) return false;
        added++;
      }
      records.push(id);
      return true;
    }
    return {
      deadline: Math.min(delivery.expiresAtMs, grant.deadlineMs),
      full: () => added >= delivery.remainingKeys,
      seed: history => { previous = history; },
      take: blocks => blocks.filter(admit),
      get discovered() { return added; },
      get observed() { return records.length; },
    };
  }

  function countNewCandidates(blocks, seen) {
    let count = 0;
    for (const block of blocks) {
      const text = typeof block?.text === "string" ? block.text.replace(/\s+/g, " ").trim() : "";
      const key = block?.platformId?.startsWith("instagram:") ? block.platformId : block?.permalink || text.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      count += 1;
    }
    return count;
  }

  function hasChangedVisibleFeed(beforeFingerprint, afterFingerprint) {
    return (
      typeof beforeFingerprint === "string" &&
      beforeFingerprint.length > 0 &&
      typeof afterFingerprint === "string" &&
      afterFingerprint.length > 0 &&
      beforeFingerprint !== afterFingerprint
    );
  }

  function hasChangedFeedProbe(before, after) {
    if (before.fingerprintByID !== after.fingerprintByID ||
        !hasChangedVisibleFeed(before.feedFingerprint, after.feedFingerprint)) return false;
    if (!before.fingerprintByID) return true;
    // Reordering or losing a card does not establish that another post arrived.
    const previous = new Set(before.feedFingerprint.split("|"));
    return after.feedFingerprint.split("|").some(id => id && !previous.has(id));
  }

  function platformIdFromCandidates(source, values) {
    const adapter = globalThis.AkuSourceAdapters?.get?.(source);
    if (typeof adapter?.platformIdFromCandidates === "function") {
      return adapter.platformIdFromCandidates(values) ?? null;
    }
    for (const value of Array.isArray(values) ? values : []) {
      const candidate = typeof value === "string" ? value : "";
      if (!candidate) continue;
    }
    return null;
  }

  function normalizeMediaCandidates(source, values, { observations = false } = {}) {
    const seen = new Map();
    const media = [];
    const diagnostics = {
      candidateCount: 0,
      urlPresentCount: 0,
      urlMissingCount: 0,
      rejectedHostCount: 0,
      rejectedGeometryCount: 0,
      duplicateCount: 0,
      acceptedCount: 0,
      trustedUnknownGeometryAcceptedCount: 0,
      urlSources: {},
    };
    for (const value of Array.isArray(values) ? values : []) {
      if (!value || typeof value !== "object") continue;
      diagnostics.candidateCount += 1;
      const rawURL = value.posterUrl || value.url;
      if (rawURL) diagnostics.urlPresentCount += 1;
      else diagnostics.urlMissingCount += 1;
      const urlSource = typeof value.urlSource === "string" && value.urlSource.trim()
        ? value.urlSource.trim().slice(0, 40)
        : "unknown";
      diagnostics.urlSources[urlSource] = (diagnostics.urlSources[urlSource] ?? 0) + 1;
      const kind = value.kind === "video" || value.kind === "video_poster" ? "video" : "image";
      const url = safeMediaUrl(source, rawURL);
      if (!url) {
        if (rawURL) diagnostics.rejectedHostCount += 1;
        continue;
      }
      const playbackUrl = kind === "video" ? safeMediaUrl(source, value.playbackUrl) : null;
      const inlineUrl = source === "x" && playbackUrl
        ? xPlaybackUrl(url, playbackUrl)
        : playbackUrl;
      const width = clampInteger(Math.round(value.width), 0, 8_192, 0);
      const height = clampInteger(Math.round(value.height), 0, 8_192, 0);
      const unknownGeometry = width === 0 && height === 0;
      const trustedUnknownGeometry = globalThis.AkuSourceAdapters?.get?.(source)
        ?.mediaAcquisition?.allowTrustedUnknownGeometry === true &&
        value.trustedMediaRoot === true && unknownGeometry;
      if ((width < 180 || height < 90) && !trustedUnknownGeometry) {
        diagnostics.rejectedGeometryCount += 1;
        continue;
      }
      if (trustedUnknownGeometry) diagnostics.trustedUnknownGeometryAcceptedCount += 1;
      const binding = source === "instagram" && kind === "video" && typeof value.videoBinding === "string"
        && /^ig1:[A-Za-z0-9_-]{3,80}(?::[1-9]\d{0,29}){3}$/.test(value.videoBinding) ? value.videoBinding : "";
      const identity = binding || mediaIdentity(source, url);
      const previous = seen.get(identity);
      let candidate = createMediaCandidate(value, kind, url, inlineUrl, width, height, binding);
      if (source === "x") candidate = withXAlternative(candidate, value);
      if (previous) {
        diagnostics.duplicateCount += 1;
        const prior = media[previous.index];
        const playbackPriority = playbackRank(source, candidate) - playbackRank(source, prior);
        if (playbackPriority ? playbackPriority > 0 : preferMediaCandidate(value, previous.input, url, previous.url)) {
          media[previous.index] = source === "x" ? withXAlternative(candidate, prior) : candidate;
          seen.set(identity, { ...previous, input: value, url });
        } else if (source === "x") {
          media[previous.index] = withXAlternative(prior, candidate);
        }
        continue;
      }
      seen.set(identity, { index: media.length, input: value, url });
      media.push(candidate);
      if (media.length >= limits.maxMediaPerBlock) break;
    }
    diagnostics.acceptedCount = media.length;
    diagnostics.urlSources = Object.freeze({ ...diagnostics.urlSources });
    Object.defineProperty(media, "diagnostics", {
      value: Object.freeze(diagnostics),
      enumerable: false,
      configurable: false,
      writable: false,
    });
    if (observations) Object.defineProperty(media, "observations", {
      value: Object.freeze(media.map((item) =>
        Object.freeze({ ...seen.get(item.videoBinding || mediaIdentity(source, item.url)).input.domObservation }))),
      enumerable: false,
    });
    return Object.freeze(media);
  }

  // Both X consumers use this collector. Source selectors stay in the adapter;
  // this function observes the supplied DOM scope without mutating it.
  function extractXDOMMedia(container, adapter, { excludeRoot = null } = {}) {
    const rendering = adapter.mediaRendering ?? {};
    const candidates = [];
    const maxCandidates = 128;
    let bounded = false;
    let entries;
    const query = (root, selector) => {
      const matches = selector ? [...(root.querySelectorAll?.(selector) ?? [])] : [];
      if (matches.length > maxCandidates) bounded = true;
      return matches.slice(0, maxCandidates);
    };
    const owns = (element) => !excludeRoot?.contains?.(element);
    const rect = (element) => element?.getBoundingClientRect?.() ?? {};
    const mediaURL = (value) => {
      if (typeof value !== "string" || value.length > 2048) return null;
      try {
        const url = new URL(value, globalThis.location?.href);
        if (url.protocol !== "https:" || url.username || url.password || url.port ||
            !(adapter.mediaHosts ?? []).includes(url.hostname) ||
            url.hostname === "pbs.twimg.com" && url.pathname.startsWith("/profile_images/")) return null;
        url.hash = "";
        return url.href;
      } catch { return null; }
    };
    const background = (element) => mediaUrlFromCssBackground(element?.style?.backgroundImage ||
      globalThis.getComputedStyle?.(element)?.backgroundImage);
    const add = (candidate) => {
      if (candidates.length >= maxCandidates) { bounded = true; return; }
      const url = mediaURL(candidate.url);
      if (!url) return;
      candidates.push({ ...candidate, url, posterUrl: candidate.kind === "video" ? url : undefined });
    };
    for (const image of query(container, adapter.imageSelector ?? "img")) {
      if (!owns(image) || adapter.shouldSkipImage?.(image)) continue;
      const box = rect(image);
      const trusted = rendering.trustedRootSelector ? image.closest?.(rendering.trustedRootSelector) : null;
      const trustedBox = rect(trusted);
      const videoRoot = rendering.videoRootSelector ? image.closest?.(rendering.videoRootSelector) : null;
      const srcsets = [image.srcset, image.getAttribute?.("srcset")].filter(Boolean)
        .flatMap((value) => String(value).split(",").map((part) => part.trim().split(/\s+/)[0]));
      const urls = [
        ["current_src", image.currentSrc], ["src_property", image.src],
        ["src_attribute", image.getAttribute?.("src")],
        ...srcsets.map((value) => ["srcset", value]),
        ["data_src", image.getAttribute?.("data-src")],
        ["data_original", image.getAttribute?.("data-original")],
      ];
      const selected = urls.find(([, value]) => mediaURL(value));
      const decodedURL = mediaURL(image.currentSrc || image.src || image.getAttribute?.("src"));
      const kind = videoRoot || rendering.embeddedVideoPattern?.test(image.alt || "") ? "video" : "image";
      add({ kind, url: selected?.[1], posterUrl: kind === "video" ? selected?.[1] : undefined,
        playbackMode: kind === "video" ? "native" : undefined, alt: image.alt || "",
        width: box.width || image.naturalWidth || trustedBox.width,
        height: box.height || image.naturalHeight || trustedBox.height,
        trustedMediaRoot: Boolean(trusted), urlSource: selected?.[0] ?? "missing",
        domObservation: { loaded: Boolean(decodedURL && decodedURL === mediaURL(selected?.[1])) &&
          image.complete === true && image.naturalWidth > 0 && image.naturalHeight > 0,
          loadedMeaning: "image_decoded", urlSource: selected?.[0] ?? "missing" },
      });
    }
    for (const video of query(container, "video")) {
      if (!owns(video)) continue;
      const box = rect(video);
      const poster = [video.poster, video.getAttribute?.("poster"),
        ...[video, ...query(video, "*")].filter(owns).map(background)].find(mediaURL);
      const sources = [video.currentSrc, video.src, ...query(video, "source[src]").filter(owns).map((element) => element.src)];
      const { direct, alternate } = xDOMPlayback(poster, sources);
      const urlSource = video.poster || video.getAttribute?.("poster") ? "poster" : "css_background";
      add({ kind: "video", url: poster, posterUrl: poster, playbackUrl: direct,
        playbackMode: direct ? "inline" : "native", alt: video.getAttribute?.("aria-label") || "Video preview",
        ...(alternate ? { playbackAlternatives: [alternate] } : {}),
        width: box.width || video.videoWidth, height: box.height || video.videoHeight,
        trustedMediaRoot: rendering.trustedVideo === true, urlSource,
        domObservation: { loaded: video.readyState > 0, loadedMeaning: "video_metadata_ready", urlSource,
          readyState: video.readyState, paused: video.paused, currentTime: video.currentTime,
          duration: Number.isFinite(video.duration) ? video.duration : null,
          sourceKind: video.currentSrc?.startsWith("blob:") ? "blob" : video.currentSrc ? "direct" : "unset" },
      });
    }
    for (const group of rendering.backgroundGroups ?? []) {
      for (const element of query(container, group.selector)) {
        if (!owns(element)) continue;
        const box = rect(element);
        const url = background(element);
        add({ kind: group.kind, url, posterUrl: group.kind === "video" ? url : undefined,
          playbackMode: group.kind === "video" ? "native" : undefined,
          alt: (group.closestSelector ? element.closest?.(group.closestSelector) : element)?.getAttribute?.("aria-label") || group.fallbackAlt,
          width: box.width, height: box.height, trustedMediaRoot: true, urlSource: "css_background",
          domObservation: { loaded: false, loadedMeaning: "css_background_observed", urlSource: "css_background" },
        });
      }
    }
    for (const candidate of candidates) {
      if (candidate.kind !== "video") continue;
      entries ??= globalThis.performance?.getEntriesByType?.("resource") || [];
      const playback = xPlaybackUrl(candidate.posterUrl, candidate.playbackUrl, entries);
      if (playback && isXMP4(playback) && !candidate.playbackAlternatives) {
        const master = findXHlsMasterUrl(candidate.posterUrl, entries);
        if (master) candidate.playbackAlternatives = [master];
      }
      candidate.playbackUrl = playback;
      candidate.playbackMode = playback ? "inline" : "native";
    }
    const media = normalizeMediaCandidates("x", candidates, { observations: true });
    return { media, observations: media.observations, bounded };
  }

  function xDOMPlayback(poster, sources) {
    // A child can replace an unsupported current source only with positive
    // family and asset proof. A generic image cannot identify a variant.
    if (!xAssetIdentity(poster).startsWith("x-video:")) {
      return { direct: sources.find(value => /^https:\/\//i.test(value ?? "")) };
    }
    let progressive, master;
    for (const value of sources) {
      const admitted = xPlaybackUrl(poster, value);
      if (!admitted) continue;
      if (isXMP4(admitted)) progressive ??= admitted;
      else master ??= admitted;
      if (progressive && master) break;
    }
    return { direct: progressive || master, alternate: progressive && master };
  }

  function isXMP4(value) {
    const url = new URL(value);
    return url.origin === "https://video.twimg.com" && !url.username && !url.password &&
      /^\/(?:amplify_video|ext_tw_video|tweet_video)\/.+\.mp4$/i.test(url.pathname);
  }

  function xHlsMasterUrl(poster, playback) {
    const posterURL = xVideoCDNUrl(poster, "https://pbs.twimg.com");
    const playlist = xVideoCDNUrl(playback, "https://video.twimg.com");
    const owner = /^\/(amplify_video|ext_tw_video|tweet_video)_thumb\/(\d{1,30})\//.exec(posterURL?.pathname ?? "");
    const master = /^\/(amplify_video|ext_tw_video|tweet_video)\/(\d{1,30})\/(?:pu\/)?pl\/[\w.-]+\.m3u8$/.exec(playlist?.pathname ?? "");
    return owner && master && owner[1] === master[1] && owner[2] === master[2] ? playlist.href : null;
  }

  function xVideoCDNUrl(value, origin) {
    if (typeof value !== "string" || value.length > 2048) return null;
    try {
      const url = new URL(value);
      if (url.origin !== origin || url.username || url.password || /%2f|%5c/i.test(url.pathname)) return null;
      url.hash = "";
      return url;
    } catch {
      return null;
    }
  }

  function findXHlsMasterUrl(poster, entries) {
    for (let index = entries.length - 1; index >= Math.max(0, entries.length - 250); index--) {
      const { name, responseStatus } = entries[index];
      if (!name?.startsWith("https://video.twimg.com/") || !/\.m3u8(?:[?#]|$)/.test(name) ||
          responseStatus > 0 && responseStatus !== 304 && (responseStatus < 200 || responseStatus >= 300)) continue;
      const playlist = xHlsMasterUrl(poster, name);
      if (playlist) return playlist;
    }
    return null;
  }

  // The caller supplies media from an owned DOM scope. Only an asset-bound
  // master playlist may enrich that poster; a progressive DOM URL wins.
  function xPlaybackUrl(poster, directPlayback, entries = []) {
    if (!xVideoCDNUrl(poster, "https://pbs.twimg.com")) return null;
    const direct = xVideoCDNUrl(directPlayback, "https://video.twimg.com");
    if (direct && isXMP4(direct.href)) {
      // A generic poster has no encoded video ID. Its owning media entity
      // must still be checked by the source resolver.
      const identity = xAssetIdentity(poster);
      if (!identity.startsWith("x-video:")) return direct.href;
      const [, family, id] = identity.split(":");
      const matches = family === "tweet_video"
        ? direct.pathname === "/tweet_video/" + id + ".mp4"
        : direct.pathname.startsWith("/" + family + "/" + id + "/");
      if (matches) return direct.href;
    }
    return xHlsMasterUrl(poster, directPlayback) || findXHlsMasterUrl(poster, entries);
  }

  function playbackRank(source, media) {
    if (source === "x") return xPlaybackRank(media);
    if (media.kind !== "video" || media.playbackMode !== "inline" || !media.playbackUrl) return 0;
    const strategy = globalThis.AkuSourceAdapters?.get?.(source)?.mediaAcquisition;
    if (strategy?.isComplete) return strategy.isComplete([media]) ? 1 : 0;
    return source === "instagram" && /\.mp4$/i.test(new URL(media.playbackUrl).pathname) ? 1 : 0;
  }

  // Retain at most one admitted master for a progressive video. Never
  // copy the other entry's poster, role or ownership into the winning slot.
  function withXAlternative(primary, other) {
    const mp4 = xVideoCDNUrl(primary.playbackUrl, "https://video.twimg.com");
    if (primary.kind !== "video" || primary.playbackMode !== "inline" || !mp4 || !isXMP4(mp4.href)) return primary;
    const poster = primary.posterUrl || primary.url;
    const alternate = item => Array.isArray(item?.playbackAlternatives) ? item.playbackAlternatives[0] : null;
    for (const url of [alternate(primary), other?.playbackUrl, alternate(other)]) {
      const master = xHlsMasterUrl(poster, url);
      if (master) return Object.freeze({ ...primary, playbackAlternatives: Object.freeze([master]) });
    }
    return primary;
  }

  function xPlaybackRank(media) {
    if (media.kind !== "video" || media.playbackMode !== "inline") return 0;
    const playback = safeMediaUrl("x", media.playbackUrl);
    if (!playback) return 0;
    if (isXMP4(playback)) return 2;
    return xHlsMasterUrl(media.posterUrl || media.url, playback) ? 1 : 0;
  }

  function createMediaCandidate(value, kind, url, playbackUrl, width, height, binding) {
    return Object.freeze({
      ...(binding ? { videoBinding: binding } : {}),
      kind,
      url,
      posterUrl: kind === "video" ? url : null,
      playbackUrl,
      playbackMode: kind === "video" && playbackUrl && value.playbackMode !== "native"
        ? "inline"
        : kind === "video"
          ? "native"
          : null,
      alt: typeof value.alt === "string" ? value.alt.trim().slice(0, 300) : "",
      width,
      height,
    });
  }

  function mediaIdentity(source, url) {
    // A poster identifies the rendered media item. Playback is enrichment for
    // that item and must not turn the same poster into a second carousel slot.
    return assetIdentity(source, url);
  }

  function assetIdentity(source, value) {
    if (source === "x") return xAssetIdentity(value);
    if (typeof value !== "string") return "";
    try {
      const url = new URL(value);
      url.hash = "";
      url.searchParams.sort();
      return url.href;
    } catch {
      return String(value ?? "");
    }
  }

  // X serves the same pbs.twimg.com media entity both as `/ID.jpg` from its
  // response payload and as `/ID?format=jpg&name=small` in the hydrated DOM.
  // Keep those presentation URLs intact, but use one stable identity for all
  // size/format variants of a `/media/` entity.
  function xAssetIdentity(value) {
    if (typeof value !== "string") return "";
    // X returns a filename in structured data and a format query in the DOM.
    // Scope the key to the CDN, video family and asset, never the whole post.
    const poster = xVideoCDNUrl(value, "https://pbs.twimg.com");
    const video = /^\/(amplify_video|ext_tw_video)_thumb\/(\d{1,30})\//.exec(poster?.pathname ?? "");
    if (video) return `x-video:${video[1]}:${video[2]}`;
    const tweet = /^\/tweet_video_thumb\/([\w-]+)(?:\.(?:jpe?g|png|webp))?$/i.exec(poster?.pathname ?? "");
    if (tweet) return "x-video:tweet_video:" + tweet[1];
    try {
      const url = new URL(value);
      url.hash = "";
      if (url.hostname.toLowerCase() === "pbs.twimg.com") {
        if (/^\/media\//i.test(url.pathname)) {
          url.pathname = url.pathname.replace(/\.(?:jpe?g|png|gif|webp|avif)$/i, "");
          url.searchParams.delete("format");
        }
        url.searchParams.delete("name");
      }
      url.searchParams.sort();
      return url.href;
    } catch {
      return String(value ?? "");
    }
  }

  function preferMediaCandidate(candidate, previous, candidateURL, previousURL) {
    const candidateArea = mediaDimensionScore(candidate);
    const previousArea = mediaDimensionScore(previous);
    if (candidateArea !== previousArea) return candidateArea > previousArea;
    const candidateSource = mediaSourceRank(candidate);
    const previousSource = mediaSourceRank(previous);
    if (candidateSource !== previousSource) return candidateSource > previousSource;
    const candidateVariant = mediaVariantRank(candidateURL);
    const previousVariant = mediaVariantRank(previousURL);
    if (candidateVariant !== previousVariant) return candidateVariant > previousVariant;
    return String(candidateURL).length < String(previousURL).length;
  }

  function mediaDimensionScore(value) {
    const width = Number(value?.width) || 0;
    const height = Number(value?.height) || 0;
    return width * height;
  }

  function mediaSourceRank(value) {
    const source = String(value?.urlSource || value?.provenance || "").toLowerCase();
    return {
      x_response_graphql: 50,
      main_structured_state: 40,
      current_src: 30,
      src_property: 25,
      src_attribute: 20,
      observed_dom: 15,
      css_background: 10,
    }[source] || 0;
  }

  function mediaVariantRank(value) {
    try {
      const url = new URL(value);
      const name = (url.searchParams.get("name") || "").toLowerCase();
      return {
        orig: 50,
        original: 50,
        large: 40,
        medium: 30,
        small: 20,
      }[name] || (name ? 10 : 35);
    } catch {
      return 0;
    }
  }

  function safeMediaUrl(source, value) {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:") return null;
      const host = url.hostname.toLowerCase();
      const hosts = globalThis.AkuSourceAdapters?.get?.(source)?.mediaHosts ?? [];
      if (!hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) return null;
      url.hash = "";
      return url.href;
    } catch {
      return null;
    }
  }

  function mediaUrlFromCssBackground(value) {
    if (typeof value !== "string" || value === "none") return null;
    const match = value.match(/url\((?:["']?)(https:\/\/[^"')]+)(?:["']?)\)/i);
    return match?.[1] ?? null;
  }

  function normalizeContinuation(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const anchorKeys = Array.isArray(value.anchorKeys)
      ? value.anchorKeys
          .filter((key) => typeof key === "string")
          .map((key) => key.trim().slice(0, 500))
          .filter(Boolean)
          .slice(0, 3)
      : [];
    if (!Number.isFinite(value.startScrollY) || value.startScrollY < 0 || anchorKeys.length === 0) {
      return null;
    }
    return Object.freeze({
      startScrollY: Math.trunc(value.startScrollY),
      anchorKeys: Object.freeze(anchorKeys),
      settleMs: clampInteger(value.settleMs, 100, limits.maxScrollSettleMs, 900),
    });
  }

  function clampInteger(value, minimum, maximum, fallback) {
    return Number.isInteger(value) ? Math.max(minimum, Math.min(maximum, value)) : fallback;
  }

  function clampNumber(value, minimum, maximum, fallback) {
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(minimum, Math.min(maximum, value))
      : fallback;
  }

  globalThis.AkuBoundedCapturePolicy = Object.freeze({
    discoveryTrialSource,
    instagramScrollRecovery: true,
    instagramInternalScroll: true,
    linkedInRepeatedFrontier: true,
    xUnseenAhead: true,
    limits,
    canRevealCandidate,
    readinessScrollDistance,
    normalizeCapturePlan,
    linkedInIdentity,
    compatiblePosts,
    deliveryWindow,
    countNewCandidates,
    hasChangedVisibleFeed,
    hasChangedFeedProbe,
    platformIdFromCandidates,
    normalizeMediaCandidates,
    xAssetIdentity,
    extractXDOMMedia,
    xHlsMasterUrl,
    findXHlsMasterUrl,
    xPlaybackUrl,
    xPlaybackRank,
    withXAlternative,
    mediaUrlFromCssBackground,
  });
})();
