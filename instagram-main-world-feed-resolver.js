// This function is intentionally self-contained so Chrome can serialize it into the MAIN world.
// It returns only bounded, sanitized Instagram feed evidence when the rendered DOM feed is absent.
export function resolveInstagramStructuredFeedInMainWorld(request = {}) {
  const runtimeRevision = "instagram-main-world-feed-resolver-v1";
  const maxCandidates = clamp(request.maxCandidates, 1, 12, 5);
  const maxMediaPerCandidate = clamp(request.maxMediaPerCandidate, 1, 20, 20);
  const maxScripts = clamp(request.maxScripts, 1, 64, 48);
  const maxDocumentScripts = clamp(request.maxDocumentScripts, 1, 128, 96);
  // Historical "Bytes" fields measure String.length (UTF-16 code units).
  const maxScriptBytes = clamp(request.maxScriptBytes, 8_192, 1_024_000, 1_024_000);
  const maxTotalBytes = clamp(request.maxTotalBytes, 64_000, 4_000_000, 2_000_000);
  const maxTraversalNodes = clamp(request.maxTraversalNodes, 500, 40_000, 20_000);
  const maxDepth = clamp(request.maxDepth, 8, 48, 40);
  const maxCaptionCharacters = clamp(request.maxCaptionCharacters, 200, 4_000, 4_000);
  const candidates = new Map();
  const articleConflicts = new Set();
  const articleAssets = new Map();
  // The output cap must not hide conflicting evidence later in the same
  // bounded scan. Other lookups still finish as soon as the quota is full.
  const outputComplete = () => !request.matchArticles && candidates.size >= maxCandidates;
  // Keep the original numeric token for conflict checks. A rounded number
  // alone must never become a provider ID, even on older Chrome versions.
  const numericTokens = new WeakMap();
  function rememberID(key, value, context) {
    if ((key === "id" || key === "pk") && typeof value === "number" && !Number.isSafeInteger(value)) {
      if (!numericTokens.has(this)) numericTokens.set(this, {});
      numericTokens.get(this)[key] = context?.source ?? "";
    }
    return value;
  }
  let otherOwnerCount = 0;
  const timedOut = () => request.deadline !== undefined && Date.now() >= request.deadline;
  let inspectedScriptCount = 0;
  let parsedScriptCount = 0;
  let rejectedScriptCount = 0;
  let oversizedScriptCount = 0;
  let largestMatchedScriptBytes = 0;
  let inspectedBytes = 0;
  let traversedNodeCount = 0;
  let rejectedPromotedCount = 0;
  const candidateRejectionCounts = {};
  const boundedReasons = new Set();

  const pageDocument = typeof document === "undefined" ? null : document;
  const documentScripts = [...new Set([
    ...(pageDocument?.querySelectorAll?.('script[type="application/json"]') ?? []),
    ...(pageDocument?.querySelectorAll?.("script:not([src])") ?? []),
  ])].slice(0, maxDocumentScripts);
  const scripts = documentScripts.filter((script) => {
    const text = typeof script?.textContent === "string" ? script.textContent : "";
    return text.includes('"image_versions2"') && text.includes('"code"');
  }).slice(0, maxScripts);

  for (const script of scripts) {
    if (timedOut() || outputComplete() || traversedNodeCount >= maxTraversalNodes) break;
    const text = typeof script?.textContent === "string" ? script.textContent : "";
    if (!text) continue;
    largestMatchedScriptBytes = Math.max(largestMatchedScriptBytes, text.length);
    if (text.length > maxScriptBytes) {
      rejectedScriptCount += 1;
      oversizedScriptCount += 1;
      boundedReasons.add("max_script_bytes");
      continue;
    }
    if (inspectedBytes + text.length > maxTotalBytes) {
      rejectedScriptCount += 1;
      boundedReasons.add("max_total_bytes");
      continue;
    }
    inspectedScriptCount += 1;
    inspectedBytes += text.length;
    let root;
    try {
      root = JSON.parse(text, rememberID);
      parsedScriptCount += 1;
    } catch {
      rejectedScriptCount += 1;
      continue;
    }
    const queue = [{ value: root, depth: 0 }];
    const seen = new Set();
    for (let next = 0; next < queue.length && traversedNodeCount < maxTraversalNodes && !outputComplete(); next++) {
      const current = queue[next];
      if (timedOut()) break;
      const value = current?.value;
      if (!isObject(value) || seen.has(value)) continue;
      seen.add(value);
      traversedNodeCount += 1;
      const candidate = candidateFromObject(value);
      if (candidate?.promoted) {
        rejectedPromotedCount += 1;
      } else if (candidate && request.targetCode && candidate.candidateId !== "instagram:post:" + request.targetCode) {
        otherOwnerCount += 1;
      } else if (candidate && request.matchArticles) {
        rememberArticle(candidate);
      } else if (candidate && !candidates.has(candidate.candidateId)) {
        candidates.set(candidate.candidateId, candidate);
      }
      if (current.depth >= maxDepth) continue;
      for (const child of dataValues(value, 180)) {
        if (isObject(child) && !seen.has(child)) queue.push({ value: child, depth: current.depth + 1 });
      }
    }
  }
  if (traversedNodeCount >= maxTraversalNodes) boundedReasons.add("max_traversal_nodes");
  if (inspectedBytes >= maxTotalBytes) boundedReasons.add("max_total_bytes");
  for (const id of articleConflicts) {
    if (candidates.delete(id)) rejectCandidate("article_conflict");
  }

  return Object.freeze({
    runtimeRevision,
    resolverVersion: "instagram-structured-feed-v1",
    candidates: [...candidates.values()].map(({ promoted, ...candidate }) => candidate),
    diagnostics: Object.freeze({
      documentScriptCount: documentScripts.length,
      feedScriptCount: scripts.length,
      inspectedScriptCount,
      parsedScriptCount,
      rejectedScriptCount,
      oversizedScriptCount,
      maxScriptBytes,
      maxTotalBytes,
      lengthUnit: "utf16_code_units",
      largestMatchedScriptBytes,
      rejectedPromotedCount,
      candidateRejectionCounts,
      inspectedBytes,
      traversedNodeCount,
      candidateCount: candidates.size,
      ...(request.targetCode && { otherOwnerCount }),
      bounded: boundedReasons.size > 0,
      boundedReasons: [...boundedReasons],
    }),
  });

  function rememberArticle(candidate) {
    const id = candidate.candidateId;
    const previous = candidates.get(id);
    const owner = candidate.author.toLowerCase();
    if (previous && (previous.author.toLowerCase() !== owner || previous.platformId !== candidate.platformId)) {
      articleConflicts.add(id);
      return;
    }
    if (!previous && candidates.size < maxCandidates) candidates.set(id, candidate);
    for (const item of candidate.media) {
      for (const url of [item.url, item.playbackUrl]) {
        if (!url) continue;
        const key = owner + " " + url.split("?")[0];
        const other = articleAssets.get(key);
        if (other && other !== id) {
          articleConflicts.add(other);
          articleConflicts.add(id);
        } else if (!previous && candidates.has(id)) {
          articleAssets.set(key, id);
        }
      }
    }
  }

  function candidateFromObject(value) {
    const shortcode = normalizeShortcode(dataProperty(value, "code"));
    const user = dataProperty(value, "user");
    const username = normalizeUsername(dataProperty(user, "username"));
    const imageVersions = dataProperty(dataProperty(value, "image_versions2"), "candidates");
    if (!shortcode) return rejectCandidate("missing_shortcode");
    const productType = boundedText(dataProperty(value, "product_type"), 40).toLowerCase();
    const sponsorTags = dataProperty(value, "sponsor_tags");
    const promoted = productType === "ad" || dataProperty(value, "is_paid_partnership") === true ||
      (Array.isArray(sponsorTags) && sponsorTags.length > 0);
    if (request.matchArticles) {
      const alternate = dataProperty(value, "shortcode");
      if (alternate != null && alternate !== shortcode) return rejectCandidate("code_conflict", shortcode);
      if (promoted || dataProperty(value, "is_ad") || dataProperty(value, "ad_id") || dataProperty(value, "ad_metadata")) {
        return rejectCandidate("promoted", shortcode);
      }
      if (productType && !["clips", "feed", "carousel_container"].includes(productType)) {
        return rejectCandidate("unsupported_product", shortcode);
      }
    }
    if (!username) return rejectCandidate("missing_username");
    if (!Array.isArray(imageVersions) || imageVersions.length === 0) {
      return rejectCandidate("missing_image_versions");
    }
    const media = collectMedia(value);
    const caption = boundedText(dataProperty(dataProperty(value, "caption"), "text"), maxCaptionCharacters);
    if (!caption && media.length === 0) return rejectCandidate("missing_caption_and_media");
    const takenAt = positiveInteger(dataProperty(value, "taken_at"));
    const nativeKind = productType === "clips" ? "reel" : "p";
    const link = dataProperty(value, "link");
    const linked = canonicalInstagramPostUrl(link, shortcode);
    if (link && !linked) return rejectCandidate("invalid_post_link", shortcode);
    if (request.matchArticles && !linked && !productType) return rejectCandidate("missing_route");
    const linkedKind = linked?.split("/")[3];
    if (linkedKind && productType && linkedKind !== nativeKind) return rejectCandidate("route_conflict", shortcode);
    const route = linkedKind ?? nativeKind;
    const permalink = linked ?? `https://www.instagram.com/${route}/${shortcode}/`;
    return {
      candidateId: `instagram:post:${shortcode}`,
      platformId: `instagram:${route}:${shortcode}`,
      routeSource: linked ? "structured_link" : productType ? "product_type" : "default_p",
      permalink,
      author: username,
      avatarUrl: safeInstagramImageUrl(dataProperty(user, "profile_pic_url")),
      text: caption,
      publishedAt: takenAt ? new Date(takenAt * 1_000).toISOString() : null,
      contentKind: media.some((entry) => entry.kind === "video") ? "video" : "post",
      engagement: {
        like: boundedCount(dataProperty(value, "like_count")),
        comment: boundedCount(dataProperty(value, "comment_count")),
      },
      media,
      promoted,
    };
  }

  function rejectCandidate(reason, conflictingCode) {
    if (request.matchArticles && conflictingCode) articleConflicts.add("instagram:post:" + conflictingCode);
    candidateRejectionCounts[reason] = (candidateRejectionCounts[reason] ?? 0) + 1;
    return null;
  }

  function collectMedia(value) {
    const carousel = dataProperty(value, "carousel_media");
    const roots = Array.isArray(carousel) && carousel.length > 0
      ? carousel.slice(0, maxMediaPerCandidate)
      : [value];
    const result = [];
    const seen = new Set();
    for (const root of roots) {
      const image = bestMedia(dataProperty(dataProperty(root, "image_versions2"), "candidates"), "image");
      const video = bestMedia(dataProperty(root, "video_versions"), "video");
      const binding = videoBinding(value, root, normalizeShortcode(dataProperty(value, "code")));
      if (binding === null && (video || dataProperty(root, "media_type") === 2)) continue;
      const posterOnly = !video && binding?.videoBinding && dataProperty(root, "media_type") === 2;
      const entry = (video || posterOnly) && image
        ? {
            kind: "video",
            url: image.url,
            posterUrl: image.url,
            ...binding,
            playbackUrl: video?.url ?? null,
            playbackMode: video ? "inline" : "native",
            width: video?.width || image.width,
            height: video?.height || image.height,
            provenance: "instagram_structured_feed_json",
          }
        : image
          ? {
              kind: "image",
              url: image.url,
              width: image.width,
              height: image.height,
              provenance: "instagram_structured_feed_json",
            }
          : null;
      const key = entry?.videoBinding || entry?.playbackUrl || entry?.url;
      if (!entry || !key || seen.has(key)) continue;
      seen.add(key);
      result.push(entry);
      if (result.length >= maxMediaPerCandidate) break;
    }
    return result;
  }

  function bestMedia(values, kind) {
    const candidates = [];
    for (const entry of Array.isArray(values) ? values.slice(0, 12) : []) {
      const url = kind === "video"
        ? safeInstagramVideoUrl(dataProperty(entry, "url"))
        : safeInstagramImageUrl(dataProperty(entry, "url"));
      if (!url) continue;
      candidates.push({
        url,
        width: positiveInteger(dataProperty(entry, "width")),
        height: positiveInteger(dataProperty(entry, "height")),
      });
    }
    // A single well-formed oe is only a hint. Retain stale-only evidence for refresh.
    const now = Date.now();
    function elapsed(candidate) {
      if (kind !== "video") return 0;
      const hints = new URL(candidate.url).searchParams.getAll("oe");
      const seconds = hints.length === 1 && /^[a-f0-9]{8}$/i.test(hints[0]) ? parseInt(hints[0], 16) : 0;
      return seconds > 0 && seconds * 1000 <= now ? 1 : 0;
    }
    candidates.sort((left, right) => elapsed(left) - elapsed(right) || right.width * right.height - left.width * left.height);
    return candidates[0] ?? null;
  }

  function normalizeShortcode(value) {
    const text = typeof value === "string" ? value.trim() : "";
    return /^[A-Za-z0-9_-]{3,80}$/.test(text) ? text : null;
  }

  function normalizeUsername(value) {
    const text = typeof value === "string" ? value.trim() : "";
    return /^[A-Za-z0-9._]{1,80}$/.test(text) ? text : null;
  }

  function canonicalInstagramPostUrl(value, shortcode) {
    if (typeof value !== "string") return null;
    // A targeted scan may see the redirected link in the provider payload too.
    // Normalize only the exact post and keep the stored singular route.
    if (request.targetCode === shortcode) {
      const redirect = /^(?:https:\/\/(?:www\.)?instagram\.com)?\/reels\/([\w-]{3,80})\/?(?:[?#].*)?$/.exec(value);
      if (redirect?.[1] === shortcode) return `https://www.instagram.com/reel/${shortcode}/`;
    }
    try {
      const url = new URL(value, "https://www.instagram.com/");
      const match = url.pathname.match(/^\/(p|reel|tv)\/([A-Za-z0-9_-]{3,80})\/?$/i);
      if (
        url.protocol !== "https:" || url.port || url.username || url.password ||
        !["instagram.com", "www.instagram.com"].includes(url.hostname.toLowerCase()) ||
        match?.[2] !== shortcode
      ) return null;
      return `https://www.instagram.com/${match[1].toLowerCase()}/${shortcode}/`;
    } catch { return null; }
  }

  function boundedText(value, limit) {
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";
  }

  function boundedCount(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? String(Math.min(1_000_000_000, Math.trunc(number))) : "";
  }

  function safeInstagramVideoUrl(value) {
    const url = safeInstagramMediaUrl(value);
    return url && /\.mp4$/i.test(new URL(url).pathname) ? url : null;
  }

  function safeInstagramImageUrl(value) {
    const url = safeInstagramMediaUrl(value);
    return url && /\.(?:avif|gif|heic|jpe?g|png|webp)$/i.test(new URL(url).pathname) ? url : null;
  }

  function safeInstagramMediaUrl(value) {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      if (url.protocol !== "https:" || url.username || url.password || url.port ||
          !["fbcdn.net", "cdninstagram.com"].some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
        return null;
      }
      url.hash = "";
      return url.href;
    } catch {
      return null;
    }
  }

  function dataValues(value, limit) {
    return ownNames(value, limit).flatMap((key) => {
      const child = dataProperty(value, key);
      return child === undefined ? [] : [child];
    });
  }

  function ownNames(value, limit) {
    try { return isObject(value) ? Object.getOwnPropertyNames(value).slice(0, limit) : []; }
    catch { return []; }
  }

  // MAIN-world functions are serialized independently. Never round native IDs.
  function videoBinding(post, child, code) {
    function id(item, account = "") {
      const pk = dataProperty(item, "pk");
      const raw = dataProperty(item, "id");
      const decimal = value => typeof value === "string" || Number.isSafeInteger(value)
        ? String(value) : "";
      const first = decimal(pk);
      const second = decimal(raw);
      const parts = account ? /^([1-9]\d{0,29})(?:_([1-9]\d{0,29}))?$/.exec(second) : null;
      const other = parts?.[1] ?? second;
      const tokens = numericTokens.get(item);
      if (tokens && Object.values(tokens).some(token => !token || token !== (first || other))) return "";
      if (pk != null && !first && tokens?.pk === undefined) return "";
      if (raw != null && !second && tokens?.id === undefined) return "";
      if (first && other && first !== other) return "";
      if (parts?.[2] && parts[2] !== account) return "";
      return /^[1-9]\d{0,29}$/.test(first || other) ? first || other : "";
    }
    const alternate = dataProperty(post, "shortcode");
    if (alternate != null && alternate !== code) return null;
    const owner = id(dataProperty(post, "user"));
    const childUser = dataProperty(child, "user");
    // Missing IDs allow the existing unbound representation. A contradictory
    // account is positive evidence against attaching this child's stream.
    const childOwner = id(childUser);
    const foreignSuffix = item => {
      const raw = dataProperty(item, "id");
      const suffix = typeof raw === "string" ? /^\d+_(\d+)$/.exec(raw)?.[1] : "";
      return suffix && suffix !== owner;
    };
    if (owner && ((childOwner && childOwner !== owner) || foreignSuffix(post) || foreignSuffix(child))) return null;
    if (childUser != null && childOwner !== owner) return {};
    const parent = id(post, owner), asset = id(child, owner);
    if (!owner || !parent || !asset || (post !== child && parent === asset)) return {};
    return { videoBinding: ["ig1", code, owner, parent, asset].join(":") };
  }

  function dataProperty(value, key) {
    if (!isObject(value)) return undefined;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
    } catch { return undefined; }
  }

  function isObject(value) { return value !== null && typeof value === "object"; }
  function positiveInteger(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.min(10_000_000_000, Math.trunc(number)) : 0;
  }
  function clamp(value, minimum, maximum, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, Math.trunc(number))) : fallback;
  }
}

