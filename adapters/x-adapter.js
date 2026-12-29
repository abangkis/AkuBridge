(() => {
  const registry = globalThis.AkuSourceAdapters;
  if (!registry) throw new Error("AkuBridge source-adapter runtime was not loaded.");
  const capturePrimitives = globalThis.AkuCapturePrimitives;
  if (!capturePrimitives) throw new Error("AkuBridge capture primitives were not loaded.");

  // X Articles use a separate read-view/media-link DOM contract from ordinary
  // Tweet photos and link cards. Keep the selectors narrow so article covers
  // are admitted without promoting profile or unrelated link images.
  const xArticleRootSelector = '[data-testid="twitterArticleReadView"]';
  const legacyAuthorSelector = '[data-testid="User-Name"]';
  const legacyTextSelector = '[data-testid="tweetText"]';
  const {
    xHomeListPostRoot: homeListPostRoot,
    xQuotedPostRoot: findQuotedPostContainer,
    xFirstOwnElement: firstOwnElement,
  } = capturePrimitives;
  const wrappedPostPermalink = capturePrimitives.xWrappedPostPermalink;
  const wrappedTextSelector = 'div[dir="auto"].whitespace-pre-wrap';
  const wrappedAuthorSelector = '.x-middot-group a[href]';
  const wrappedAvatarSelector = 'img[src^="https://pbs.twimg.com/profile_images/"]';
  const wrappedPhotoSelector = 'img[src^="https://pbs.twimg.com/media/"]';
  const wrappedVideoPosterSelector = ["ext_tw_video_thumb", "amplify_video_thumb", "tweet_video_thumb"]
    .map((path) => `img[src^="https://pbs.twimg.com/${path}/"]`).join(", ");
  const photoPermalinkSelector = 'a[href*="/status/"][href*="/photo/"]';
  const explicitVideoSelector = '[data-testid="previewInterstitial"], [data-testid="videoPlayer"], [data-testid="videoComponent"], video';
  const linkCardMediaSelector = 'a[aria-label][href] img[src*="/card_img/"], a[aria-label][href] [style*="/card_img/"]';
  const xContentRootSelector = [legacyTextSelector, xArticleRootSelector, wrappedTextSelector].join(", ");
  const xArticleMediaSelector = [
    `${xArticleRootSelector} img[src*="pbs.twimg.com/"], ${xArticleRootSelector} img[srcset*="pbs.twimg.com/"], ${xArticleRootSelector} img[data-src*="pbs.twimg.com/"]`,
    'a[href*="/article/"][href*="/media/"] img[src*="pbs.twimg.com/"], a[href*="/article/"][href*="/media/"] img[srcset*="pbs.twimg.com/"], a[href*="/article/"][href*="/media/"] img[data-src*="pbs.twimg.com/"]',
    'a[href*="/article/"] img[src*="pbs.twimg.com/"], a[href*="/article/"] img[srcset*="pbs.twimg.com/"], a[href*="/article/"] img[data-src*="pbs.twimg.com/"]',
  ].join(", ");
  const xArticleMediaRootSelector = [
    xArticleRootSelector,
    'a[href*="/article/"][href*="/media/"]',
    'a[href*="/article/"]',
  ].join(", ");

  function selectXRecaptureCandidate(adapter, candidates, targetId, visible) {
    const maxCandidates = 64;
    const diagnostics = {
      outcome: "target_not_identified", scannedCount: 0, missingIdentityCount: 0,
      conflictingIdentityCount: 0, targetMatchCount: 0, visibleTargetMatchCount: 0,
      scanBounded: candidates.length > maxCandidates, rescanned: false,
    };
    if (!targetId || xRecaptureStatusID(window.location.href) !== targetId) {
      diagnostics.outcome = targetId ? "target_route_mismatch" : "invalid_target";
      return { container: null, diagnostics };
    }
    let container = null;
    for (const candidate of candidates.slice(0, maxCandidates)) {
      diagnostics.scannedCount++;
      const identity = adapter.resolveIdentity?.(candidate, adapter.findQuotedRoot?.(candidate) ?? null);
      const candidateId = identity?.status === "identified" ? xRecaptureStatusID(identity.permalink) : null;
      if (identity?.status === "conflicting") {
        diagnostics.conflictingIdentityCount++;
      } else if (!candidateId) {
        diagnostics.missingIdentityCount++;
      } else if (candidateId === targetId) {
        diagnostics.targetMatchCount++;
        if (visible(candidate)) {
          diagnostics.visibleTargetMatchCount++;
          container = candidate;
        }
      }
    }
    if (diagnostics.visibleTargetMatchCount > 1) {
      diagnostics.outcome = "ambiguous_target";
      container = null;
    } else if (container) {
      diagnostics.outcome = "target_selected";
    } else if (diagnostics.targetMatchCount > 0) {
      diagnostics.outcome = "target_not_visible";
    }
    return { container, diagnostics };
  }

  function xRecaptureBlockRejection(block, targetId) {
    if (xRecaptureStatusID(window.location.href) !== targetId) return "target_route_mismatch";
    if (!block) return "target_extraction_empty";
    if (block.platformId !== `x:status:${targetId}` || xRecaptureStatusID(block.permalink) !== targetId) {
      return "target_identity_changed";
    }
    return null;
  }

  function xRecaptureStatusID(value) {
    try {
      const url = new URL(value);
      if (url.origin !== "https://x.com" || url.username || url.password) return null;
      return /^\/(?:[\w]{1,15}|i\/web)\/status\/(\d{5,30})(?:\/|$)/i.exec(url.pathname)?.[1] ?? null;
    } catch {
      return null;
    }
  }

  function annotateIdentity({ presentation, ownTimes, directPermalink, sharedIdentity, recoveredPermalink,
      legacyPermalink, quoteEvidence, quotedPost, permalink }) {
    const primaryPermalinks = ownTimes
      .map((candidate) => candidate.closest?.("a[href]")?.href)
      .filter(Boolean);
    if (directPermalink?.url) primaryPermalinks.push(directPermalink.url);
    presentation.primaryIdentity = sharedIdentity ?? capturePrimitives.resolvePrimaryIdentity({
      permalinks: primaryPermalinks,
      expectedPermalink: recoveredPermalink?.url ?? directPermalink?.url ?? null,
    });
    const sharedPermalink = presentation.primaryIdentity.permalink;
    presentation.identityComparison = {
      legacyDecision: legacyPermalink ? "identified" : "missing",
      legacyPermalink,
      sharedDecision: presentation.primaryIdentity.status,
      sharedPermalink,
      agrees: Boolean(
        legacyPermalink && presentation.primaryIdentity.status === "identified" &&
        sharedPermalink === capturePrimitives.canonicalizeXPermalink(legacyPermalink) ||
        !legacyPermalink && presentation.primaryIdentity.status === "missing",
      ),
    };
    if (quoteEvidence?.identityConflictReason) {
      presentation.quoteIdentity = {
        status: "conflicting_identity", id: null, permalink: null, source: null,
        conflictReason: quoteEvidence.identityConflictReason,
      };
    } else if (quotedPost) {
      presentation.quoteIdentity = capturePrimitives.resolveQuoteIdentity({
        primaryId: permalink?.match(/\/status\/(\d+)/)?.[1] ?? null,
        domPermalink: quotedPost.permalink,
        explicitQuoteIds: [],
        bounded: false,
      });
    }
  }

  function canonicalizeXPermalink(value) {
    return capturePrimitives.canonicalizeXPermalink(value);
  }

  function matchesFreshnessFeedURL(value) {
    if (typeof value !== "string" || value.length > 2048) return false;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.hostname === "x.com" &&
        !url.username && !url.password && !url.port && url.pathname === "/home";
    } catch { return false; }
  }

  function freshnessPrimaryIdentity(post) {
    if (typeof post?.id !== "string" || typeof post?.permalink !== "string") return null;
    const id = /^(?:x:status:)?(\d{1,30})$/.exec(post.id)?.[1];
    const permalink = canonicalizeXPermalink(post.permalink);
    if (!id || !permalink || new URL(permalink).pathname.match(/\/status\/(\d+)$/)?.[1] !== id) return null;
    return { id, permalink };
  }

  // Only the primary post can establish progress. Nested status links and
  // ambiguous ownership cannot justify a longer step or a freshness claim.
  function homePostID(node) {
    const identity = resolveIdentity(node);
    return identity?.status === "identified" ? xRecaptureStatusID(identity.permalink) : null;
  }

  // Never mix engagement text with IDs or treat a partial hydration as proof.
  function visiblePostIDs(nodes) {
    try {
      const ids = nodes.map(node => node.isConnected &&
        node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false &&
        !extractXAdEvidence(node) && homePostID(node));
      if (ids.some(id => !id) || new Set(ids).size !== ids.length) return "";
      return ids.join("|");
    } catch {
      return "";
    }
  }

  // Keep the verified card in the upper half. Preserve the original reach by
  // transferring only the saved distance to an already-budgeted first step.
  function readinessLeadIn({ target, distance, height }) {
    // At less than 640px the 320px minimum scroll exceeds half a viewport.
    if (height < 640 || !matchesFreshnessFeedURL(window.location.href)) return 0;
    return Math.max(0, Math.floor(distance - (target - height / 2)));
  }

  function afterReadinessStep({ reveal, position, height, step }) {
    if (!matchesFreshnessFeedURL(window.location.href) || reveal?.outcome !== "requested" ||
        !reveal.reserved || reveal.viewportHeightPx !== height || reveal.distancePx !== Math.round(position) ||
        !Number.isInteger(reveal.targetTopPx) || reveal.targetTopPx < height || reveal.distancePx <= 0 ||
        !Number.isInteger(reveal.leadInPx) || reveal.leadInPx <= 0 || reveal.leadInPx > height / 2 ||
        step >= height || Math.abs(reveal.targetTopPx - reveal.distancePx - height / 2) > 1) return step;
    return Math.min(height, step + reveal.leadInPx);
  }

  // The previous frontier is historical. Recheck the live layout after
  // restoring its anchor, with the same native identities as delivery.take.
  function continuationStep({ discover, seen, anchors, step, height }) {
    if (!matchesFreshnessFeedURL(window.location.href) || height !== window.innerHeight ||
        !(height > step && step >= height / 2)) return "standard";
    const candidates = discover();
    if (!candidates.length || candidates.length > 64) return "unverified";
    let anchored = false;
    let farther = false;
    const checked = new Set();
    for (const node of candidates) {
      if (!node.isConnected) return "unverified";
      const box = node.getBoundingClientRect();
      if (![box.top, box.bottom, box.left, box.right].every(Number.isFinite)) return "unverified";
      if (box.bottom <= 0 || box.top >= 2 * height) continue;
      if (!(box.width > 0 && box.height > 0 && box.left < window.innerWidth && box.right > 0) ||
          node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return "unverified";
      const id = homePostID(node);
      if (!id || checked.has(id) || extractXAdEvidence(node)) return "unverified";
      checked.add(id);
      const key = "x:status:" + id;
      if (seen(key)) {
        if (box.top < height && anchors.includes(key)) anchored = true;
        continue;
      }
      if (box.top < height + step) return "nearby";
      farther = true;
    }
    if (!anchored) return "unverified";
    return farther ? "one_viewport" : "no_target";
  }

  function firstWindowStep({ payload, plan, freshness, snapshot, anchorMatched, allowContinuation,
      step, position, height, seen, discover }) {
    const tab = payload.tabAcquisition;
    const surface = tab?.captureSurface;
    if (payload.mode !== "catch_up" || !payload.captureLeaseId || payload.foregroundAuthorized ||
        payload.targetUrl || freshness.feedMutation || freshness.pendingContentDetected ||
        tab?.ownership !== "managed" || tab.recoveryCount !== 0 || surface?.available !== true ||
        surface.windowFocused !== false || surface.tabActive !== true || surface.tabDiscarded !== false ||
        surface.tabStatus !== "complete" || !plan.restoreScroll || plan.scrollFraction !== 0.5) return;

    const frame = payload.adapterDelivery;
    // A card can disappear between readiness and capture. Keep the original
    // endpoint if the landing is still verified, even for an empty snapshot.
    if (tab.opened === true && !plan.continuation && frame.seq === 1 && payload.sourceReadiness?.candidateScroll) {
      const reveal = payload.sourceReadiness.candidateScroll;
      return { step: afterReadinessStep({ reveal, position, height, step }) };
    }
    if (!allowContinuation || tab.opened !== false || frame.stream !== true || frame.seq !== 2 ||
        !plan.continuation || !anchorMatched || !snapshot.blocks.length || snapshot.newCandidateCount !== 0) return;
    let decision;
    try {
      decision = continuationStep({ discover, seen, anchors: plan.continuation.anchorKeys, step, height });
    } catch {
      decision = "unverified";
    }
    return { step: decision === "one_viewport" ? height : step, decision };
  }

  registry.register({
    source: "x",
    version: "x-dom-v26",
    mediaHosts: Object.freeze(["pbs.twimg.com", "video.twimg.com"]),
    structuredMediaEvidence: Object.freeze({
      payloadField: "xStructuredMediaEvidence",
      runtime: () => globalThis.AkuXMediaEvidenceRuntime,
      persistentAvatarLookupMessage: "AKU_X_AVATAR_EVIDENCE_LOOKUP",
      coverageKey: "xStructuredMediaEvidence",
      label: "X media evidence",
    }),
    canonicalizePermalink: canonicalizeXPermalink,
    recapture: Object.freeze({
      id: xRecaptureStatusID,
      select: selectXRecaptureCandidate,
      reject: xRecaptureBlockRejection,
      applies: mode => ["recapture_media", "capture_single_post"].includes(mode),
    }),
    annotateIdentity,
    firstWindowStep,
    shouldProbeAhead: ({ performedScrolls, discovered, blocks }) =>
      performedScrolls > 0 && discovered > 0 && blocks.some(block => block.platformId || block.permalink),
    unseenAhead({ root, candidates, seen, reach }) {
      if (window.location.pathname !== "/home" || !Number.isFinite(reach) || reach <= 0) return;
      const bottom = root === window ? window.innerHeight : root.getBoundingClientRect().bottom;
      if (!Number.isFinite(bottom) || bottom <= 0 || bottom > window.innerHeight) return;
      const found = candidates.slice(0, 64).some(node => {
        if (!node.isConnected || (root !== window && !root.contains(node))) return false;
        const box = node.getBoundingClientRect();
        if (!(box.width > 0 && box.height > 0 && box.top >= bottom && box.top < bottom + reach)) return false;
        const id = statusID(canonicalizeXPermalink(ownPostURL(node)));
        return Boolean(id) && !seen("x:status:" + id) && !extractXAdEvidence(node);
      });
      return found || candidates.length <= 64 ? found : undefined;
    },
    platformIdFromCandidates: (values) => {
      for (const value of Array.isArray(values) ? values : []) {
        const statusId = String(value ?? "").match(/\/status\/(\d+)/)?.[1];
        if (statusId) return `x:status:${statusId}`;
      }
      return null;
    },
    ownership: {
      roles: ["primary","asset","quote"],
      capture: "recheck",
    },
    qualityProfile: "social-post-v2",
    evidenceProfile: Object.freeze({
      contentFamily: "feed_post",
      modalities: Object.freeze(["text", "image", "video", "attachment", "quoted_post"]),
    }),
    qualitySelectors: Object.freeze({
      author: [legacyAuthorSelector, wrappedAuthorSelector].join(", "),
      avatar: '[data-testid="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container-"], ' + wrappedAvatarSelector,
      content: xContentRootSelector,
      media: '[data-testid="tweetPhoto"], [data-testid="previewInterstitial"], '
        + '[data-testid="videoPlayer"], [data-testid="videoComponent"], '
        + 'a[href*="/status/"][href*="/photo/"], '
        + '[aria-label*="Video" i], a[aria-label][href] img[src*="/card_img/"], '
        + 'a[aria-label][href] [style*="/card_img/"], '
        + [xArticleMediaSelector, wrappedPhotoSelector, wrappedVideoPosterSelector, "video"].join(", "),
      timestamp: "time",
    }),
    feedIdentity: Object.freeze({
      matchesFeedURL: matchesFreshnessFeedURL,
      primaryIdentity: freshnessPrimaryIdentity,
    }),
    freshness: Object.freeze({
      version: "x-freshness-v2",
      visiblePostIDs,
      wakeWhenBackground: true,
      settledWakeIsCurrent: true,
      wakeObservationMs: 3_500,
      stableNewFeedMs: 2_750,
      probeIntervalMs: 250,
      revealSupported: true,
      revealObservationMs: 5_000,
      rejectInsideFeedCandidate: true,
      // X also labels its composer "New Post". Match feed controls only.
      pendingContentPattern: /^(?:new posts|show(?: \d+)? posts?)$/i,
      verification: Object.freeze({
        enabled: true,
        version: "x-worker-freshness-v1",
      }),
    }),
    mediaAcquisition: Object.freeze({
      version: "x-media-acquisition-v2",
      maxAttempts: 1,
      settleMs: 700,
      quietRecovery: "bounded_dom",
      foregroundAfterQuietExhaustion: true,
      allowTrustedUnknownGeometry: true,
      detectExpectedKinds: detectXExpectedMediaKinds,
      observeEvidence: observeXMediaEvidence,
      extractStructuredCandidates: (container, { candidateId, excludeRoot } = {}) => {
        const runtime = globalThis.AkuXMediaEvidenceRuntime;
        const identity = resolveIdentity(container, excludeRoot);
        const id = identity?.permalink ? `x:status:${statusID(identity.permalink)}` : null;
        if (identity && (!id || candidateId && candidateId !== id)) return [];
        const candidates = id ? runtime?.lookup?.(id) : runtime?.lookupContainer?.(container);
        return (candidates ?? []).filter((entry) => entry.kind !== "avatar").map((entry) => ({
          ...entry,
          trustedMediaRoot: true,
          urlSource: entry.provenance ?? "x_structured_state",
        }));
      },
      extractCandidates: extractXRecoveryCandidates,
    }),
    matchesPage: () => window.location.hostname === "x.com",
    loginRequired: () => (
      /^(?:\/login|\/i\/flow\/login|\/i\/flow\/signup)/i.test(window.location.pathname) ||
      Boolean(document.querySelector(
        'input[autocomplete="username"], input[name="password"], [data-testid="LoginForm_Login_Button"]',
      ))
    ),
    feedRootPresent: () => Boolean(document.querySelector("main")),
    readinessRevealViewports: 4,
    readinessLeadIn,
    assessReadiness: assessXReadiness,
    captureReadinessRejections: xCaptureReadinessRejections,
    inspectPermalinkWrapper: inspectXPermalinkWrapper,
    inspectArticleLinks: inspectXArticleLinks,
    discoverCandidates: ({ uniqueElements }) => {
      const primary = [...document.querySelectorAll('article[data-testid="tweet"]')];
      const fallback = [...document.querySelectorAll("main article")];
      const listRows = new Map();
      if (globalThis.location?.pathname === "/home") {
        for (const row of document.querySelectorAll(capturePrimitives.xHomeListRowSelector)) {
          const urls = capturePrimitives.xHomeListPermalinks(row);
          if (urls.length) listRows.set(row, homeListPostRoot(row, urls));
        }
      }
      const articles = uniqueElements([...primary, ...fallback]).filter((article) =>
        !wrappedPostPermalink(article) || !article.parentElement?.closest?.("article"));
      const candidates = listRows.size ? [...articles.filter(node => !listRows.has(node.closest(capturePrimitives.xHomeListRowSelector))), ...listRows.values()]
        .sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1) : articles;
      return {
        candidates,
        semanticCandidateCount: candidates.length,
        actionAnchoredCandidateCount: 0,
        strategy: listRows.size ? "home_list_permalink" : primary.length > 0 ? "tweet_testid" : fallback.length > 0 ? "main_article" : "none",
        selectorCounts: { tweet_testid: primary.length, main_article: fallback.length, home_list_permalink: listRows.size },
      };
    },
    findAuthor: findXAuthor,
    resolveIdentity,
    extractTimestamp: extractXTimestamp,
    findPermalinkDetails: (container) => {
      const url = wrappedPostPermalink(container);
      return url ? { url, source: "post_wrapper" } : null;
    },
    findAvatar: (container, { normalizeHttpUrl, quotedRoot = findQuotedPostContainer(container) }) => {
      const wrapped = wrappedPostPermalink(container);
      const selectors = [
        '[data-testid="Tweet-User-Avatar"] img',
        '[data-testid^="UserAvatar-Container-"] img',
      ];
      for (const selector of selectors) {
        const image = firstOwnElement(container, selector, quotedRoot);
        const url = imageUrls(image).map(normalizeHttpUrl).find(Boolean);
        if (url) return url;
      }
      const avatar = wrapped && firstOwnElement(container, wrappedAvatarSelector, quotedRoot);
      const avatarUrl = imageUrls(avatar).map(normalizeHttpUrl).find(Boolean);
      if (avatarUrl) return avatarUrl;
      const runtime = globalThis.AkuXMediaEvidenceRuntime;
      if (wrapped || quotedRoot) {
        const id = statusID(ownPostURL(container, quotedRoot));
        return id ? normalizeHttpUrl(runtime?.lookupAvatar?.(`x:status:${id}`)) : null;
      }
      return normalizeHttpUrl(runtime?.lookupAvatarContainer?.(container, quotedRoot));
    },
    findQuotedRoot: findQuotedPostContainer,
    contentExpansion: Object.freeze({
      buttonSelector: '[data-testid="tweet-text-show-more-link"]',
      findInlineButton: (container, direction, quote) => findWrappedExpansionButton(findXTextRoot(container, quote), direction),
      restorable: false,
      attempts: 12,
      intervalMs: 40,
    }),
    avatarFallbackSelectors: Object.freeze([
      '[data-testid="Tweet-User-Avatar"] img',
      '[data-testid^="UserAvatar-Container-"] img',
    ]),
    avatarBackgroundSelectors: Object.freeze([
      '[data-testid="Tweet-User-Avatar"]',
      '[data-testid^="UserAvatar-Container-"]',
    ]),
    visualHydration: Object.freeze({
      avatarRootSelector: '[data-testid="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container-"], ' + wrappedAvatarSelector,
    }),
    mediaRendering: Object.freeze({
      trustedRootSelector: '[data-testid="tweetPhoto"], [data-testid="previewInterstitial"], [data-testid="videoPlayer"], [data-testid="videoComponent"], a[href*="/status/"][href*="/photo/"], [aria-label*="Video" i], a[aria-label][href] img[src*="/card_img/"], ' + [xArticleMediaRootSelector, wrappedPhotoSelector, wrappedVideoPosterSelector].join(", "),
      videoRootSelector: '[data-testid="previewInterstitial"], [data-testid="videoPlayer"], [data-testid="videoComponent"], [aria-label*="Video" i], ' + wrappedVideoPosterSelector,
      embeddedVideoPattern: /embedded video/i,
      trustedVideo: true,
      backgroundGroups: Object.freeze([
        Object.freeze({ selector: '[data-testid="tweetPhoto"] [style*="background-image"]', kind: "image", closestSelector: '[data-testid="tweetPhoto"]', fallbackAlt: "Image" }),
        Object.freeze({ selector: 'a[aria-label][href] [style*="/card_img/"]', kind: "image", closestSelector: 'a[aria-label][href]', fallbackAlt: "Link preview" }),
        Object.freeze({ selector: '[data-testid="videoPlayer"], [data-testid="videoComponent"], [aria-label*="Video" i]', kind: "video", fallbackAlt: "Video preview" }),
      ]),
    }),
    permalinkPatterns: Object.freeze([/\/status\/\d+/]),
    contentRootSelector: xContentRootSelector,
    resolveContentRoot: findXTextRoot,
    extractText: (container, helpers) => {
      if (!container) return "";
      return readXText(isXTextRoot(container) ? container : findXTextRoot(container), helpers);
    },
    extractSemantics: (container, { compactText, normalizeHttpUrl }) => {
      const socialContext = compactText(
        container.querySelector('[data-testid="socialContext"]')?.innerText,
      );
      const quoted = findQuotedPostContainer(container);
      const reply = replyEvidence(container, compactText);
      const relationshipType = quoted ? "quote" : socialContext ? "repost" : reply ? "reply" : "original";
      const parentLink = quoted ? ownPostURL(quoted) : reply?.permalink || null;
      const ownVideo = [...container.querySelectorAll(
        'video, [data-testid="previewInterstitial"], [data-testid="videoPlayer"], '
          + '[data-testid="videoComponent"], [aria-label*="Video" i]',
      )].some((element) => !quoted?.contains?.(element));
      return {
        contentKind: ownVideo ? "video" : "post",
        relationshipType,
        parentPermalink: relationshipType === "original" ? null : parentLink,
        engagement: engagementCounts(container),
      };
    },
    extractPresentation: extractXPresentation,
    extractDirectContext: extractXDirectContext,
    extractReplyContext: extractXReplyContext,
    extractQuotedPost: (container, {
      compactText,
      normalizeHttpUrl,
      structuredText,
      findMedia,
      capturedAt = new Date().toISOString(),
    }) => {
      const quoted = findQuotedPostContainer(container);
      if (!quoted) return null;
      const wrapped = wrappedPostPermalink(quoted);
      const textRoot = wrapped ? findXTextRoot(quoted) : quoted.querySelector(legacyTextSelector) ??
        (container.matches?.(capturePrimitives.xHomeListRowSelector) ? quoted.querySelector(wrappedTextSelector) : null);
      const text = readXText(textRoot, { compactText, structuredText });
      const quoteIdentity = resolveIdentity(quoted, undefined, true) ??
        capturePrimitives.resolvePrimaryIdentity({ permalinks: capturePrimitives.xPostIdentityClaims(quoted, {
          owner: "quote", allowQuoteAnchors: true, quoteContentRoot: () => textRoot,
        }).map(claim => claim.locator) });
      const primaryIdentity = quoteIdentity?.permalink ? resolveIdentity(container, quoted) : null;
      const identityConflictReason = ["conflicting", "ambiguous"].includes(quoteIdentity.status) ? "dom_identity_conflict"
        : quoteIdentity?.permalink && statusID(quoteIdentity.permalink) === statusID(primaryIdentity?.permalink)
          ? "primary_self_reference" : null;
      const permalink = identityConflictReason ? null : quoteIdentity.permalink;
      const avatar = quoted.querySelector('[data-testid^="UserAvatar-Container-"] img') ??
        (wrapped ? firstOwnElement(quoted, wrappedAvatarSelector) : null);
      const timestamp = identityConflictReason
        ? { publishedAt: null, source: "unavailable", estimated: false, precision: "unknown" }
        : extractXTimestamp(quoted, { permalink, capturedAt, allowQuoteAnchors: true });
      return {
        author: findXAuthor(quoted, { compactText }),
        avatarUrl: imageUrls(avatar).map(normalizeHttpUrl).find(Boolean) ?? null,
        text,
        permalink,
        ...(identityConflictReason ? { identityConflictReason } : {}),
        publishedAt: timestamp.publishedAt,
        presentation: timestampPresentation(timestamp),
        links: [...(textRoot?.querySelectorAll("a[href]") ?? [])]
          .map((anchor) => ({
            text: compactText(anchor.innerText).slice(0, 300),
            href: normalizeHttpUrl(anchor.href),
          }))
          .filter((link) => link.href)
          .slice(0, 10),
        media: typeof findMedia === "function" ? findMedia(quoted) : [],
      };
    },
    imageSelector: [
      '[data-testid="tweetPhoto"] img',
      'a[href*="/status/"][href*="/photo/"] img',
      '[data-testid="previewInterstitial"] img[alt="Embedded video"]',
      '[data-testid="videoPlayer"] img',
      '[data-testid="videoComponent"] img',
      'a[aria-label][href] img[src*="/card_img/"]',
      xArticleMediaSelector,
      wrappedPhotoSelector,
      wrappedVideoPosterSelector,
    ].join(","),
  });

  const xLabelExcludedRoots = [
    xContentRootSelector, '[data-testid="quoteTweet"]', '[role="comment"]', '[data-comment-id]', '[data-commentid]',
    '[hidden]', '[aria-hidden="true"]',
  ].join(", ");
  const xLabelMediaRoots = ['[data-testid="tweetPhoto"]', explicitVideoSelector, photoPermalinkSelector].join(", ");

  function extractXPresentation(container) {
    const adEvidence = extractXAdEvidence(container);
    const quote = findQuotedPostContainer(container);
    return {
      ...(adEvidence ? { adEvidence } : {}),
      originSignals: registry.extractOriginSignals(container, {
        source: "x",
        definitions: [{
          kind: "platform_ai_label",
          scope: "attached_media",
          labels: ["Made with AI", "AI-generated"],
          readLabels(element) {
            const media = element.closest?.(xLabelMediaRoots);
            if (!media || !container.contains(media) || quote?.contains(element) ||
                element.closest(xLabelExcludedRoots)) return [];
            const article = element.closest('article, [role="article"]');
            if (article && article !== container && container.contains(article)) return [];
            const photoLink = element.closest(photoPermalinkSelector);
            if (photoLink) {
              const id = statusID(canonicalizeXPermalink(photoLink.href));
              if (!id || id !== statusID(ownPostURL(container, quote))) return [];
            }
            if (!element.getClientRects?.().length ||
                element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return [];
            return [element.getAttribute?.("aria-label"), element.getAttribute?.("title"), element.innerText];
          },
        }],
      }),
    };
  }

  const xPostMenuSelector = 'button[data-slot="xds-menu-trigger"][aria-haspopup="menu"], button[data-testid="caret"]';
  const xAdDisclosureSelector = '[data-ad-disclosure], [class*="data-ad-disclosure"]';
  const xAdOwnershipBoundary = [
    "article", '[role="link"]', '[data-testid="quoteTweet"]', '[data-testid="card.wrapper"]',
    xContentRootSelector, explicitVideoSelector,
  ].join(", ");
  const xAdMediaFooterLinkSelector = 'a.x-link[href][target="_blank"][rel~="noopener"][rel~="noreferrer"]';
  const xAdFooterMediaSelector = [
    explicitVideoSelector, wrappedVideoPosterSelector, wrappedPhotoSelector, '[data-testid="tweetPhoto"]',
  ].join(", ");
  const xAdLabelRules = [readXPostMenuAdLabel, readXMediaFooterAdLabel];

  function extractXAdEvidence(container) {
    for (const readLabel of xAdLabelRules) {
      const label = readLabel(container);
      if (label) return { kind: "platform_ad_label", source: "x", label };
    }
    return null;
  }

  function readOwnedVisibleAdLabel(container, link) {
    if (!link?.getClientRects().length || link.closest(xAdOwnershipBoundary) !== container ||
        link.checkVisibility?.({ visibilityProperty: true }) === false) return "";
    return link.innerText?.trim() ?? "";
  }

  function readXPostMenuAdLabel(container) {
    for (const menu of container.querySelectorAll(xPostMenuSelector)) {
      if (menu.closest(xAdOwnershipBoundary) !== container) continue;

      // X puts the ad disclosure beside the post menu, linked to the advertiser.
      const disclosure = menu.previousElementSibling;
      const link = disclosure?.matches("a[href]") ? disclosure
        : disclosure?.matches(xAdDisclosureSelector) ? disclosure.querySelector(":scope > a[href]") : null;
      const label = readOwnedVisibleAdLabel(container, link);
      if (!/^(?:Ad|Promoted|Iklan)$/i.test(label)) continue;

      const owner = /^https:\/\/x\.com\/([\w]{1,15})\/status\/\d+$/i.exec(ownPostURL(container))?.[1];
      if (owner && link.href?.replace(/\/$/, "").toLowerCase() === "https://x.com/" + owner.toLowerCase()) {
        return label;
      }
    }
    return "";
  }

  function readXMediaFooterAdLabel(container) {
    for (const link of container.querySelectorAll(xAdMediaFooterLinkSelector)) {
      const label = readOwnedVisibleAdLabel(container, link);
      const domain = /^Ad from\s+([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(label)?.[1]?.toLowerCase();
      if (!domain || link.protocol !== "https:" ||
          (link.hostname !== domain && !link.hostname.endsWith(`.${domain}`))) continue;

      // X renders this disclosure as a separate link directly after the media.
      const media = link.previousElementSibling;
      if (!link.querySelector(":scope > .text-subtext2.line-clamp-1") ||
          media?.closest(xAdOwnershipBoundary) !== container || !media.querySelector(xAdFooterMediaSelector)) continue;
      return label;
    }
    return "";
  }

  // Observe ancestry only. A matching ancestor is not evidence that this post owns its URL.
  function inspectXPermalinkWrapper(element) {
    if (element.tagName !== "ARTICLE") return null;
    let ancestor = element.parentElement;
    for (let depth = 1; ancestor && depth <= 8; depth++, ancestor = ancestor.parentElement) {
      if (ancestor.matches('article, [data-testid="quoteTweet"]')) return { kind: "post_boundary", depth };
      if (ancestor.matches('[role="link"][data-href]') &&
          capturePrimitives.xExactStatusPermalink(ancestor.getAttribute("data-href"))) {
        return { kind: "role_link", depth };
      }
      if (ancestor.matches("a[href]") && capturePrimitives.xExactStatusPermalink(ancestor.getAttribute("href"))) {
        return { kind: "anchor", depth };
      }
      if (ancestor.matches("main, body")) return { kind: "not_found" };
    }
    return { kind: ancestor ? "depth_limit" : "not_found" };
  }

  function articleLinkKind(url) {
    if (!url || !["https:", "http:"].includes(url.protocol)) return "other";
    if (url.origin !== "https://x.com") return "external";
    if (/^\/i\/(?:web\/)?status\/\d+\/?$/i.test(url.pathname)) return "internal_status";
    if (capturePrimitives.xExactStatusPermalink(url.href)) return "status";
    if (/^\/[\w]{1,15}\/status\/\d+\/(photo|video)\/\d+\/?$/i.test(url.pathname)) return "status_media";
    if (url.pathname.includes("/status/")) return "other_status_path";
    return /^\/[\w]{1,15}\/?$/.test(url.pathname) ? "single_segment" : "other";
  }

  function inspectXArticleLinks(article) {
    if (article.tagName !== "ARTICLE") return null;
    const links = article.querySelectorAll('a[href], [role="link"][data-href]');
    const checked = Math.min(links.length, 24);
    const quote = findQuotedPostContainer(article);
    const groups = new Map();
    const statusIDs = new Set();
    for (let index = 0; index < checked; index++) {
      const link = links[index];
      const anchor = link.matches("a[href]");
      const url = URL.parse(link.getAttribute(anchor ? "href" : "data-href"), article.baseURI);
      const kind = articleLinkKind(url);
      const body = link.closest(xContentRootSelector);
      const region = quote?.contains(link) ? "quote" : link.closest("article") !== article ? "nested_article"
        : body && article.contains(body) ? "body" : "article";
      const time = Boolean(link.querySelector("time"));
      const element = anchor ? "anchor" : "role_link";
      const key = [kind, region, time, element].join("/");
      if (!groups.has(key)) groups.set(key, { kind, region, time, element, count: 0 });
      groups.get(key).count++;
      if (region === "article" && (kind === "status" || kind === "internal_status")) {
        statusIDs.add(url.pathname.match(/\/status\/(\d+)/i)[1]);
      }
    }
    return { checked, complete: checked === links.length, distinctArticleStatusIDs: statusIDs.size, groups: [...groups.values()] };
  }

  function xCaptureReadinessRejections(container, { compactText, uniqueElements }) {
    const quote = findQuotedPostContainer(container);
    const hasAuthor = Boolean(findXAuthor(container, { compactText }, quote));
    const identity = resolveIdentity(container, quote);
    if (compactText(findXTextRoot(container, quote)?.innerText)) {
      if (identity && identity.status !== "identified") {
        return { missingAuthor: !hasAuthor, missingPermalink: true };
      }
      return hasAuthor ? null : { missingAuthor: true };
    }
    const hasPermalink = Boolean(identity ? identity.permalink : ownPostURL(container, quote));
    const quoteIdentity = quote && resolveIdentity(quote, undefined, true);
    const quotePermalink = quoteIdentity ? quoteIdentity.permalink : quote && ownPostURL(quote);
    const hasQuote = Boolean(quote && ((!identity && !wrappedPostPermalink(container)) ||
      (quotePermalink && statusID(quotePermalink) !== statusID(identity?.permalink) && findXAuthor(quote, { compactText }) &&
        (compactText(findXTextRoot(quote)?.innerText) ||
          detectXExpectedMediaKinds(quote, { uniqueElements }).length > 0))));
    const hasMediaOrQuote = hasQuote ||
      detectXExpectedMediaKinds(container, { excludeRoot: quote, uniqueElements }).length > 0;
    if (hasPermalink && hasMediaOrQuote) return hasAuthor ? null : { missingAuthor: true };
    return {
      missingAuthor: !hasAuthor,
      missingText: true,
      missingMediaOrQuote: !hasMediaOrQuote,
      missingPermalink: !hasPermalink,
    };
  }

  function assessXReadiness(context) {
    if (context.state === "feed_empty" && context.visibleStructuralCandidateCount > 0) {
      return { state: "feed_hydrating", diagnosis: "post_evidence_unhydrated" };
    }
    if (context.state === "selector_mismatch" &&
        context.feedRootPresent === true &&
        context.documentReadyState === "complete" &&
        context.structuralCandidateCount === 0) {
      return {
        state: "selector_mismatch",
        diagnosis: "feed_shell_unhydrated",
        recovery: {
          action: "recreate_managed_surface",
          reason: "feed_shell_unhydrated",
          maxAttempts: 1,
        },
      };
    }
    return {
      state: context.state,
      diagnosis: context.state === "loading" ? "navigation_incomplete" : "readiness_observed",
    };
  }

  function engagementCounts(container) {
    const result = {};
    for (const kind of ["reply", "retweet", "like", "bookmark"]) {
      const value = container.querySelector(`[data-testid="${kind}"]`)?.getAttribute("aria-label") ?? "";
      const count = value.match(/[\d,.]+/)?.[0];
      if (count) result[kind === "retweet" ? "repost" : kind] = count;
    }
    return result;
  }

  function extractXRecoveryCandidates(container, {
    excludeRoot,
    collectRootCandidates,
    uniqueElements,
  }) {
    return xMediaRoots(container, { excludeRoot, uniqueElements }).flatMap(({ root, kind }) =>
      collectRootCandidates(root, {
        kind,
        alt: root.getAttribute?.("aria-label") ||
          root.closest?.('a[aria-label]')?.getAttribute?.("aria-label") || "",
      }));
  }

  function detectXExpectedMediaKinds(container, { excludeRoot, uniqueElements }) {
    return xMediaRoots(container, { excludeRoot, uniqueElements }).map(({ kind }) => kind);
  }

  function observeXMediaEvidence(container, { candidateId, excludeRoot, uniqueElements, collectRootCandidates }) {
    const roots = xMediaRoots(container, { excludeRoot, uniqueElements, includeNativeVideo: true });
    const ownerId = /^x:status:(\d+)$/.exec(candidateId ?? "")?.[1];
    const matchesOwner = () => Boolean(ownerId && statusID(ownPostURL(container)) === ownerId);
    const confirmed = matchesOwner() ? roots.filter(({ root }) => {
      const photoLink = root.closest?.(photoPermalinkSelector);
      if (photoLink && statusID(canonicalizeXPermalink(photoLink.href)) !== ownerId) return false;
      return root.matches?.([
        '[data-testid="tweetPhoto"]', photoPermalinkSelector, explicitVideoSelector,
        linkCardMediaSelector, xArticleMediaSelector, wrappedPhotoSelector, wrappedVideoPosterSelector,
      ].join(","));
    }) : [];
    return {
      expectedKinds: confirmed.map(({ kind }) => kind),
      ambiguous: roots.length > confirmed.length,
      matchesOwner,
      readAvailableCandidates: () => confirmed.length && matchesOwner()
        ? confirmed.slice(0, 20).flatMap(({ root, kind }) =>
          collectRootCandidates(root, { kind, excludeRoot }).filter((item) => isXPostMedia(item.url)))
        : [],
    };
  }

  function isXPostMedia(value) {
    try {
      const url = new URL(value);
      return url.origin === "https://pbs.twimg.com" && !url.username && !url.password &&
        /^\/(?:media|card_img|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\//.test(url.pathname);
    } catch {
      return false;
    }
  }

  function xMediaRoots(container, { excludeRoot, uniqueElements, includeNativeVideo = false }) {
    const videoSelector = [
      '[data-testid="previewInterstitial"]',
      '[data-testid="videoPlayer"]',
      '[data-testid="videoComponent"]',
      '[aria-label*="Video" i]',
      ...(includeNativeVideo || wrappedPostPermalink(container) ? ["video", wrappedVideoPosterSelector] : []),
    ].join(",");
    const roots = uniqueElements([
      ...container.querySelectorAll('[data-testid="tweetPhoto"]'),
      ...container.querySelectorAll(photoPermalinkSelector),
      ...container.querySelectorAll(videoSelector),
      ...container.querySelectorAll('a[aria-label][href] img, a[aria-label][href] [style*="/card_img/"]'),
      ...container.querySelectorAll(xArticleMediaSelector),
      ...(wrappedPostPermalink(container) ? container.querySelectorAll(wrappedPhotoSelector) : []),
    ]).filter((root) => !excludeRoot?.contains?.(root));
    return roots.map((root) => {
      const videoRoot = root.matches?.(videoSelector) || root.closest?.(videoSelector);
      return { root, kind: videoRoot ? "video" : "image" };
    });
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
    ...srcsetUrls,
  ].filter(Boolean))];
}


  function resolveIdentity(container, excludeRoot = findQuotedPostContainer(container), allowQuoteAnchors = false) {
    return globalThis.AkuXDOMShadow?.resolveIdentity?.(container, registry.get("x"), excludeRoot, allowQuoteAnchors);
  }

  function ownPostURL(container, quote = findQuotedPostContainer(container)) {
    const shared = resolveIdentity(container, quote);
    if (shared) return shared.permalink;
    const wrapped = wrappedPostPermalink(container);
    if (wrapped) return wrapped;
    const times = [...(container.querySelectorAll?.("time") ?? [])];
    const urls = times.filter((time) => !quote?.contains?.(time))
      .map((time) => canonicalizeXPermalink(time.closest?.("a[href]")?.href)).filter(Boolean);
    return [...new Set(urls)].length === 1 ? urls[0] : null;
  }

  function statusID(url) { return String(url || "").match(/\/status\/(\d+)/)?.[1] || ""; }

  function estimateXTimestamp(value, capturedAt) {
    const text = String(value ?? "").trim().replace(/^[·•]\s*|\s*[·•]$/g, "");
    const match = /^(\d{1,4})\s*([smhdw])$/i.exec(text);
    const now = /^now$/i.test(text);
    const capturedMs = Date.parse(capturedAt);
    if ((!match && !now) || match && Number(match[1]) < 1 || !Number.isFinite(capturedMs)) return null;
    const unit = now ? "s" : match[2].toLowerCase();
    const duration = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[unit];
    return { publishedAt: new Date(capturedMs - (now ? 0 : Number(match[1])) * duration).toISOString(),
      source: "relative_text_estimate", estimated: true,
      precision: { s: "second", m: "minute", h: "hour", d: "day", w: "week" }[unit], text, capturedAt };
  }

  function timestampPresentation(value) {
    return { timestampSource: value.source, timestampEstimated: value.estimated,
      timestampPrecision: value.precision,
      ...(value.text ? { timestampText: value.text } : {}),
      ...(value.estimated ? { timestampCapturedAt: value.capturedAt } : {}) };
  }

  // A rendered clock is not proof of the browser's timezone. Accept only a
  // complete English date with an explicit UTC/GMT or numeric offset in text.
  function parseXAbsoluteDateText(value) {
    const text = String(value ?? "").trim().replace(/\s+/g, " ");
    if (text.length > 128) return null;
    const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))? (AM|PM) · (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4})(?: (Z|UTC|GMT|(?:UTC|GMT)?[+-]\d{2}:?\d{2}))?$/i.exec(text);
    if (!match) return null;
    const [, hourText, minuteText, secondText, period, monthText, dayText, yearText, zone] = match;
    const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText ?? 0);
    const month = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(monthText.toLowerCase());
    const day = Number(dayText), year = Number(yearText);
    if (hour < 1 || hour > 12 || minute > 59 || second > 59 || year < 1000) return null;
    const local = new Date(Date.UTC(year, month, day, hour % 12 + (period.toUpperCase() === 'PM' ? 12 : 0), minute, second));
    if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month || local.getUTCDate() !== day) return null;
    if (!zone) return { text, publishedAt: null };
    let offset = 0;
    const numeric = /^(?:UTC|GMT)?([+-])(\d{2}):?(\d{2})$/i.exec(zone);
    if (numeric) {
      const hours = Number(numeric[2]), minutes = Number(numeric[3]);
      if (hours > 14 || minutes > 59 || hours === 14 && minutes !== 0 || numeric[1] === '-' && hours === 0 && minutes === 0) return null;
      offset = (hours * 60 + minutes) * (numeric[1] === '-' ? -1 : 1);
    }
    return { text, publishedAt: new Date(local.getTime() - offset * 60000).toISOString(), precision: secondText ? "second" : "minute" };
  }

  // Only an identified post's own timestamp anchor or owned author header can
  // supply time. Post text, quotes and surrounding articles have no authority.
  function extractXTimestamp(container, { permalink, capturedAt = new Date().toISOString(), allowQuoteAnchors = false } = {}) {
    const unavailable = source => ({ publishedAt: null, source, estimated: false, precision: "unknown" });
    const quote = findQuotedPostContainer(container);
    const identity = resolveIdentity(container, quote, allowQuoteAnchors);
    const owner = canonicalizeXPermalink(permalink || identity?.permalink || ownPostURL(container, quote));
    if (!owner || identity && (identity.status !== "identified" || identity.permalink !== owner)) return unavailable("unavailable");
    const wrapped = wrappedPostPermalink(container);
    if (wrapped && wrapped !== owner) return unavailable("unavailable");
    const body = findXTextRoot(container, quote);
    const isOwn = node => !quote?.contains?.(node) && !body?.contains?.(node) &&
      (!node.closest?.("article") || node.closest("article") === (container.matches?.("article") ? container : container.closest?.("article")));
    const headers = [...container.querySelectorAll(`${legacyAuthorSelector}, .x-middot-group`)].filter(isOwn);
    const native = new Map();
    for (const time of container.querySelectorAll("time")) {
      if (!isOwn(time)) continue;
      const anchor = time.closest?.("a[href]");
      const anchorURL = canonicalizeXPermalink(anchor?.href);
      const inHeader = headers.some(header => header.contains(time));
      if (anchor ? anchorURL !== owner : !inHeader) continue;
      const value = time.getAttribute?.("datetime") || time.dateTime;
      const ms = value ? Date.parse(value) : NaN;
      if (Number.isFinite(ms)) native.set(ms, new Date(ms).toISOString());
    }
    if (native.size > 1) return unavailable("conflicting_native_time");
    if (native.size === 1) return { publishedAt: native.values().next().value,
      source: "native_datetime", estimated: false, precision: "exact" };
    const relative = new Map();
    for (const header of headers) {
      const nodes = [...header.querySelectorAll("time, span, a"),
        ...[...(header.childNodes ?? [])].filter(node => node.nodeType === 3)];
      for (const node of nodes) {
        if (!isOwn(node)) continue;
        const anchor = node.closest?.("a[href]");
        if (anchor && canonicalizeXPermalink(anchor.href) !== owner || node.querySelector?.("a[href]")) continue;
        const estimate = estimateXTimestamp(node.textContent ?? node.innerText ?? node.nodeValue, capturedAt);
        if (estimate) relative.set(estimate.publishedAt, estimate);
      }
    }
    if (relative.size > 1) return unavailable("conflicting_relative_time");
    if (relative.size === 1) return relative.values().next().value;
    // Additive detail-page fallback. Never let a quote, reply, body link, media
    // route or unrelated page provide the requested primary post's date.
    const route = canonicalizeXPermalink(typeof window === "object" ? window.location?.href : globalThis.location?.href);
    if (route !== owner || allowQuoteAnchors) return unavailable("unavailable");
    const absolute = new Map();
    for (const anchor of [...container.querySelectorAll('a[href]')].slice(0, 128)) {
      if (!isOwn(anchor) || anchor.querySelector?.('a[href]') || canonicalizeXPermalink(anchor.href) !== owner) continue;
      try { if (new URL(anchor.href).pathname !== new URL(owner).pathname) continue; } catch { continue; }
      const parsed = parseXAbsoluteDateText(anchor.textContent ?? anchor.innerText);
      if (parsed) absolute.set(parsed.publishedAt ?? parsed.text, parsed);
    }
    if (absolute.size > 1) return unavailable("conflicting_absolute_time");
    const date = absolute.values().next().value;
    if (!date?.publishedAt) return { ...unavailable("unavailable"), ...(date ? { text: date.text } : {}) };
    return { publishedAt: date.publishedAt, source: "absolute_date_anchor", estimated: false, precision: date.precision, text: date.text };
  }

  // Reply target identity must be explicit. Account mentions and card adjacency
  // cannot identify the replied-to post.
  function replyEvidence(container, compactText, recordReplyDOM) {
    const ownID = statusID(ownPostURL(container));
    const observedID = globalThis.AkuXMediaEvidenceRuntime?.lookupReplyTo?.(`x:status:${ownID}`);
    if (observedID && observedID !== ownID) return {
      permalink: `https://x.com/i/status/${observedID}`, provenance: "observed_response", text: "",
    };
    const quote = findQuotedPostContainer(container);
    const markers = [...(container.querySelectorAll?.('[data-testid="replyingTo"], [data-testid="replying-to"], div[dir="ltr"]') ?? [])]
      .filter((node) => !quote?.contains?.(node)
        && !node.closest?.('[data-testid="tweetText"], [data-testid="User-Name"]')
        && !node.querySelector?.('[data-testid="tweetText"]')
        && /^(?:Replying to|Membalas)\b/i.test(compactText(node.innerText))
        && compactText(node.innerText).length <= 300);
    if (!markers.length) {
      recordReplyDOM?.("missing");
      return null;
    }
    const urls = [...new Set(markers.flatMap((node) => [...node.querySelectorAll('a[href*="/status/"]')])
      .map((node) => canonicalizeXPermalink(node.href)).filter((url) => url && statusID(url) !== ownID))];
    recordReplyDOM?.(urls.length === 1 ? "parent_found" : urls.length ? "ambiguous" : "marker_only");
    return { permalink: urls.length === 1 ? urls[0] : "", provenance: "observed_dom", text: compactText(markers[0].innerText) };
  }

  function extractXDirectContext(_container, { permalink, quotedPost }) {
    const capturedAt = new Date().toISOString();
    const relations = [];
    const ownID = statusID(permalink);
    if (quotedPost && (!quotedPost.permalink || statusID(quotedPost.permalink) !== ownID)) {
      relations.push({ kind: "quotes", provenance: "observed_dom", capturedAt,
        target: { kind: "post", id: statusID(quotedPost.permalink), permalink: quotedPost.permalink || "",
          author: quotedPost.author || "", text: quotedPost.text || "", hasMedia: Boolean(quotedPost.media?.length),
          availability: quotedPost.text || quotedPost.media?.length ? "captured" : "reference_only" } });
    }
    return relations;
  }

  function extractXReplyContext(container, { compactText, structuredText, permalink, recordReplyDOM }) {
    const reply = replyEvidence(container, compactText, recordReplyDOM);
    if (!reply) return null;
    const id = statusID(reply.permalink);
    if (id && id === statusID(permalink)) return null;
    const candidates = id ? [...(document.querySelectorAll?.('article[data-testid="tweet"]') ?? [])]
      .filter((node) => node !== container && (!node.getClientRects || node.getClientRects().length > 0) && statusID(ownPostURL(node)) === id) : [];
    const parent = candidates.length === 1 ? candidates[0] : null;
    const textNode = parent?.querySelector('[data-testid="tweetText"]');
    const text = textNode ? (structuredText?.(textNode) || compactText(textNode.innerText)).slice(0, 4000) : "";
    return { provenance: reply.provenance, capturedAt: new Date().toISOString(), observedText: reply.text,
      target: { kind: "post", id, permalink: reply.permalink, text,
        author: compactText(parent?.querySelector('[data-testid="User-Name"]')?.innerText).slice(0, 300),
        availability: text ? "captured" : "reference_only" } };
  }

  function alternatePostPermalink(container, quote) {
    const wrapped = wrappedPostPermalink(container);
    if (wrapped) return wrapped;
    const listURLs = capturePrimitives.xHomeListPermalinks(container);
    if (listURLs.length) return listURLs.length === 1 ? listURLs[0] : null;
    const identity = resolveIdentity(container, quote);
    return ["detail_date_anchor", "home_header_anchor"].includes(identity?.source) ? identity.permalink : null;
  }

  function findXTextRoot(container, quote = findQuotedPostContainer(container)) {
    return firstOwnElement(container, legacyTextSelector, quote) ??
      firstOwnElement(container, xArticleRootSelector, quote) ??
      (alternatePostPermalink(container, quote) ? firstOwnElement(container, wrappedTextSelector, quote) : null);
  }

  function findWrappedExpansionButton(root, direction) {
    if (!root?.matches?.(wrappedTextSelector)) return null;
    // The wrapped layout renders the control as the last direct element in
    // the post body. A button elsewhere in the article is not a text control.
    const button = root.lastElementChild;
    if (!button?.matches?.('button[type="button"]')) return null;
    const label = (button.innerText || button.textContent || "").trim().toLowerCase();
    return label === (direction === "more" ? "show more" : "show less") ? button : null;
  }

  function readXText(root, { compactText, structuredText }) {
    if (!root) return "";
    const control = findWrappedExpansionButton(root, "more") ?? findWrappedExpansionButton(root, "less");
    if (control) return capturePrimitives.structuredText(root, control);
    return typeof structuredText === "function" ? structuredText(root) : compactText(root.innerText ?? root.textContent);
  }

  function findXAuthor(container, { compactText }, quote = findQuotedPostContainer(container)) {
    const header = firstOwnElement(container, legacyAuthorSelector, quote);
    const legacy = compactText(header?.innerText);
    if (legacy) {
      const profiles = [...(header.querySelectorAll?.("a[href]") ?? [])]
        .filter((anchor) => !quote?.contains?.(anchor) && /^https:\/\/x\.com\/[\w]{1,15}\/?$/i.test(anchor.href));
      const profileURLs = new Set(profiles.map((anchor) => anchor.href.replace(/\/$/, "").toLowerCase()));
      const names = profileURLs.size === 1
        ? profiles.map((anchor) => compactText(anchor.innerText)).filter(Boolean) : [];
      // Some legacy headers expose only a combined display name, handle, and relative age.
      const displayName = /^(.+?) @[\w]{1,15} · \d+[smhd]$/i.exec(legacy)?.[1];
      return (preferredXAuthorName(names) || displayName || legacy).slice(0, 300);
    }
    const permalink = alternatePostPermalink(container, quote);
    const handle = permalink && new URL(permalink).pathname.split("/")[1].toLowerCase();
    if (!handle || handle === "i") return "";
    const profile = `https://x.com/${handle}`;
    const body = findXTextRoot(container, quote);
    const profileNames = (selector) => [...container.querySelectorAll(selector)]
      .filter((anchor) => !quote?.contains?.(anchor) && !body?.contains?.(anchor) &&
        anchor.href?.replace(/\/$/, "").toLowerCase() === profile)
      .map((anchor) => compactText(anchor.innerText)).filter(Boolean);
    const headerNames = profileNames(wrappedAuthorSelector);
    const names = headerNames.length ? headerNames : profileNames("a[href]");
    return preferredXAuthorName(names).slice(0, 300);
  }

  function preferredXAuthorName(names) {
    return names.find((name) => !name.startsWith("@")) ?? names[0] ?? "";
  }

  function isXTextRoot(element) {
    const testId = element.getAttribute?.("data-testid");
    return testId === "tweetText" || testId === "twitterArticleReadView" ||
      Boolean(element.matches?.(xContentRootSelector));
  }
})();
