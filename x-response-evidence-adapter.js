// The installer is self-contained for MAIN at document_start. Chrome can skip
// a file in one world when the same path was already injected in another.
// Raw GraphQL responses never cross the world boundary.
function installXResponseEvidenceAdapterInMainWorld(configuration = {}) {
  const RUNTIME_REVISION = "x-response-evidence-v2";
  const EVIDENCE_EVENT = "AKU_X_RESPONSE_MEDIA_EVIDENCE";
  const READY_EVENT = "AKU_X_RESPONSE_EVIDENCE_READY";
  const GLOBAL_KEY = "__akuXResponseEvidenceAdapterV2";
  const MAX_MEDIA_PER_CANDIDATE = 4;
  const maxBodyBytes = clamp(configuration.maxBodyBytes, 16_384, 4_194_304, 2_097_152);
  const maxTraversalNodes = clamp(configuration.maxTraversalNodes, 100, 20_000, 5_000);
  // A HomeTimeline module's item.content.tweet_results.result is at depth 14.
  // TweetWithVisibilityResults adds one more level before the owning Tweet.
  const maxDepth = clamp(configuration.maxDepth, 3, 20, 15);
  const maxProperties = clamp(configuration.maxProperties, 8, 200, 100);
  const maxCandidatesPerResponse = clamp(configuration.maxCandidatesPerResponse, 1, 24, 24);
  const maxCandidatesPerPayload = Math.max(
    maxCandidatesPerResponse,
    clamp(configuration.maxCandidatesPerPayload, 1, 128, 96),
  );
  const maxCachedCandidates = clamp(configuration.maxCachedCandidates, 1, 128, 64);
  let pageLocation = null;
  let pageHref = "";
  try {
    pageLocation = globalThis.location;
    pageHref = String(pageLocation?.href ?? "");
  } catch {
    // A document without readable location state is outside the adapter contract.
  }

  const existing = dataProperty(globalThis, GLOBAL_KEY);
  if (existing?.runtimeRevision === RUNTIME_REVISION) return existing;

  if (!isExactXPage(pageLocation)) {
    return Object.freeze({ runtimeRevision: RUNTIME_REVISION, installed: false });
  }

  const originalFetch = typeof globalThis.fetch === "function" ? globalThis.fetch : null;
  const xhrPrototype = globalThis.XMLHttpRequest?.prototype;
  const originalXHROpen = typeof xhrPrototype?.open === "function" ? xhrPrototype.open : null;
  const originalXHRSend = typeof xhrPrototype?.send === "function" ? xhrPrototype.send : null;
  const originalXHRAddEventListener = typeof xhrPrototype?.addEventListener === "function"
    ? xhrPrototype.addEventListener
    : null;
  const originalResponseClone = globalThis.Response?.prototype?.clone;
  const originalResponseText = globalThis.Response?.prototype?.text;
  const responseURLGetter = ownGetter(globalThis.Response?.prototype, "url");
  const responseStatusGetter = ownGetter(globalThis.Response?.prototype, "status");
  const responseHeadersGetter = ownGetter(globalThis.Response?.prototype, "headers");
  const responseBodyGetter = ownGetter(globalThis.Response?.prototype, "body");
  const originalHeadersGet = globalThis.Headers?.prototype?.get;
  const originalStreamGetReader = globalThis.ReadableStream?.prototype?.getReader;
  const originalReaderRead = globalThis.ReadableStreamDefaultReader?.prototype?.read;
  const originalReaderCancel = globalThis.ReadableStreamDefaultReader?.prototype?.cancel;
  const windowObject = globalThis.window;
  const nativeAddEventListener = globalThis.addEventListener;
  const nativeRemoveEventListener = globalThis.removeEventListener;
  const nativePostMessage = windowObject?.postMessage;
  const xhrMetadata = new WeakMap();
  const cache = new Map();
  const diagnostic = createResponseDiagnostics();
  let stopped = false;

  function emit(candidates, diagnostics = {}) {
    if (stopped || typeof nativePostMessage !== "function") return;
    const safeCandidates = sanitizeCandidateBatch(candidates, maxCandidatesPerResponse);
    const message = Object.freeze({
      type: EVIDENCE_EVENT,
      runtimeRevision: RUNTIME_REVISION,
      candidates: safeCandidates,
      diagnostics: diagnostic.snapshot({
        fetchHookActive: Boolean(originalFetch && globalThis.fetch === wrappedFetch),
        xhrHookActive: Boolean(originalXHROpen && originalXHRSend && originalXHRAddEventListener &&
          xhrPrototype.open === wrappedXHROpen && xhrPrototype.send === wrappedXHRSend),
        candidates: safeCandidates,
        traversal: diagnostics,
        maxTraversalNodes,
      }),
    });
    try {
      nativePostMessage.call(windowObject, message, "https://x.com");
    } catch {
      // Evidence is optional; capture must continue if the cross-world event cannot be sent.
    }
  }

  function retainAndEmit(candidates, diagnostics) {
    const safeCandidates = sanitizeCandidateBatch(candidates, maxCandidatesPerPayload);
    const updates = safeCandidates.map(candidate => {
      const { candidateId, media } = candidate;
      const cached = cache.get(candidateId);
      // Missing fields are common in partial responses. Quarantine a disputed
      // binding until eviction, without invalidating the other independent fields.
      const replyConflict = cached?.replyConflict ||
        Boolean(cached?.replyToId && candidate.replyToId && cached.replyToId !== candidate.replyToId);
      const avatarConflict = cached?.avatarConflict ||
        Boolean(cached?.avatarKey && candidate.avatarKey && cached.avatarKey !== candidate.avatarKey);
      const replyToId = replyConflict ? null : candidate.replyToId ?? cached?.replyToId;
      const avatarUrl = avatarConflict ? null : candidate.avatarUrl ?? cached?.avatarUrl;
      const avatarKey = avatarConflict ? null : candidate.avatarKey ??
        (avatarUrl === cached?.avatarUrl ? cached?.avatarKey : null);
      cache.delete(candidateId);
      cache.set(candidateId, {
        candidateId, media: sanitizeMedia([...media, ...(cached?.media ?? [])]),
        replyToId, avatarUrl, avatarKey, replyConflict, avatarConflict,
      });
      // Keep live delivery incremental. emit() also allowlists fields on replay.
      if (!replyConflict && !avatarConflict) return candidate;
      return { ...candidate, replyToId: replyConflict ? null : candidate.replyToId,
        avatarUrl: avatarConflict ? null : candidate.avatarUrl };
    });
    while (cache.size > maxCachedCandidates) cache.delete(cache.keys().next().value);
    if (updates.length === 0) {
      emit([], diagnostics);
      return;
    }
    for (let offset = 0; offset < updates.length; offset += maxCandidatesPerResponse) {
      emit(updates.slice(offset, offset + maxCandidatesPerResponse), diagnostics);
    }
  }

  function replay() {
    const values = [...cache.values()];
    if (!values.length) emit([]);
    for (let offset = 0; offset < values.length; offset += maxCandidatesPerResponse) {
      emit(values.slice(offset, offset + maxCandidatesPerResponse));
    }
  }

  function inspectPayload(payload) {
    try {
      const result = extractCandidates(payload);
      diagnostic.note("parsedResponseCount");
      retainAndEmit(result.candidates, result.diagnostics);
    } catch {
      // Malformed or hostile response objects are ignored.
      diagnostic.note("rejectedResponseCount");
      emit([]);
    }
  }

  async function inspectFetchResponse(response) {
    try {
      const url = responseURLGetter?.call(response) || dataProperty(response, "url");
      const status = responseStatusGetter?.call(response);
      if (!observeGraphQLResponse(url, status)) return;
      const headers = responseHeadersGetter?.call(response);
      const contentType = typeof originalHeadersGet === "function"
        ? originalHeadersGet.call(headers, "content-type")
        : null;
      if (typeof contentType !== "string" || !/(?:^|[+/])json(?:;|$)/i.test(contentType)) {
        diagnostic.note("rejectedResponseCount");
        emit([]);
        return;
      }
      const contentLength = typeof originalHeadersGet === "function"
        ? Number(originalHeadersGet.call(headers, "content-length"))
        : 0;
      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        diagnostic.note("rejectedResponseCount");
        emit([]);
        return;
      }
      if (typeof originalResponseClone !== "function") {
        diagnostic.note("rejectedResponseCount");
        emit([]);
        return;
      }
      const clone = originalResponseClone.call(response);
      const text = await readBoundedResponseText(clone);
      if (text === null) {
        diagnostic.note("rejectedResponseCount");
        emit([]);
        return;
      }
      inspectPayload(JSON.parse(text));
    } catch {
      // Reading the clone must never affect the page's response.
      diagnostic.note("rejectedResponseCount");
      emit([]);
    }
  }

  async function readBoundedResponseText(response) {
    try {
      const body = responseBodyGetter?.call(response);
      if (body && typeof originalStreamGetReader === "function" && typeof originalReaderRead === "function") {
        const reader = originalStreamGetReader.call(body);
        const chunks = [];
        let total = 0;
        while (true) {
          const state = await originalReaderRead.call(reader);
          if (state?.done) break;
          const chunk = state?.value;
          if (!(chunk instanceof Uint8Array)) return null;
          total += chunk.byteLength;
          if (total > maxBodyBytes) {
            try {
              const cancellation = originalReaderCancel?.call(reader);
              cancellation?.catch?.(() => undefined);
            } catch { /* ignore */ }
            return null;
          }
          chunks.push(chunk);
        }
        const joined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          joined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(joined);
      }
      if (typeof originalResponseText !== "function") return null;
      const text = await originalResponseText.call(response);
      return typeof text === "string" && new TextEncoder().encode(text).byteLength <= maxBodyBytes
        ? text
        : null;
    } catch {
      return null;
    }
  }

  function wrappedFetch(...args) {
    const result = originalFetch.apply(this, args);
    Promise.resolve(result).then(inspectFetchResponse).catch(() => undefined);
    return result;
  }

  function wrappedXHROpen(...args) {
    try {
      xhrMetadata.set(this, Boolean(graphqlPath(args[1])));
    } catch {
      // Metadata is optional and must not change native open behavior.
    }
    return originalXHROpen.apply(this, args);
  }

  function wrappedXHRSend(...args) {
    const xhr = this;
    if (xhrMetadata.get(xhr) && typeof originalXHRAddEventListener === "function") {
      try {
        originalXHRAddEventListener.call(xhr, "loadend", () => {
          try {
            if (!observeGraphQLResponse(xhr.responseURL, Number(xhr.status))) return;
            const responseType = String(xhr.responseType ?? "");
            if (responseType === "json") {
              inspectPayload(xhr.response);
              return;
            }
            if (responseType !== "" && responseType !== "text") {
              diagnostic.note("rejectedResponseCount");
              emit([]);
              return;
            }
            const text = xhr.responseText;
            if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > maxBodyBytes) {
              diagnostic.note("rejectedResponseCount");
              emit([]);
              return;
            }
            inspectPayload(JSON.parse(text));
          } catch {
            // XHR access can throw for invalid states or unusual response types.
            diagnostic.note("rejectedResponseCount");
            emit([]);
          }
        }, { once: true });
      } catch {
        // Listener attachment is failure-soft.
      }
    }
    return originalXHRSend.apply(xhr, args);
  }

  function extractCandidates(root) {
    const queue = [{ value: root, depth: 0 }];
    const seen = new Set();
    const candidates = [];
    const candidateIds = new Set();
    let traversedNodeCount = 0;
    let bounded = false;
    while (queue.length > 0) {
      if (traversedNodeCount >= maxTraversalNodes || candidates.length >= maxCandidatesPerPayload) {
        bounded = queue.length > 0;
        break;
      }
      const current = queue.shift();
      const value = current?.value;
      if (!isObject(value) || seen.has(value)) continue;
      seen.add(value);
      traversedNodeCount += 1;
      const tweetId = explicitTweetId(value);
      if (tweetId && !candidateIds.has(tweetId)) {
        const media = mediaForTweet(value, tweetId);
        const avatar = avatarForTweet(value);
        const avatarUrl = avatar?.url ?? null;
        const replyToId = [
          dataProperty(dataProperty(value, "reply_to_results"), "rest_id"),
          dataProperty(dataProperty(value, "legacy"), "in_reply_to_status_id_str"),
        ].find(id => typeof id === "string" && /^\d{5,30}$/.test(id) && id !== tweetId);
        if (media.length > 0 || avatarUrl || replyToId) {
          candidateIds.add(tweetId);
          candidates.push(Object.freeze({
            candidateId: `x:status:${tweetId}`,
            media,
            ...(replyToId ? { replyToId } : {}),
            ...(avatarUrl ? { avatarUrl } : {}),
            ...(avatar?.key ? { avatarKey: avatar.key } : {}),
          }));
        }
      }
      const children = dataValues(value, maxProperties);
      if (current.depth >= maxDepth) {
        if (children.some(isObject)) bounded = true;
        continue;
      }
      for (const child of children) {
        if (isObject(child) && !seen.has(child)) queue.push({ value: child, depth: current.depth + 1 });
      }
    }
    return {
      candidates,
      diagnostics: { traversedNodeCount, bounded },
    };
  }

  function mediaForTweet(tweet, tweetId) {
    const queue = [{ value: tweet, depth: 0 }];
    const seen = new Set();
    const media = [];
    // A matching poster alone does not establish ownership of a video found
    // in a quoted or recommended object deeper in the response.
    const ownedMedia = new Set();
    for (const owner of [tweet, dataProperty(tweet, "legacy")]) {
      for (const key of ["extended_entities", "entities"]) {
        const values = dataProperty(dataProperty(owner, key), "media");
        if (Array.isArray(values)) {
          for (const value of values.slice(0, maxProperties)) ownedMedia.add(value);
        }
      }
    }
    let visited = 0;
    while (queue.length > 0 && visited < 1_000 && media.length < MAX_MEDIA_PER_CANDIDATE) {
      const current = queue.shift();
      const value = current?.value;
      if (!isObject(value) || seen.has(value)) continue;
      seen.add(value);
      visited += 1;
      const nestedTweetId = explicitTweetId(value);
      if (current.depth > 0 && nestedTweetId && nestedTweetId !== tweetId) continue;
      if (looksLikeMediaEntity(value)) {
        const item = mediaFromEntity(value, ownedMedia.has(value));
        if (item) media.push(item);
      }
      if (current.depth >= 8) continue;
      for (const child of dataValues(value, maxProperties)) {
        if (isObject(child) && !seen.has(child)) queue.push({ value: child, depth: current.depth + 1 });
      }
    }
    return sanitizeMedia(media);
  }

  function avatarForTweet(tweet) {
    const core = dataProperty(tweet, "core");
    const userResults = dataProperty(core, "user_results");
    let user = dataProperty(userResults, "result");
    for (let depth = 0; depth < 2; depth += 1) {
      const nested = dataProperty(user, "result");
      if (!isObject(nested)) break;
      user = nested;
    }
    const avatar = dataProperty(user, "avatar");
    const legacy = dataProperty(user, "legacy");
    const userCore = dataProperty(user, "core");
    const url = safeXAvatarURL(dataProperty(avatar, "image_url")) ??
      safeXAvatarURL(dataProperty(legacy, "profile_image_url_https"));
    if (!url) return null;
    const key = normalizeAvatarKey(
      dataProperty(userCore, "screen_name") ?? dataProperty(legacy, "screen_name"),
    );
    return Object.freeze({ url, ...(key ? { key } : {}) });
  }

  function mediaFromEntity(entity, owned) {
    const posterUrl = safeXMediaURL(
      dataProperty(entity, "media_url_https") ?? dataProperty(entity, "media_url") ?? dataProperty(entity, "url"),
    );
    const originalInfo = dataProperty(entity, "original_info");
    const width = positiveInteger(dataProperty(originalInfo, "width") ?? dataProperty(entity, "width"));
    const height = positiveInteger(dataProperty(originalInfo, "height") ?? dataProperty(entity, "height"));
    if (!posterUrl?.startsWith("https://pbs.twimg.com/")) return null;
    let playbackUrl = null;
    let hlsMaster = null;
    let bestBitrate = -1;
    const videoInfo = dataProperty(entity, "video_info");
    const variants = dataProperty(videoInfo, "variants");
    for (const variant of Array.isArray(variants) ? variants.slice(0, 32) : []) {
      const rawType = dataProperty(variant, "content_type");
      const contentType = typeof rawType === "string" ? rawType.toLowerCase() : "";
      const candidate = safeXMediaURL(dataProperty(variant, "url"));
      if (contentType === "video/mp4" && /^https:\/\/video\.twimg\.com\/[^?#]+\.mp4(?:\?|$)/i.test(candidate ?? "")) {
        const bitrate = positiveInteger(dataProperty(variant, "bitrate"));
        if (bitrate >= bestBitrate) {
          playbackUrl = candidate;
          bestBitrate = bitrate;
        }
      } else if (owned && !hlsMaster &&
          (contentType === "application/x-mpegurl" || contentType === "application/vnd.apple.mpegurl")) {
        hlsMaster = ownedHlsMasterUrl(posterUrl, candidate);
      }
    }
    playbackUrl ??= hlsMaster;
    const kind = playbackUrl ? "video" : "image";
    return Object.freeze({
      kind,
      url: posterUrl,
      posterUrl,
      playbackUrl,
      width,
      height,
      provenance: "x_response_graphql",
    });
  }

  // Both inputs have passed safeXMediaURL. The isolated receiver also checks
  // the returned master with the shared capture policy before caching it.
  function ownedHlsMasterUrl(poster, playback) {
    if (!playback || poster.length > 2048 || playback.length > 2048) return null;
    const posterURL = new URL(poster);
    const playlist = new URL(playback);
    if (posterURL.origin !== "https://pbs.twimg.com" || playlist.origin !== "https://video.twimg.com" ||
        [posterURL, playlist].some(url => /%2f|%5c/i.test(url.pathname))) return null;
    const owner = /^\/(amplify_video|ext_tw_video|tweet_video)_thumb\/(\d{1,30})\//.exec(posterURL.pathname);
    const master = /^\/(amplify_video|ext_tw_video|tweet_video)\/(\d{1,30})\/(?:pu\/)?pl\/[\w.-]+\.m3u8$/.exec(playlist.pathname);
    return owner && master && owner[1] === master[1] && owner[2] === master[2] ? playlist.href : null;
  }

  function createResponseDiagnostics() {
    const counters = {
      graphqlResponseCount: 0, filteredOperationCount: 0, unsuccessfulResponseCount: 0,
      observedResponseCount: 0, parsedResponseCount: 0, rejectedResponseCount: 0,
    };
    return Object.freeze({
      note(key) {
        counters[key] = Math.min(100_000, counters[key] + 1);
      },
      snapshot({ fetchHookActive, xhrHookActive, candidates, traversal, maxTraversalNodes }) {
        return Object.freeze({
          observerReady: true, fetchHookActive, xhrHookActive, ...counters,
          candidateCount: candidates.length,
          mediaCount: candidates.reduce((sum, candidate) => sum + candidate.media.length, 0),
          avatarCount: candidates.filter(candidate => candidate.avatarUrl).length,
          traversedNodeCount: Number.isFinite(traversal.traversedNodeCount)
            ? Math.min(maxTraversalNodes, Math.max(0, Math.trunc(traversal.traversedNodeCount))) : 0,
          bounded: traversal.bounded === true,
        });
      },
    });
  }

  function sanitizeCandidateBatch(values, maximum) {
    const output = [];
    const seen = new Set();
    for (const value of Array.isArray(values) ? values : []) {
      const candidateId = normalizeCandidateId(dataProperty(value, "candidateId"));
      const media = sanitizeMedia(dataProperty(value, "media"));
      const avatarUrl = safeXAvatarURL(dataProperty(value, "avatarUrl"));
      const avatarKey = avatarUrl ? normalizeAvatarKey(dataProperty(value, "avatarKey")) : null;
      const rawReply = dataProperty(value, "replyToId");
      const replyToId = typeof rawReply === "string" && /^\d{5,30}$/.test(rawReply)
        && candidateId !== `x:status:${rawReply}` ? rawReply : null;
      if (!candidateId || (media.length === 0 && !avatarUrl && !replyToId) || seen.has(candidateId)) continue;
      seen.add(candidateId);
      output.push(Object.freeze({
        candidateId,
        media,
        ...(replyToId ? { replyToId } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(avatarKey ? { avatarKey } : {}),
      }));
      if (output.length >= maximum) break;
    }
    return Object.freeze(output);
  }

  function sanitizeMedia(values) {
    const output = [];
    const seen = new Set();
    for (const value of Array.isArray(values) ? values : []) {
      const posterUrl = safeXMediaURL(dataProperty(value, "posterUrl") ?? dataProperty(value, "url"));
      const playbackUrl = safeXMediaURL(dataProperty(value, "playbackUrl"));
      if (!posterUrl?.startsWith("https://pbs.twimg.com/")) continue;
      const kind = playbackUrl?.startsWith("https://video.twimg.com/") ? "video" : "image";
      const identity = `${assetIdentity(posterUrl)}|${assetIdentity(playbackUrl)}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      output.push(Object.freeze({
        kind,
        url: posterUrl,
        posterUrl,
        playbackUrl: kind === "video" ? playbackUrl : null,
        width: positiveInteger(dataProperty(value, "width")),
        height: positiveInteger(dataProperty(value, "height")),
        provenance: "x_response_graphql",
      }));
      if (output.length >= MAX_MEDIA_PER_CANDIDATE) break;
    }
    return Object.freeze(output);
  }

  function looksLikeMediaEntity(value) {
    const type = dataProperty(value, "type");
    const directURL = safeXMediaURL(dataProperty(value, "url"));
    return type === "photo" || type === "video" || type === "animated_gif" ||
      typeof dataProperty(value, "media_url_https") === "string" &&
      (isObject(dataProperty(value, "original_info")) || isObject(dataProperty(value, "video_info"))) ||
      directURL?.startsWith("https://pbs.twimg.com/card_img/");
  }

  function explicitTweetId(value) {
    if (!isObject(value)) return null;
    const typeName = dataProperty(value, "__typename");
    const legacy = dataProperty(value, "legacy");
    const tweetShaped = typeof typeName === "string" && /^Tweet(?:WithVisibilityResults)?$/i.test(typeName) ||
      isObject(legacy) && (
        typeof dataProperty(legacy, "full_text") === "string" ||
        isObject(dataProperty(legacy, "extended_entities"))
      );
    if (!tweetShaped) return null;
    return numericIdentifier(dataProperty(value, "rest_id") ?? dataProperty(value, "id_str"));
  }

  function graphqlPath(value) {
    if (typeof value !== "string" && !(value instanceof URL)) return null;
    try {
      const url = new URL(value, pageHref);
      if (url.username || url.password) return null;
      if (url.origin === "https://api.x.com" && /^\/graphql\/[A-Za-z0-9_-]+\/HomeTimeline$/.test(url.pathname)) {
        return url.pathname;
      }
      if (url.origin !== "https://x.com") return null;
      return /^\/(?:i\/)?api\/graphql\/[^/]+\/[^/]+$/.test(url.pathname) ? url.pathname : null;
    } catch {
      return null;
    }
  }

  function observeGraphQLResponse(url, status) {
    const path = graphqlPath(url);
    if (!path) return false;
    diagnostic.note("graphqlResponseCount");
    if (!/\/(?:HomeTimeline|HomeLatestTimeline|TweetDetail)$/.test(path)) {
      diagnostic.note("filteredOperationCount");
      emit([]);
      return false;
    }
    if (!successfulStatus(status)) {
      diagnostic.note("unsuccessfulResponseCount");
      emit([]);
      return false;
    }
    diagnostic.note("observedResponseCount");
    return true;
  }

  function isExactXPage(locationValue) {
    try {
      return String(locationValue?.protocol).toLowerCase() === "https:" &&
        String(locationValue?.hostname).toLowerCase() === "x.com";
    } catch {
      return false;
    }
  }

  function safeXMediaURL(value) {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password) return null;
      const host = url.hostname.toLowerCase();
      if (host === "pbs.twimg.com") {
        if (!/^\/(?:media|card_img|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|semantic_core_img)\//.test(url.pathname)) return null;
      } else if (host === "video.twimg.com") {
        if (!/^\/(?:amplify_video|ext_tw_video|tweet_video)\//.test(url.pathname)) return null;
      } else {
        return null;
      }
      url.hash = "";
      return url.href;
    } catch {
      return null;
    }
  }

  function safeXAvatarURL(value) {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hostname.toLowerCase() !== "pbs.twimg.com" ||
        !url.pathname.startsWith("/profile_images/")
      ) return null;
      url.hash = "";
      return url.href;
    } catch {
      return null;
    }
  }

  function assetIdentity(value) {
    if (typeof value !== "string") return "";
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
      return "";
    }
  }

  function normalizeCandidateId(value) {
    if (typeof value !== "string") return null;
    const match = value.match(/^x:status:(\d{5,30})$/);
    return match ? `x:status:${match[1]}` : null;
  }

  function normalizeAvatarKey(value) {
    if (typeof value !== "string") return null;
    const match = value.trim().match(/^(?:x:user:|@)?([A-Za-z0-9_]{1,15})$/i);
    return match ? `x:user:${match[1].toLowerCase()}` : null;
  }

  function successfulStatus(value) {
    return Number.isFinite(value) && value >= 200 && value < 300;
  }

  function numericIdentifier(value) {
    if (typeof value === "string" && /^\d{5,30}$/.test(value)) return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      const normalized = String(value);
      return /^\d{5,30}$/.test(normalized) ? normalized : null;
    }
    return null;
  }

  function positiveInteger(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.min(8_192, Math.trunc(number)) : 0;
  }

  function dataValues(value, maximum) {
    const output = [];
    for (const key of ownNames(value, maximum)) {
      const child = dataProperty(value, key);
      if (child !== undefined) output.push(child);
    }
    return output;
  }

  function ownNames(value, maximum) {
    if (!isObject(value)) return [];
    try { return Object.getOwnPropertyNames(value).slice(0, maximum); } catch { return []; }
  }

  function dataProperty(value, key) {
    if (!isObject(value)) return undefined;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    } catch {
      return undefined;
    }
  }

  function ownGetter(value, key) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return typeof descriptor?.get === "function" ? descriptor.get : null;
    } catch {
      return null;
    }
  }

  function isObject(value) {
    return value !== null && (typeof value === "object" || typeof value === "function");
  }

  function clamp(value, minimum, maximum, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
  }

  function readyListener(event) {
    if (
      event?.source !== windowObject ||
      event?.origin !== "https://x.com" ||
      dataProperty(event?.data, "type") !== READY_EVENT ||
      dataProperty(event?.data, "runtimeRevision") !== RUNTIME_REVISION
    ) return;
    replay();
  }
  if (typeof nativeAddEventListener === "function") {
    try { nativeAddEventListener.call(globalThis, "message", readyListener); } catch { /* ignore */ }
  }
  if (originalFetch) globalThis.fetch = wrappedFetch;
  if (originalXHROpen && originalXHRSend) {
    xhrPrototype.open = wrappedXHROpen;
    xhrPrototype.send = wrappedXHRSend;
  }

  const controller = Object.freeze({
    runtimeRevision: RUNTIME_REVISION,
    installed: true,
    replay,
    uninstall() {
      if (stopped) return;
      stopped = true;
      if (originalFetch && globalThis.fetch === wrappedFetch) globalThis.fetch = originalFetch;
      if (originalXHROpen && xhrPrototype.open === wrappedXHROpen) xhrPrototype.open = originalXHROpen;
      if (originalXHRSend && xhrPrototype.send === wrappedXHRSend) xhrPrototype.send = originalXHRSend;
      if (typeof nativeRemoveEventListener === "function") {
        try { nativeRemoveEventListener.call(globalThis, "message", readyListener); } catch { /* ignore */ }
      }
      try {
        if (dataProperty(globalThis, GLOBAL_KEY) === controller) delete globalThis[GLOBAL_KEY];
      } catch { /* ignore */ }
    },
  });
  try {
    Object.defineProperty(globalThis, GLOBAL_KEY, { configurable: true, value: controller });
  } catch {
    // The adapter still works if a hostile page prevents publishing the idempotence marker.
  }
  return controller;
}

// Manifest content scripts are classic scripts. Install immediately in MAIN at
// document_start, while exposing the installer only as a deterministic test hook.
try {
  Object.defineProperty(globalThis, "__akuInstallXResponseEvidenceAdapterInMainWorld", {
    configurable: true,
    value: installXResponseEvidenceAdapterInMainWorld,
  });
} catch {
  // Installation remains failure-soft if the page blocks the helper marker.
}
installXResponseEvidenceAdapterInMainWorld();