export function instagramStructuredFeedObservation(evidence, { capturedAt = new Date().toISOString() } = {}) {
  const candidates = Array.isArray(evidence?.candidates) ? evidence.candidates.slice(0, 5) : [];
  const blocks = candidates.map((candidate, index) => ({
    text: String(candidate.text ?? "").slice(0, 4_000),
    author: String(candidate.author ?? "").slice(0, 80),
    avatarUrl: candidate.avatarUrl ?? null,
    publishedAt: candidate.publishedAt ?? null,
    permalink: candidate.permalink,
    platformId: candidate.platformId,
    contentKind: candidate.contentKind === "video" ? "video" : "post",
    relationshipType: "original",
    parentPermalink: null,
    quotedPost: null,
    engagement: candidate.engagement ?? {},
    presentation: {
      promoted: false,
      permalinkSource: "instagram_structured_feed_json",
      instagramRouteSource: candidate.routeSource,
      timestampSource: candidate.publishedAt ? "native_datetime" : "unavailable",
      timestampEstimated: false,
      timestampPrecision: candidate.publishedAt ? "exact" : "unknown",
      contentExpansion: "not_applicable",
    },
    attachments: [],
    media: Array.isArray(candidate.media) ? candidate.media.slice(0, 20) : [],
    links: [],
    mediaRecovery: { outcome: "structured_feed_native" },
    captureQuality: { verdict: "usable_degraded", issues: [] },
    feedPosition: index + 1,
  }));
  return {
    source: "instagram",
    pageUrl: "https://www.instagram.com/",
    pageTitle: "Instagram",
    capturedAt,
    snapshots: [{
      index: 0,
      adapterVersion: "instagram-dom-v9",
      selectorStrategy: "instagram_structured_feed_json",
      selectorCounts: { structured_feed_candidate: blocks.length },
      selectorCandidateCount: blocks.length,
      structuralCandidateCount: 0,
      visibleContainerCount: 0,
      capturedAt,
      scrollY: 0,
      viewportHeight: 0,
      newCandidateCount: blocks.length,
      blocks,
      qualityReports: blocks.map(() => ({ verdict: "usable_degraded", issues: [] })),
    }],
    coverage: {
      status: blocks.length ? "partial" : "unavailable",
      checkedThrough: capturedAt,
      candidateCount: blocks.length,
      observedBlockCount: blocks.length,
      browserAdapter: "aku-bridge",
      captureMethod: "instagram_structured_feed_json",
      adapterVersion: "instagram-dom-v9",
      captureQuality: { verdict: "usable_degraded", issues: [] },
      structuredFeedEvidence: evidence?.diagnostics ?? null,
      sourceFreshness: { status: "ready", outcome: "structured_feed_bootstrap" },
      frontier: { scrollY: 0, anchorKeys: [], newCandidateCount: blocks.length, hasMoreCandidateSignal: false },
      performedScrolls: 0,
      requestedScrolls: 0,
      snapshotCount: 1,
      scrollStopReason: "structured_fallback",
      restoreAttempted: false,
      restored: true,
      elapsedMs: 0,
    },
  };
}

export function shouldUseInstagramStructuredFeedFallback({ source, configuredFallback, readiness } = {}) {
  if (["login_required", "challenge_required", "source_unavailable", "wrong_page", "loading", "feed_hydrating"]
    .includes(readiness?.state) || readiness?.loadingIndicator === true ||
    (readiness?.documentReadyState !== undefined && readiness.documentReadyState !== "complete")) return false;

  // This permits a bounded evidence lookup; it does not establish feed readiness.
  const unverifiedFeed = readiness?.diagnosis === "feed_state_unverified" &&
    readiness.state === "selector_mismatch" &&
    readiness.documentReadyState === "complete" &&
    readiness.loadingIndicator === false &&
    readiness.selectorCandidateCount === 0 &&
    readiness.structuralCandidateCount === 0;
  const diagnosisAllowsFallback = readiness?.diagnosis === "feed_shell_unhydrated" ||
    (readiness?.diagnosis === "dom_contract_mismatch" && readiness?.visualHydrationReady === true) ||
    unverifiedFeed;
  return source === "instagram" &&
    configuredFallback === "instagram_structured_feed_v1" &&
    diagnosisAllowsFallback &&
    readiness?.feedRootPresent === true &&
    Number(readiness?.selectorCandidateCount ?? 0) === 0 &&
    Number(readiness?.structuralCandidateCount ?? 0) === 0;
}
