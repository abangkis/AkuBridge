(() => {
  const registry = globalThis.AkuSourceAdapters;
  if (!registry) throw new Error("AkuBridge source-adapter runtime was not loaded.");

  const selectors = [
    '[data-testid="mainFeed"] [role="listitem"]',
    '[data-view-name="feed-full-update"]',
    ".feed-shared-update-v2",
    'main [role="listitem"]',
    'main [data-urn*="activity"]',
    'main [data-id*="activity"]',
    "main article",
  ];
  const actorAvatarSelector = [
    'a[href*="/in/"] img',
    'a[href*="/company/"] img',
    'a[href*="/school/"] img',
    'a[href*="/showcase/"] img',
  ].join(", ");

  function linkedinFreshnessPrimaryIdentity(post) {
    if (typeof post?.id !== "string" || typeof post?.permalink !== "string") return null;
    const idMatch = /^linkedin:(activity|ugcpost|share):(\d{5,30})$/.exec(post.id);
    if (!idMatch) return null;
    const urnType = idMatch[1] === "ugcpost" ? "ugcPost" : idMatch[1];
    const expectedPermalink =
      `https://www.linkedin.com/feed/update/urn:li:${urnType}:${idMatch[2]}/`;
    if (post.permalink !== expectedPermalink) return null;
    return { id: post.id, permalink: expectedPermalink };
  }

  const baseMediaEvidenceRuntime = globalThis.AkuMediaPostProcessor?.createEvidenceRuntime?.({
    source: "linkedin",
    candidateIdFromContainer: linkedinCandidateIdFromContainer,
    normalizeCandidateId: (value) => linkedinPlatformIdFromCandidates([value]),
    normalizeMedia: normalizeLinkedInStructuredMedia,
    ttlMs: 10 * 60 * 1_000,
  }) ?? null;
  const mediaEvidenceRuntime = baseMediaEvidenceRuntime ? Object.freeze({
    ...baseMediaEvidenceRuntime,
    ingestStructured: ingestLinkedInMedia,
  }) : null;
  const liveMediaScans = new WeakMap();

  registry.register({
    source: "linkedin",
    version: "linkedin-dom-v26",
    maxBlocksPerSnapshot: 8,
    scrollContext: "nearest_scrollable",
    scrollRootSelectors: Object.freeze(['[data-testid="mainFeed"]', "main", "#workspace"]),
    contentExpansion: Object.freeze({
      buttonSelector: '[data-testid="expandable-text-button"]',
      // Both More and Less can be descendants of navigable links.
      ownsButton: (container, button) => !button.closest?.("a[href], area[href]") &&
        ownsPostNode(container, button) && Boolean(primaryBody(container)?.contains?.(button)),
      createRestoreGuard,
      restorable: true,
      verifyTextOverflow: true,
      attempts: 10,
      intervalMs: 40,
    }),
    avatarFallbackSelectors: Object.freeze([
      ".update-components-actor__avatar-image",
      ".feed-shared-actor__avatar-image",
      '[data-view-name="feed-actor-image"] img',
      ".update-components-actor img",
      ".feed-shared-actor img",
    ]),
    resolvePostIdentity,
    recapture: Object.freeze({
      applies: mode => mode === "recapture_media",
      id: detailId, probeIdentity, select: selectDetailCandidate, reject: rejectDetailBlock,
      prepareVideo: prepareLinkedInCoverRecovery,
      availability: () => /^\/404\/?$/i.test(window.location.pathname)
        ? { state: "source_unavailable", message: "LinkedIn did not find the requested post." } : null,
    }),
    ownsPostNode,
    isCandidateVisible,
    assessFinalScroll,
    snapshotOptions: ({ actions, delivery }) => ({ actions, ...(delivery ? { recoveryHistory: new WeakMap() } : {}) }),
    continuation: Object.freeze({
      enabled: frame => frame.seq === 1 || frame.stream === true,
      begin: (payload, plan, io) => globalThis.AkuLinkedInContinuation.begin(payload, plan, io),
      remember: (...args) => globalThis.AkuLinkedInContinuation.remember(...args),
      finalScroll({ recovery, discovered, allowRepeat, ...sample }) {
        const repeated = allowRepeat && recovery && discovered === 0 && recovery.repeatedFrontier(sample.snapshot);
        const decision = assessFinalScroll({ ...sample, repeated });
        const stop = decision === "same_card" ? "covered_by_captured_card"
          : decision === "repeated_frontier" ? decision : null;
        return { decision, stop };
      },
    }),
    estimateRelativeTimestamp: (timestampText, capturedAt) =>
      globalThis.AkuLinkedInTimestampPolicy?.estimateFromRelativeText(timestampText, capturedAt) ?? null,
    recoverPermalinks: recoverLinkedInPermalinks,
    validateRecoveredPermalink: validateLinkedInRecoveredPermalink,
    mediaHosts: Object.freeze(["licdn.com"]),
    structuredMediaEvidence: Object.freeze({
      payloadField: "linkedinStructuredMediaEvidence",
      runtime: () => mediaEvidenceRuntime,
      coverageKey: "linkedinStructuredMediaEvidence",
      label: "LinkedIn media evidence",
    }),
    platformIdFromCandidates: linkedinPlatformIdFromCandidates,
    ownership: {
      roles: ["primary","asset","comment","repost"],
      pairMedia: pairLinkedInMedia,
      capture: "recheck",
    },
    qualityProfile: "social-post-v2",
    evidenceProfile: Object.freeze({
      contentFamily: "feed_post",
      modalities: Object.freeze(["text", "image", "video", "attachment", "quoted_post"]),
    }),
    qualitySelectors: Object.freeze({
      author: 'button[aria-label^="Open control menu for post by"], '
        + '.update-components-actor__name, .feed-shared-actor__name, '
        + '[data-view-name="feed-actor-name"]',
      avatar: '.update-components-actor__avatar-image, '
        + '.feed-shared-actor__avatar-image, '
        + '[data-view-name="feed-actor-image"] img, '
        + '.update-components-actor img, .feed-shared-actor img, '
        + actorAvatarSelector,
      content: '[data-testid="expandable-text-box"]',
      media: '.update-components-image, .feed-shared-image, '
        + 'video, [data-test-document-container], '
        + 'iframe[title*="document" i]',
      timestamp: "time",
    }),
    feedIdentity: Object.freeze({
      matchesFeedURL: value => globalThis.AkuSourceFeedRoutes?.matchesManagedFeed("linkedin", value) === true,
      primaryIdentity: linkedinFreshnessPrimaryIdentity,
    }),
    freshness: Object.freeze({
      version: "linkedin-freshness-v3",
      verification: Object.freeze({
        enabled: true,
        version: "linkedin-worker-freshness-v1",
      }),
      wakeWhenBackground: true,
      settledWakeIsCurrent: true,
      wakeObservationMs: 4_000,
      stableNewFeedMs: 1_500,
      probeIntervalMs: 250,
      revealSupported: true,
      revealObservationMs: 12_000,
      rejectInsideFeedCandidate: true,
      pendingContentPattern: /^(?:new posts?|show new posts?)$/i,
    }),
    mediaAcquisition: Object.freeze({
      version: "linkedin-media-acquisition-v3",
      maxAttempts: 1,
      settleMs: 900,
      quietRecovery: "bounded_dom",
      detectExpectedKinds: detectLinkedInExpectedMediaKinds,
      isComplete: linkedInMediaComplete,
      selectDOMPlayback: selectLinkedInDOMPlayback,
      createOwnerGuard: linkedInOwnerGuard,
      allowDeferred(block, incoming) {
        if (block.mediaRecovery?.linkedInEmbedVideo) return false;
        // Deferred lookups are keyed by post, not by player. Do not let a
        // later candidate displace a complete, owned player on that post.
        const playing = block.media?.filter(item => item.kind === "video" && item.playbackUrl) ?? [];
        if (block.platformId && playing.length) {
          const asset = linkedInAsset(playing[0].playbackUrl);
          if (!asset || playing.length !== 1 || incoming.length !== 1 || linkedInAsset(incoming[0].playbackUrl) !== asset) return false;
        }
        // Embed recovery cannot use a different asset from a page-wide cache.
        if (block.presentation?.permalinkSource !== "embed_urn") return true;
        return block.media?.length === 1 && incoming.length === 1 &&
          (block.media[0].posterUrl || block.media[0].url) === incoming[0].posterUrl;
      },
      createAttemptLog(proof) {
        const attempts = [];
        return {
          fields: { linkedinAttempts: attempts }, attempts,
          guard(reason) {
            attempts.push({ path: proof?.url ? "embed" : "direct", stage: "guard",
              elapsedMs: 0, players: 0, candidates: 0, reason });
          },
        };
      },
      extractStructuredCandidates: collectLinkedInStructuredMediaCandidates,
      extractCandidates: extractLinkedInRecoveryCandidates,
    }),
    matchesPage: () => window.location.hostname === "www.linkedin.com",
    loginRequired: () => (
      /\/login|\/uas\/login/i.test(window.location.pathname) ||
      Boolean(document.querySelector('input[name="session_key"], form[action*="login"]'))
    ),
    feedRootPresent: () => Boolean(
      document.querySelector('[data-testid="mainFeed"], #workspace main, main'),
    ),
    discoverCandidates: ({ compactText, uniqueElements, recaptureTarget = null }) => {
      detailBindings = null;
      const matches = selectors.map(selector => [...document.querySelectorAll(selector)]);
      const selectorCounts = Object.fromEntries(selectors.map((selector, i) => [selector, matches[i].length]));
      const semantic = filterCandidates(uniqueElements(matches.flat()));
      const actionAnchored = actionAnchoredCandidates(compactText, uniqueElements);
      const detail = recaptureTarget === null ? null : {};
      return {
        candidates: recaptureTarget === null
          ? uniqueElements([...semantic, ...actionAnchored]).filter(isPrimaryCard)
          : detailCandidates(semantic, actionAnchored, recaptureTarget, uniqueElements, detail),
        ...(detail && { linkedInDetail: detail }),
        semanticCandidateCount: semantic.length,
        actionAnchoredCandidateCount: actionAnchored.length,
        strategy: selectors.find((selector) => selectorCounts[selector] > 0) ??
          (actionAnchored.length > 0 ? "action_anchored" : "none"),
        selectorCounts,
      };
    },
    extractSemantics: (container, { compactText, normalizeHttpUrl }) => {
      const banner = interactionBanner(container, compactText);
      const relationshipType = /\breposted\b/i.test(banner?.text || "") ? "repost" : "original";
      const parentPermalink = relationshipType === "repost" ? repostParent(container) : null;
      return {
        contentKind: firstOwned(container, "video")
          ? "video"
          : firstOwned(container, '[data-test-document-container], iframe[title*="document" i]')
            ? "document"
            : "post",
        relationshipType,
        parentPermalink,
        engagement: engagementCounts(container, compactText),
      };
    },
    findAuthor: (container, { compactText }) => postAuthor(container, compactText),
    contentRootSelector: '[data-testid="expandable-text-box"]',
    resolveContentRoot: primaryBody,
    extractText: (container, { compactText, structuredText }) => {
      const body = primaryBody(container);
      if (!body) return "";
      const clean = authoredContent(body);
      return structuredText ? structuredText(clean) : compactText(clean.innerText || clean.textContent);
    },
    extractDirectContext: extractLinkedInDirectContext,
    lookupActorComments(container, target, actorUrl, helpers) {
      const expected = detailId(target);
      const identity = resolvePostIdentity(container);
      if (!expected || detailId(window.location.href) !== expected || identity.status !== "identified" ||
          identity.id !== expected || !actorUrl || profileIdentity(actorUrl) !== actorUrl) return null;
      return extractActorComments(container, helpers, { actor: { url: actorUrl }, text: "" })
        .filter(v => v.matchBasis === "actor_profile" && v.target.text?.trim());
    },
    extractPresentation: (container, { compactText, normalizeHttpUrl }) => {
      const author = postAuthor(container, compactText);
      const lines = String(container.innerText ?? "")
        .split(/\n+/)
        .map((line) => compactText(line))
        .filter(Boolean);
      const authorIndex = lines.findIndex((line) => line === author);
      const beforeAuthor = authorIndex >= 0 ? lines.slice(0, authorIndex) : [];
      const afterAuthor = authorIndex >= 0 ? lines.slice(authorIndex + 1) : [];
      const socialContext = beforeAuthor.find((line) =>
        /\b(?:likes?|reposted|commented(?:\s+on)?|celebrates?|supports?)(?:\s+this)?$/i.test(line),
      ) ?? "";
      const connectionIndex = afterAuthor.findIndex((line) =>
        /^(?:[\u2022\u00b7]\s*)?(?:1st|2nd|3rd\+?)$/i.test(line),
      );
      const connectionDegree = connectionIndex >= 0
        ? afterAuthor[connectionIndex].replace(/^[\u2022\u00b7]\s*/, "")
        : "";
      // Do not promote a comment's relative time when the main header has none.
      const policy = globalThis.AkuLinkedInPermalinkPolicy;
      const nestedLines = new Set(policy ? [...container.querySelectorAll(
        [policy.excludedSelector, policy.authoredBodySelector, policy.primaryCardSelector].join(", "),
      )].flatMap(node => String(node.innerText ?? "").split(/\n+/).map(compactText)) : []);
      const timestampLine = afterAuthor.find(line =>
        /^\d+\s*(?:m|h|d|w|mo|yr)s?\b/i.test(line) && !nestedLines.has(line),
      ) ?? "";
      const timestampText = timestampLine.replace(/\s*[\u2022\u00b7]\s*$/, "");
      const timestampIndex = timestampLine ? afterAuthor.indexOf(timestampLine) : -1;
      const headline = afterAuthor
        .slice(connectionIndex >= 0 ? connectionIndex + 1 : 0, timestampIndex >= 0 ? timestampIndex : undefined)
        .find((line) => !/^(?:Follow|Connect|\d+ followers?)$/i.test(line)) ?? "";
      const attributionText = afterAuthor.find((line) =>
        /\b(?:Promoted|Partnership with)\b/i.test(line) || /^with\s+.+?\s*[\u2022\u00b7]/i.test(line),
      ) ?? "";
      const adEvidence = extractLinkedInAdEvidence(container, afterAuthor);
      const socialAvatar = socialContext
        ? [...container.querySelectorAll('a[href*="/in/"] img')]
            .find((image) => {
              const rect = image.getBoundingClientRect();
              return rect.width > 0 && rect.width <= 36 && rect.height > 0 && rect.height <= 36;
            })
        : null;
      return {
        socialContext,
        socialContextAvatarUrl: normalizeHttpUrl(socialAvatar?.currentSrc || socialAvatar?.src),
        headline,
        attributionText,
        connectionDegree,
        timestampText,
        timestampAvailability: timestampLine
          ? "relative_text"
          : adEvidence
            ? "not_exposed_promoted"
            : "unavailable",
        edited: /\bEdited\b/i.test(timestampText),
        promoted: Boolean(adEvidence),
        adLabelVersion: 2,
        ...(adEvidence ? { adEvidence } : {}),
        originSignals: registry.extractOriginSignals(container, {
          source: "linkedin",
          definitions: [
            {
              kind: "platform_ai_label",
              scope: "attached_media",
              labels: ["AI-generated", "Made with AI"],
            },
            {
              kind: "content_credentials",
              scope: "attached_media",
              labels: ["Content Credentials"],
            },
          ],
        }),
      };
    },
    extractAttachments: (container, { compactText, normalizeHttpUrl, normalizeHttpsUrl }) =>
      extractLinkedInAttachments(container, { compactText, normalizeHttpUrl, normalizeHttpsUrl }),
    findAvatar: (container, { compactText, normalizeHttpUrl }) => {
      const author = postAuthor(container, compactText);
      const candidates = [...container.querySelectorAll(actorAvatarSelector)].filter(node => ownsPostNode(container, node));
      const image = candidates.find((candidate) => {
        const alt = compactText(candidate.alt);
        const rect = candidate.getBoundingClientRect();
        return rect.width >= 40 && rect.height >= 40 && (
          /^View .+profile/i.test(alt) &&
          (!author || alt.includes(author.replace(/\s+[\p{Regional_Indicator}\s]+$/u, "")))
        );
      }) ?? candidates.find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.width >= 40 && rect.width <= 80 && rect.height >= 40 && rect.height <= 80;
      });
      return normalizeHttpUrl(image?.currentSrc || image?.src);
    },
    imageSelector: "img",
    shouldSkipImage: (image) => Boolean(image.closest(
      '.update-components-actor, .feed-shared-actor, [data-view-name="feed-actor-image"]',
    )),
  });

  const adHeaderLabelSelector = ".update-components-actor__sub-description, .feed-shared-actor__sub-description";
  const adActorSelector = ".update-components-actor, .feed-shared-actor";
  const adOwnerBoundarySelector = [
    '[data-view-name="feed-full-update"]', ".feed-shared-update-v2", '[role="listitem"]', "article",
    '[data-view-name="feed-shared-update-repost-content"]', ".update-components-mini-update-v2",
    '[data-testid="expandable-text-box"]', '.update-components-text', '.feed-shared-update-v2__description',
    "[data-comment-id]", "[data-commentid]", '[role="comment"]', ".comments-comment-item", "aside",
  ].join(", ");
  const adLabelText = /^(?:Promoted|Sponsored|Dipromosikan)$/i;
  const adActorLinkSelector = 'a[href*="/in/"], a[href*="/company/"], a[href*="/school/"], a[href*="/showcase/"]';

  function extractLinkedInAdEvidence(container, afterAuthor) {
    function ownedByCandidate(node) {
      const boundary = node.closest(adOwnerBoundarySelector);
      return !boundary || boundary === container || !container.contains(boundary);
    }

    function visibleLabel(node) {
      if (!node || !node.getClientRects().length || !ownedByCandidate(node) ||
          node.checkVisibility?.({ visibilityProperty: true }) === false) return null;
      const label = node.innerText?.replace(/\s+/g, " ").trim();
      return adLabelText.test(label) ? { kind: "platform_ad_label", source: "linkedin", label } : null;
    }

    for (const node of container.querySelectorAll(adHeaderLabelSelector)) {
      const actor = node.closest(adActorSelector);
      if (!actor || !container.contains(actor)) continue;
      const evidence = visibleLabel(node.querySelector('[aria-hidden="true"]')) ?? visibleLabel(node);
      if (evidence) return evidence;
    }

    // Company headers can separate the menu from the disclosure. Text only
    // narrows the search. Require a visible, owned label before the post body.
    const [followers, disclosureLine] = afterAuthor.slice(0, 4)
      .filter(line => !/^(?:Follow|Connect)$/i.test(line));
    if (/^\d[\d,. \u00a0\u202f]*\s+(?:followers?|pengikut)$/i.test(followers) &&
        adLabelText.test(disclosureLine)) {
      const body = primaryBody(container);
      if (body) {
        for (const node of container.querySelectorAll("p, span, small, div")) {
          if (node.textContent?.trim() !== disclosureLine ||
              node.compareDocumentPosition(body) !== Node.DOCUMENT_POSITION_FOLLOWING ||
              node.closest('a, button, [role="link"], [role="button"]')) continue;
          const evidence = visibleLabel(node);
          if (evidence) return evidence;
        }
      }
    }

    // The feed can render the actor header without named actor classes. In
    // that layout, the post menu and actor details are siblings above the body.
    const menu = [...container.querySelectorAll(linkedinMenuButtonSelector)].find(ownedByCandidate);
    const header = menu?.parentElement;
    if (!header || header === container || header.querySelector('[data-testid="expandable-text-box"]')) return null;

    const actor = [...header.children].find((child) =>
      [...child.querySelectorAll(adActorLinkSelector)].some((link) => link.innerText?.trim()),
    );
    // The disclosure occupies the trailing metadata row. An actor name or
    // headline followed by regular metadata cannot supply this evidence.
    const disclosure = actor && [...actor.querySelectorAll("p")].findLast((node) =>
      ownedByCandidate(node) && node.getClientRects().length && node.innerText?.trim(),
    );
    if (disclosure?.closest('a, button, [role="link"], [role="button"]')) return null;
    return visibleLabel(disclosure);
  }

  function resolvePostIdentity(container) {
    const shell = boundShell(container);
    if (detailBindings?.has(container) && !shell) return { status: "unverified" };
    return globalThis.AkuLinkedInPermalinkPolicy?.resolvePostIdentity(container, shell) ?? { status: "unverified" };
  }

  function detailId(value) {
    if (typeof value !== "string" || !/^https:\/\/www\.linkedin\.com\//i.test(value)) return null;
    return globalThis.AkuLinkedInPermalinkPolicy?.nativePostFromUrl(value)?.id ?? null;
  }

  const detailCardSelector = 'article, [role="article"], [data-view-name="feed-full-update"], .feed-shared-update-v2';
  const sidePanelSelector = 'aside, [role="complementary"]';
  const recommendationSelector = '[data-view-name*="recommend" i]';

  function detailRejection(main, node, owner, policy) {
    if (!main.contains(node)) return "outsideMain";
    if (node.closest(policy.commentSelector)) return "comment";
    if (node.closest(policy.repostSelector)) return "repost";
    if (node.closest(sidePanelSelector)) return "sidePanel";
    if (node.closest(recommendationSelector)) return "recommendation";
    if (!main.contains(owner)) return "ownerOutsideMain";
    if (!isPrimaryCard(owner)) return "nestedCard";
    if (!ownsPostNode(owner, node)) return "ownershipConflict";
    return null;
  }

  function countDetail(counters, key) {
    counters[key] = Math.min(32, (counters[key] ?? 0) + 1);
  }

  // Structural hints only. Never admit an ancestor or use the page URL as identity.
  function inspectRejectedGroup(node, main, policy, expected, counts) {
    if (node.closest('[data-testid*="comment" i]')) countDetail(counts, "commentTestId");
    if (node.closest(linkedInCommentRootSelector)) countDetail(counts, "commentRoot");
    if (node.closest('[role="comment"], [data-comment-id], [data-commentid]')) countDetail(counts, "commentMarker");
    if (node.querySelector?.("video")) countDetail(counts, "groupVideo");
    if (node.querySelector?.(linkedinMenuButtonSelector)) countDetail(counts, "groupMenu");
    if (node.closest('[role="listitem"]')) countDetail(counts, "listItem");
    if (node.closest(detailCardSelector)) countDetail(counts, "card");
    if (node.closest(policy.primaryCardSelector) === node) countDetail(counts, "selfCard");
    // Stop at the nearest common wrapper of the controls, post menu and video.
    let current = node;
    for (let depth = 0; current && current !== main && depth < 12; depth++, current = current.parentElement) {
      if (!current.querySelector?.("video") || !current.querySelector(linkedinMenuButtonSelector)) continue;
      countDetail(counts, depth === 0 ? "directMenuVideo" : "ancestorMenuVideo");
      if (current.closest(policy.excludedSelector)) countDetail(counts, "excludedWrapper");
      if (current.querySelector(linkedInPostBodySelector)) countDetail(counts, "withBody");
      const identity = resolvePostIdentity(current);
      if (identity.status === "identified") {
        countDetail(counts, identity.id === expected ? "targetIdentity" : "otherIdentity");
      } else if (identity.status === "missing") countDetail(counts, "missingIdentity");
      else countDetail(counts, "uncertainIdentity");
      break;
    }
  }

  // Set only during detail discovery. The shared policy and feed remain strict by default.
  let detailBindings = null;

  function boundShell(item) {
    const binding = detailBindings?.get(item);
    if (!binding) return null;
    const { main, group, shell, expected } = binding;
    const policy = globalThis.AkuLinkedInPermalinkPolicy;
    return detailId(window.location.href) === expected && main === document.querySelector("main") &&
      main.contains(item) && item.contains(group) && item.isConnected !== false &&
      group.closest(policy.primaryCardSelector) === item && !item.parentElement?.closest?.(policy.primaryCardSelector) &&
      group.closest(policy.excludedSelector) === shell && shell.matches(policy.commentTestId) &&
      !group.closest(policy.commentBoundary + ", " + policy.repostSelector + ", " + sidePanelSelector + ", " + recommendationSelector)
      ? shell : null;
  }

  function wrappedDetailItem(group, main, policy, expected, detail) {
    const reject = reason => {
      countDetail(detail.wrapperRejections ??= {}, reason);
      return null;
    };
    const item = group.closest('[role="listitem"]');
    const shell = group.closest(policy.commentTestId);
    if (!item || !shell) return reject("missingWrapper");
    if (shell === item || !shell.contains?.(item)) return reject("markerInsideItem");
    if (group.closest(detailCardSelector) || item.parentElement?.closest?.(policy.primaryCardSelector)) {
      return reject("nestedCard");
    }
    // One owner must contain the same controls, text and video as the action group.
    for (const [selector, reason] of [[linkedinMenuButtonSelector, "menu"], [linkedInPostBodySelector, "body"], ["video", "video"]]) {
      const nodes = item.querySelectorAll(selector);
      if (nodes.length !== 1 || !group.contains(nodes[0]) ||
          !policy.ownsPrimaryNode(item, nodes[0], [], shell)) return reject(reason);
    }
    detailBindings = new WeakMap([[item, { group, shell, main, expected }]]);
    if (boundShell(item) && resolvePostIdentity(item).status === "missing" && recoveryOwner(item)) return item;
    detailBindings = null;
    return reject("unverifiedOwner");
  }

  function detailCandidates(semantic, actions, target, uniqueElements, detail) {
    const expected = detailId(target);
    const main = document.querySelector("main");
    const policy = globalThis.AkuLinkedInPermalinkPolicy;
    detail.routeMatch = Boolean(expected && expected === detailId(window.location.href));
    detail.mainPresent = Boolean(main);
    if (!detail.routeMatch || !main || !policy) return [];
    const roots = [];
    let samples = 0;
    for (const node of uniqueElements([...semantic, ...actions])) {
      // The shortest action group can sit inside the article that owns its menu and video.
      const owner = node.closest(detailCardSelector) ?? node;
      const reason = detailRejection(main, node, owner, policy);
      if (reason) {
        countDetail(detail.rejections ??= {}, reason);
        if (reason !== "outsideMain" && samples++ < 4) {
          inspectRejectedGroup(node, main, policy, expected, detail.structure ??= {});
        }
        continue;
      }
      roots.push(owner);
    }
    const distinct = uniqueElements(roots);
    if (!distinct.length && detail.structure && main.querySelector) {
      // A video elsewhere in main can be unrelated to the rejected action group.
      const video = main.querySelector("video");
      if (main.querySelector(linkedinMenuButtonSelector)) countDetail(detail.structure, "mainMenu");
      if (video) {
        countDetail(detail.structure, "mainVideo");
        if (video.closest(policy.excludedSelector)) countDetail(detail.structure, "excludedVideo");
        if (video.closest(detailCardSelector)) countDetail(detail.structure, "cardVideo");
      }
    }
    if (!distinct.length && !semantic.length && actions.length === 1 && detail.rejections?.comment === 1) {
      const item = wrappedDetailItem(actions[0], main, policy, expected, detail);
      if (item) {
        distinct.push(item);
        detail.wrappedItemCount = 1;
      }
    }
    const verified = [], pending = [];
    for (const owner of distinct) {
      const identity = resolvePostIdentity(owner);
      if (identity.status === "identified" && identity.id === expected) verified.push(owner);
      // The page URL never supplies the block identity. Allow one card to prove it
      // through the normal, bounded permalink recovery before any media lookup.
      if (identity.status === "missing" && recoveryOwner(owner)) pending.push(owner);
    }
    detail.primaryCount = distinct.length;
    detail.matchCount = verified.length;
    detail.pendingCount = pending.length;
    if (verified.length) return verified.length === 1 ? verified : [];
    return pending.length === 1 && distinct.length === 1 ? pending : [];
  }

  // Development observation only. Attribute values and DOM references stay in this
  // isolated world. Even an exact target match here cannot authorize recovery.
  async function probeIdentity(owner, target) {
    const expected = detailId(target);
    const page = document;
    const policy = globalThis.AkuLinkedInPermalinkPolicy;
    const sample = () => {
      const root = owner();
      if (!expected || !root || document !== page || detailId(window.location.href) !== expected) return null;
      const current = resolvePostIdentity(root);
      const binding = recoveryOwner(root);
      const counts = {};
      const count = key => { counts[key] = Math.min(32, (counts[key] ?? 0) + 1); };
      const signals = [];
      const references = [];
      const nodes = root.querySelectorAll("*");
      if (nodes.length > 600) count("nodeLimit");
      const scan = (node, outside) => {
        if (node.closest('[role="menu"], [role="dialog"], [popover], [role="menuitem"]')) return;
        const location = outside ? "ancestor"
          : node.closest(sidePanelSelector + ", " + recommendationSelector) ? "unrelated"
          : node.closest(policy.repostSelector) ? "repost"
          : node.closest(policy.commentBoundary) ? "comment"
          : node.closest(policy.authoredBodySelector) ? "body"
          : !ownsPostNode(root, node) ? "not_owned"
          : node === root ? "root" : "owned";
        if (node.matches("a[href]")) count("anchors");
        const names = node.getAttributeNames();
        if (names.length > 48) count("attributeLimit");
        for (const attr of names.slice(0, 48)) {
          if (attr === "style" || attr === "class" || attr.startsWith("on")) continue;
          const raw = node.getAttribute(attr);
          if (!raw || raw.length > 4096) {
            if (raw) count("valueLimit");
            continue;
          }
          const kind = ["data-urn", "data-id", "data-entity-urn", "data-activity-urn", "data-update-urn",
            "data-view-tracking-scope", "componentkey", "data-component-key", "id", "href", "src",
            "data-testid", "aria-controls", "aria-labelledby"].find(key => key === attr) ??
            (attr.startsWith("data-") ? "other_data" : "other");
          if (["data-urn", "data-id", "componentkey", "data-view-tracking-scope"].includes(kind)) count(kind);
          let value = raw;
          try { value = decodeURIComponent(raw); } catch { /* inspect the original only */ }
          const url = attr === "href" && policy.nativePostFromUrl(raw);
          const matches = [...value.matchAll(/(?:urn:li:)?(activity|ugcPost|share)[:-](\d{5,30})(?!\d)/gi)];
          const number = expected.split(":")[2];
          const numeric = value.split(/\D+/).includes(number);
          if (!url && !matches.length && !numeric) continue;
          const ids = new Set(matches.map(m => "linkedin:" + m[1].toLowerCase() + ":" + m[2]));
          if (url) ids.add(url.id);
          const relation = ids.size > 1 ? "multiple" : ids.has(expected) ? "target"
            : !ids.size ? "number_only" : numeric ? "different_type" : "other";
          const shape = url ? "native_link" : !ids.size ? "number_only"
            : matches[0]?.[0] === value ? "exact" : "embedded";
          count(relation);
          if (signals.length >= 16) { count("signalLimit"); continue; }
          signals.push({ location, kind, relation, shape, encoded: raw !== value });
          references.push({ node, attr, raw });
        }
      };
      scan(root, false);
      for (let i = 0; i < Math.min(600, nodes.length); i++) scan(nodes[i], false);
      let ancestor = root.parentElement;
      for (let i = 0; ancestor && i < 3 && !ancestor.matches("main, body, html"); i++) {
        scan(ancestor, true);
        ancestor = ancestor.parentElement;
      }
      const reason = current.status === "identified" ? current.id === expected ? "identified" : "mismatch"
        : current.status === "missing" ? "missing" : current.status === "conflicting" ? "conflicting" : "unverified";
      return { root, binding, references, facts: { reason, counts, signals } };
    };
    const first = sample();
    if (!first) return { reason: "owner_missing" };
    await new Promise(resolve => setTimeout(resolve, 160));
    const next = sample();
    if (!next || next.root !== first.root || !recoveryOwnerMatches(first.binding)) return { reason: "owner_changed" };
    const stable = JSON.stringify(first.facts) === JSON.stringify(next.facts) &&
      first.references.every(({ node, attr, raw }, i) => node === next.references[i]?.node &&
        attr === next.references[i].attr && raw === next.references[i].raw);
    return { ...first.facts, stable };
  }

  function selectDetailCandidate(adapter, candidates, expected, visible) {
    const match = expected && detailId(window.location.href) === expected && candidates.length === 1 &&
      adapter.isCandidateVisible(candidates[0], visible);
    const container = match ? candidates[0] : null;
    const diagnostics = { outcome: match ? "target_selected" : "target_not_identified" };
    const originalDocument = document;
    return {
      container, diagnostics,
      recordRejection(phase, block, recovery, ownerReason) {
        // Keep only the first failing check. Never copy a URL, ID, DOM string or error message.
        if (diagnostics.identity) {
          diagnostics.identity.checkFailures = Math.min(8, diagnostics.identity.checkFailures + 1);
          return;
        }
        const facts = { phase, reason: "unverified", checkFailures: 1 };
        diagnostics.identity = facts;
        try {
          const failure = recoveryFailures.get(recovery);
          if (failure) Object.assign(facts, failure);
          const anchor = recovery?.anchorMismatchDiagnostic;
          const geometry = recovery?.anchorGeometryDiagnostic;
          if (geometry?.last) {
            facts.gapPx = Math.max(-1024, Math.min(1024, Math.round(geometry.last.gapY)));
            facts.scrollChanged = geometry.last.scrollTop === geometry.scrollTopAtClick ? 0 : 1;
          }
          for (const name of ["mismatchPolls", "horizontalPolls", "verticalGapPolls", "verticalOverlapPolls"]) {
            if (Number.isInteger(anchor?.[name])) facts[name] = Math.min(32, Math.max(0, anchor[name]));
          }
          const proof = permalinkRecoveryOwners.get(recovery);
          const nativeId = linkedinCandidateIdFromContainer(container);
          facts.proofBound = proof ? 1 : 0;
          facts.hasBlock = block ? 1 : 0;
          facts.hasId = block?.platformId ? 1 : 0;
          facts.hasPermalink = block?.permalink ? 1 : 0;
          facts.recoveryMatch = recovery?.url && detailId(recovery.url) === expected ? 1 : 0;
          facts.embedEvidence = recovery?.source === "embed_urn" ? 1 : 0;
          facts.menuEvidence = recovery?.source === "menu_urn" ? 1 : 0;
          facts.kindChanged = block?.platformId && block.platformId.split(":")[1] !== expected.split(":")[1] ? 1 : 0;
          facts.nativeConflict = nativeId && nativeId !== expected ? 1 : 0;
          if (document !== originalDocument || container?.ownerDocument && container.ownerDocument !== originalDocument) {
            facts.reason = "document_changed";
          } else if (detailId(window.location.href) !== expected) facts.reason = "route_changed";
          else if (container?.isConnected === false) facts.reason = "owner_detached";
          else if (failure) facts.reason = "permalink_unavailable";
          else if (ownerReason) facts.reason = ownerReason;
          else if (recovery?.url && !validateLinkedInRecoveredPermalink(container, recovery)) {
            facts.reason = "proof_invalid";
            facts.ownerChanged = proof && !recoveryOwnerMatches(proof.owner, true) ? 1 : 0;
          } else if (!block) facts.reason = "block_missing";
          else if (!block.permalink) facts.reason = "permalink_missing";
          else if (!block.platformId) facts.reason = "id_missing";
          else if (block.platformId !== expected) facts.reason = "id_mismatch";
          else if (detailId(block.permalink) !== expected) facts.reason = "permalink_mismatch";
        } catch { /* A diagnostic must never change the original rejection. */ }
      },
    };
  }

  // Only the exact detail candidate blocked before opening any menu can try
  // the public document. Diagnostics by themselves never grant this fallback.
  const blockedDetailOwners = new WeakMap();
  function prepareLinkedInCoverRecovery(payload) {
    const embed = globalThis.AkuLinkedInEmbedVideo;
    const request = embed?.scopedRequest(payload);
    if (!request) return null;
    return async (selection, deadline, recovery) => {
      const { container, diagnostics } = selection;
      const failure = diagnostics.identity;
      // This is a narrow fallback for an unresolved permalink. Never reinterpret
      // a different post, a changed page or an explicit conflict as a match.
      if (!container || diagnostics.outcome !== "target_identity_mismatch" ||
          failure?.reason !== "permalink_unavailable" || failure.recoveryReason !== "existing_menu" ||
          failure.nativeConflict || failure.hasId || failure.hasPermalink || failure.proofBound) return null;
      const pinned = blockedDetailOwners.get(recovery);
      if (pinned?.container !== container) return null;
      const page = document;
      const current = () => document === page && container.ownerDocument === page &&
        detailId(window.location.href) === request.owner && recoveryOwnerMatches(pinned, true) &&
        resolvePostIdentity(container).status === "missing" && !registry.get("linkedin").loginRequired();
      if (!current()) return null;
      const block = await request.recover({
        ownerName: pinned.label.replace(/^Open control menu for post by\s+/i, ""),
        check: stage => { diagnostics.publicEmbedCheck = stage; },
        current, safe: safeLinkedInStructuredMediaURL, asset: linkedInAsset, normalize: normalizeLinkedInStructuredMedia,
      }, deadline);
      diagnostics.publicEmbed = block ? "matched" : "unavailable";
      return block;
    };
  }

  function rejectDetailBlock(block, expected) {
    return expected && detailId(window.location.href) === expected && block?.platformId === expected &&
      detailId(block.permalink) === expected ? null : "target_identity_mismatch";
  }

  function isPrimaryCard(container) {
    const policy = globalThis.AkuLinkedInPermalinkPolicy;
    if (policy && container.closest?.(policy.excludedSelector)) return false;
    return !container.parentElement?.closest?.('[data-view-name="feed-full-update"], .feed-shared-update-v2, article');
  }

  function ownsPostNode(container, node) {
    const policy = globalThis.AkuLinkedInPermalinkPolicy;
    // The shadow evaluator also supplies a prefiltered view without DOM methods.
    const shell = boundShell(container);
    if (detailBindings?.has(container) && !shell) return false;
    return !policy || !container.contains || !node.closest || policy.ownsPrimaryNode(container, node, [], shell);
  }

  function firstOwned(container, selector) {
    const first = container.querySelector?.(selector);
    if (!first && container.querySelector) return null;
    if (first && ownsPostNode(container, first)) return first;
    return [...(container.querySelectorAll?.(selector) ?? [])].find(node => ownsPostNode(container, node));
  }

  function primaryBody(container) {
    if (!container) return null;
    if (container.matches?.(linkedInPostBodySelector)) return container;
    return firstOwned(container, '[data-testid="expandable-text-box"]') ??
      firstOwned(container, '.update-components-text, .feed-shared-update-v2__description') ?? null;
  }

  function authoredContent(body) {
    const policy = globalThis.AkuLinkedInPermalinkPolicy;
    const ignored = ['[data-testid="expandable-text-button"]', policy?.excludedSelector, policy?.primaryCardSelector]
      .filter(Boolean).join(", ");
    if (!body.querySelector?.(ignored)) return body;
    const copy = body.cloneNode(true);
    for (const node of copy.querySelectorAll(ignored)) node.remove();
    return copy;
  }

  function createRestoreGuard(container) {
    const initial = resolvePostIdentity(container);
    if (initial.status === "identified") return current => {
      const identity = resolvePostIdentity(current);
      return identity.status === "identified" && identity.id === initial.id;
    };
    const owner = initial.status === "missing" && recoveryOwner(container);
    return current => Boolean(owner && current === container && resolvePostIdentity(current).status === "missing" &&
      recoveryOwnerMatches(owner, true));
  }

  // A heuristic based on duplicate counts would lose posts on long feeds.
  // Require positive evidence that the next strip belongs to a captured card.
  function assessFinalScroll({ snapshot, root, step, discover, history, repeated = false }) {
    try {
      if (document.readyState !== "complete" ||
          document.querySelector('[aria-busy="true"], .artdeco-loader, [data-test-id*="loading" i]')) return "loading";
      if (!snapshot.blocks.length || snapshot.blocks.length !== snapshot.visibleContainerCount ||
          snapshot.blocks.some(block => !block.permalink || block.captureQuality?.verdict !== "complete")) {
        return "incomplete";
      }
      const bottom = root === window ? window.innerHeight
        : root.getBoundingClientRect().top + root.clientTop + root.clientHeight;
      if (!(Number.isFinite(step) && step > 0 && bottom > 0 && bottom <= window.innerHeight)) return "unknown";
      if (snapshot.selectorCandidateCount > 64) return "unknown";
      const candidates = discover();
      if (candidates.length !== snapshot.selectorCandidateCount) return "changed";
      let covered = false;
      let overlaps = false;
      for (const [index, node] of candidates.entries()) {
        if (!node.isConnected || (root !== window && !root.contains(node))) return "changed";
        const rect = node.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0 && Number.isFinite(rect.top) && Number.isFinite(rect.bottom))) {
          return "unknown";
        }
        if (rect.bottom <= bottom || rect.top > bottom + Math.ceil(step)) continue;
        const block = snapshot.blocks.find(item => item.feedPosition === index + 1);
        if (!block || rect.top >= bottom) return "next_candidate";
        const identity = resolvePostIdentity(node);
        const previous = history.get(node);
        const matches = identity.status === "identified"
          ? identity.id === block.platformId
          : identity.status === "missing" && previous?.index === snapshot.index &&
            previous.result.url === block.permalink && validateLinkedInRecoveredPermalink(node, previous.result);
        if (!matches) return "changed";
        overlaps = true;
        if (rect.bottom >= bottom + Math.ceil(step)) covered = true;
      }
      // A repeated frontier with no mounted successor in the projected strip
      // can stop only after checking every candidate for incoming content.
      return covered ? "same_card" : overlaps && repeated ? "repeated_frontier" : "unknown";
    } catch {
      // Layout uncertainty must never suppress the normal scroll.
      return "unknown";
    }
  }

  function isCandidateVisible(container, inViewport) {
    const visible = node => {
      if (!inViewport(node)) return false;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    if (visible(container)) return true;
    if (getComputedStyle(container).display !== "contents") return false;
    const selector = linkedInPostBodySelector + ", .update-components-image, .feed-shared-image, video, [data-test-document-container]";
    return [...container.querySelectorAll(selector)].some(node => ownsPostNode(container, node) && visible(node));
  }

  function postAuthor(container, compactText) {
    const label = [...container.querySelectorAll('button[aria-label]')]
      .filter(button => ownsPostNode(container, button))
      .map((button) => compactText(button.getAttribute("aria-label")))
      .find((value) => /^Open control menu for post by\s+/i.test(value));
    if (label) return label.replace(/^Open control menu for post by\s+/i, "").trim();
    for (const selector of [".update-components-actor__name", ".feed-shared-actor__name",
      ".update-components-actor__title", ".feed-shared-actor__title",
      '[data-view-name="feed-actor-name"]', '[data-view-name="feed-actor-image"]']) {
      const name = compactText(firstOwned(container, selector)?.innerText).slice(0, 300);
      if (name) return name;
    }
    return "";
  }

  function linkedinPlatformIdFromCandidates(values) {
    for (const value of Array.isArray(values) ? values : []) {
      const candidate = String(value ?? "");
      const direct = candidate.match(/^linkedin:(activity|ugcpost|share):(\d{5,30})$/i);
      if (direct) return `linkedin:${direct[1].toLowerCase()}:${direct[2]}`;
      const urn = candidate.match(/urn:li:(activity|ugcPost|share):(\d{5,30})/i);
      if (urn) return `linkedin:${urn[1].toLowerCase()}:${urn[2]}`;
      const activity = candidate.match(/activity[-/:](\d{5,30})/i);
      if (activity) return `linkedin:activity:${activity[1]}`;
    }
    return null;
  }

  function linkedinCandidateIdFromContainer(container) {
    if (!container) return null;
    const values = [container.getAttribute?.("data-urn"), container.getAttribute?.("data-id")];
    for (const element of container.querySelectorAll?.("[data-urn], [data-id], a[href]") ?? []) {
      values.push(
        element.getAttribute?.("data-urn"),
        element.getAttribute?.("data-id"),
        element.href,
        element.getAttribute?.("href"),
      );
    }
    return linkedinPlatformIdFromCandidates(values);
  }

  function linkedInAsset(value) {
    try {
      const url = new URL(value);
      return url.pathname.match(/^\/(?:playlist\/(?:vid\/v\d+\/)?|dms\/image\/v\d+\/)([^/]+)\//)?.[1] ?? null;
    } catch { return null; }
  }

  function selectLinkedInDOMPlayback(video, poster) {
    const asset = linkedInAsset(safeLinkedInStructuredMediaURL(poster, "poster"));
    if (!asset) return null;
    // A player may expose several renditions, but never borrow a different asset.
    // A recycled player can briefly expose its previous source and its new poster.
    const sources = [video.currentSrc, video.src];
    const children = video.querySelectorAll?.("source[src]") ?? [];
    for (let i = 0; i < Math.min(16, children.length); i++) sources.push(children[i].src);
    let selected = null;
    for (const raw of sources) {
      const url = safeLinkedInStructuredMediaURL(raw, "video");
      if (!url) continue;
      if (linkedInAsset(url) !== asset) return null;
      selected ??= url;
    }
    return selected;
  }

  // The player may hydrate with a different thumbnail URL. Keep a known cover
  // in its original slot and never upgrade it with a different player's video.
  function pairLinkedInMedia(primary, incoming) {
    if (!incoming.some(item => item.kind === "video" && item.playbackUrl)) return null;
    const covers = primary.filter(item => item.kind === "video" ||
      /\/(?:videocover|thumbnail)(?:-|\/)/i.test(item.posterUrl || item.url || ""));
    if (!covers.length) return null;
    const expected = new Set(covers.map(item =>
      linkedInAsset(safeLinkedInStructuredMediaURL(item.posterUrl || item.url, "poster"))));
    const selected = incoming.length === 1 && normalizeLinkedInStructuredMedia(incoming[0]);
    if (!selected || expected.size !== 1 || !expected.has(linkedInAsset(selected.playbackUrl))) {
      // Already complete, independent observations remain distinct. An
      // unresolved slot cannot acquire an additional conflicting candidate.
      return covers.every(item => item.playbackUrl) ? null : primary.map(item => [item, undefined]);
    }
    const target = covers.find(item => item.kind === "video") || covers[0];
    return primary.filter(item => item === target || !covers.includes(item))
      .map(item => [item, item === target ? incoming[0] : undefined]);
  }

  function ingestLinkedInMedia(payload) {
    const candidates = Array.isArray(payload) ? payload : payload?.candidates;
    if (!Array.isArray(candidates) || candidates.length > 24) return 0;
    const accepted = [];
    for (const entry of candidates) {
      const id = linkedinPlatformIdFromCandidates([entry?.candidateId]);
      if (!id || !Array.isArray(entry.media) || !entry.media.length || entry.media.length > 20 ||
          candidates.filter(row => linkedinPlatformIdFromCandidates([row?.candidateId]) === id).length !== 1) continue;
      const variants = entry.media.map(normalizeLinkedInStructuredMedia);
      const media = variants[0];
      if (!media || variants.some(v => !v || linkedInAsset(v.playbackUrl) !== linkedInAsset(media.playbackUrl))) continue;
      const previous = baseMediaEvidenceRuntime.lookup(id);
      if (previous.some(item => linkedInAsset(item.playbackUrl) !== linkedInAsset(media.playbackUrl))) continue;
      accepted.push(entry);
    }
    return baseMediaEvidenceRuntime.ingestStructured({ candidates: accepted });
  }

  function playerResult(evidence, id, poster) {
    const matches = evidence?.candidates?.filter?.(entry => entry?.candidateId === id);
    if (!matches) return null;
    const value = evidence.candidates.length === 0 ? evidence.unboundMedia
      : matches.length === 1 && matches[0].media?.length === 1 ? matches[0].media[0] : null;
    const media = normalizeLinkedInStructuredMedia(value);
    return media && (!poster || linkedInAsset(poster) === linkedInAsset(media.playbackUrl)) ? media : null;
  }

  function normalizeLinkedInStructuredMedia(value) {
    if (!value || value.kind !== "video") return null;
    const posterUrl = safeLinkedInStructuredMediaURL(value.posterUrl || value.url, "poster");
    const playbackUrl = safeLinkedInStructuredMediaURL(value.playbackUrl, "video");
    if (!posterUrl || !playbackUrl || !linkedInAsset(playbackUrl) || linkedInAsset(posterUrl) !== linkedInAsset(playbackUrl)) return null;
    return Object.freeze({
      kind: "video",
      url: posterUrl,
      posterUrl,
      playbackUrl,
      playbackMode: "inline",
      width: registry.positiveMediaDimension(value.width),
      height: registry.positiveMediaDimension(value.height),
      provenance: String(value.provenance || "linkedin_main_world_player").slice(0, 60),
    });
  }

  function linkedInMediaComplete(media, { contentKind, expectedKinds = [] } = {}) {
    const values = Array.isArray(media) ? media : [];
    const videos = values.filter(value => value?.kind === "video");
    if (!videos.length) return contentKind !== "video" && !expectedKinds.includes("video");
    return videos.length === 1 && videos[0].playbackMode === "inline" && Boolean(normalizeLinkedInStructuredMedia(videos[0]));
  }

  function linkedInOwnerGuard(container, candidateId, recoveredPermalink) {
    const expected = linkedinPlatformIdFromCandidates([candidateId]);
    // Keep the original WeakMap proof local to this capture, including after awaits.
    if (recoveredPermalink?.url) {
      return () => Boolean(expected) && validateLinkedInRecoveredPermalink(container, recoveredPermalink) &&
        linkedinPlatformIdFromCandidates([recoveredPermalink.url]) === expected &&
        resolvePostIdentity(container).status === "missing";
    }
    const initial = resolvePostIdentity(container).id;
    return () => {
      const current = resolvePostIdentity(container).id;
      return container?.isConnected !== false && Boolean(expected) && initial === expected && current === expected;
    };
  }

  async function collectLinkedInStructuredMediaCandidates(container, {
    candidateId, recoveredPermalink, deadlineAtMs = Number.POSITIVE_INFINITY, signal, attemptLog,
  } = {}) {
    const linkedInAttempts = attemptLog?.attempts;
    const normalizedCandidateId = linkedinPlatformIdFromCandidates([candidateId]);
    const pageUrl = globalThis.location?.href ?? globalThis.window?.location?.href;
    const matchesOwner = linkedInOwnerGuard(container, normalizedCandidateId, recoveredPermalink);
    const ownerValid = () => {
      return !signal?.aborted && Date.now() < deadlineAtMs && matchesOwner() &&
        pageUrl === (globalThis.location?.href ?? globalThis.window?.location?.href);
    };
    const scoped = Boolean(recoveredPermalink?.url);
    const runtime = globalThis.chrome?.runtime;
    const expectedKinds = detectLinkedInExpectedMediaKinds(container, {
      excludeRoot: () => false,
      uniqueElements: values => [...new Set(values)],
    });
    const readPlayers = () => [...container.querySelectorAll?.("[data-vjs-player][id]") ?? []]
        .filter(element => {
          if (!ownsPostNode(container, element)) return false;
          const owner = element.closest?.('[data-view-name="feed-full-update"], .feed-shared-update-v2, [role="listitem"], article');
          return !owner || owner === container;
        })
        .filter(element => String(element.id ?? "").trim())
        .slice(0, 4);
    const players = readPlayers();
    const playerIds = players.map(element => String(element.id).trim().slice(0, 240));
    const report = (stage, reason, outcome, evidence) => {
      if (linkedInAttempts && linkedInAttempts.length < 4) {
        linkedInAttempts.push({
          path: scoped ? "embed" : "direct", stage, reason,
          elapsedMs: Math.min(30000, Math.max(0, Math.round(outcome?.elapsedMs ?? 0))),
          players: players.length,
          candidates: Math.min(24, evidence?.candidates?.length ?? 0),
          unbound: Boolean(evidence?.unboundMedia),
          bounded: evidence?.diagnostics?.bounded === true,
        });
      }
      return [];
    };
    if (signal?.aborted) return report("guard", "acquisition_aborted");
    if (Date.now() >= deadlineAtMs) return report("guard", "timeout");
    if (!normalizedCandidateId || !ownerValid()) return report("guard", "owner_unverified");
    if (typeof runtime?.sendMessage !== "function") return report("request", "resolver_unavailable");
    if (!expectedKinds.includes("video")) return report("player", "player_missing");
    if (!players.length) {
      // Only a previously verified stream for the same rendered poster may be reused.
      const clips = [...container.querySelectorAll("video")].filter(node => ownsPostNode(container, node));
      const cached = !scoped && clips.length === 1 && clips[0].poster
        ? mediaEvidenceRuntime?.lookup(normalizedCandidateId)?.filter(m => m.posterUrl === clips[0].poster) : [];
      if (!cached?.length) return report("player", "player_missing");
      report("cache", "none");
      return cached;
    }
    if (players.length !== 1 || playerIds[0] !== players[0].id) return report("player", "ambiguous_player");
    const player = players[0];
    const video = player.querySelector?.("video");
    const poster = video?.poster;
    const currentSrc = video?.currentSrc;
    const key = JSON.stringify([normalizedCandidateId, playerIds]);
    let scan = scoped ? null : liveMediaScans.get(container);
    if (!scan || scan.key !== key || scan.player !== player || scan.video !== video ||
        scan.deadlineAtMs !== deadlineAtMs || scan.signal !== signal) {
      scan = { key, player, video, deadlineAtMs, signal };
      scan.promise = boundedLinkedInMediaRequest(runtime, normalizedCandidateId, playerIds, {
        deadlineAtMs, signal,
      }).catch(() => ({ status: "resolver_unavailable" })).finally(() => {
        if (liveMediaScans.get(container) === scan) liveMediaScans.delete(container);
      });
      if (!scoped) liveMediaScans.set(container, scan);
    }
    const outcome = await scan.promise;
    const { response } = outcome;
    const evidence = response?.evidence;
    const reject = (stage, reason) => report(stage, reason, outcome, evidence);
    if (signal?.aborted || outcome.status === "cancelled") return reject("request", "acquisition_aborted");
    if (outcome.status === "timeout" || Date.now() >= deadlineAtMs) return reject("request", "timeout");
    if (!ownerValid()) return reject("recheck", "owner_changed");
    const current = readPlayers();
    if (current.length !== 1 || current[0] !== player || player.id !== playerIds[0] ||
        video !== player.querySelector?.("video") || video?.poster !== poster ||
        video?.currentSrc !== currentSrc) return reject("recheck", "player_changed");
    if (!response?.ok || !Array.isArray(evidence?.candidates)) return reject("request", "resolver_unavailable");
    const media = playerResult(evidence, normalizedCandidateId, poster);
    if (!media) {
      const code = evidence.diagnostics?.firstRejection;
      const reason = ["player_missing", "player_not_ready", "owner_unverified", "owner_conflict", "owner_changed",
        "ambiguous_player", "unsupported_stream", "traversal_limit", "stream_empty", "poster_missing",
        "asset_conflict", "resolver_unavailable"].includes(code) ? code :
        evidence.candidates.length || evidence.unboundMedia ? "candidate_rejected" : "stream_empty";
      return reject("resolve", reason);
    }
    if (!media.width || !media.height) return reject("geometry", "missing_dimensions");
    if (media.width < 180 || media.height < 90) return reject("geometry", "small_dimensions");
    // An Embed proof is local to this snapshot and must never populate the shared cache.
    if (!scoped && !mediaEvidenceRuntime?.ingestStructured({ candidates: [
      { candidateId: normalizedCandidateId, media: [media] },
    ] })) return reject("cache", "asset_conflict");
    report("accepted", "none", outcome, evidence);
    return [{ ...media, trustedMediaRoot: true, urlSource: media.provenance }];
  }

  function boundedLinkedInMediaRequest(runtime, candidateId, playerIds, { deadlineAtMs, signal }) {
    const startedAtMs = performance.now();
    let timer = null;
    let onAbort;
    if (signal?.aborted || Date.now() >= deadlineAtMs) return Promise.resolve({ status: "cancelled", response: null, elapsedMs: 0 });
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: "timeout", response: null }), Math.min(220, deadlineAtMs - Date.now()));
    });
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve({ status: "cancelled", response: null });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const request = Promise.resolve(runtime.sendMessage({
      type: "AKU_LINKEDIN_COLLECT_STRUCTURED_MEDIA",
      candidateIds: [candidateId],
      playerIds,
    })).then((response) => ({ status: "completed", response }));
    return Promise.race([request, timeout, aborted]).then((outcome) => ({
      ...outcome,
      elapsedMs: Math.max(0, Math.round((performance.now() - startedAtMs) * 10) / 10),
    })).finally(() => {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
  }

  function safeLinkedInStructuredMediaURL(value, kind) {
    const url = registry.parseStructuredMediaURL(value);
    if (!url) return null;
    const host = url.hostname;
    if (kind === "poster") {
      const imagePoster = host === "media.licdn.com" && /^\/dms\/image\//i.test(url.pathname);
      const playlistPoster = host === "dms.licdn.com" &&
        /^\/playlist\/vid\//i.test(url.pathname) &&
        /\/thumbnail(?:-[a-z0-9]+(?:_\d{1,4}_\d{1,4})?)?\//i.test(url.pathname);
      if (!imagePoster && !playlistPoster) return null;
    } else if (
      host !== "dms.licdn.com" || !/^\/playlist\//i.test(url.pathname) ||
      !/\/mp4-\d{2,4}p(?:-|\/)/i.test(url.pathname)
    ) return null;
    return url.href;
  }

  const permalinkRecoveryOwners = new WeakMap();
  const recoveryFailures = new WeakMap();
  const linkedinMenuButtonSelector = 'button[aria-label^="Open control menu for post by"]';
  const linkedinAnchorTolerance = Object.freeze({ maxHorizontalErrorPx: 4, minVerticalGapPx: -2, maxVerticalGapPx: 16 });
  const maxLinkedInPopoverMarginPx = 8;
  const linkedinDialogSelector = '[role="dialog"], [data-test-modal], .artdeco-modal';
  const compactRecoveryText = value => String(value ?? "").replace(/\s+/g, " ").trim();

  function recoveryOwner(container) {
    const button = firstOwned(container, linkedinMenuButtonSelector);
    const body = primaryBody(container);
    const label = button?.getAttribute?.("aria-label") ?? "";
    const clean = body && authoredContent(body);
    const text = compactRecoveryText(clean?.innerText ?? clean?.textContent);
    return button && text && /^Open control menu for post by\s+\S/i.test(label)
      ? { container, button, body, label, text, route: String(globalThis.location?.href ?? window.location?.href ?? "") }
      : null;
  }

  function recoveryOwnerMatches(owner, allowExpansion = false) {
    if (!owner || owner.container.isConnected === false || owner.button.isConnected === false) return false;
    const current = recoveryOwner(owner.container);
    if (!current || current.button !== owner.button || current.body !== owner.body ||
        current.label !== owner.label || current.route !== owner.route) return false;
    const prefix = owner.text.replace(/(?:\.{3}|…)$/, "").trimEnd();
    return current.text === owner.text || allowExpansion && prefix.length >= 32 && current.text.startsWith(prefix);
  }

  // Explicit references take precedence over the DOM evidence for a portal.
  function recoverySurfaceReference(surface, trigger) {
    const controls = compactRecoveryText(trigger.getAttribute?.("aria-controls"));
    const owns = compactRecoveryText(trigger.getAttribute?.("aria-owns"));
    const labelledBy = compactRecoveryText(surface.getAttribute?.("aria-labelledby"));
    if (!controls && !owns && !labelledBy) return null;
    return (!controls || controls.split(" ").includes(surface.id)) &&
      (!owns || owns.split(" ").includes(surface.id)) &&
      (!labelledBy || labelledBy.split(" ").includes(trigger.id));
  }

  function correctedAboveMenuGap(menu, popover, anchor, panel) {
    const content = menu.getBoundingClientRect();
    if (!(content.width > 0 && content.height > 0 && panel.top < anchor.top &&
        content.bottom <= anchor.top && anchor.top - content.bottom <= linkedinAnchorTolerance.maxVerticalGapPx)) return null;
    const style = globalThis.getComputedStyle?.(popover);
    const marginPx = style?.marginTop;
    if (style?.position !== "fixed" || !marginPx?.endsWith("px")) return null;
    const marginTop = Number(marginPx.slice(0, -2));
    if (!(marginTop > 0 && marginTop <= maxLinkedInPopoverMarginPx)) return null;
    // The top margin moves the wrapper down for both placements. Above the
    // button, remove that offset from the measured wrapper edge.
    const gap = anchor.top - (panel.bottom - marginTop);
    return gap >= linkedinAnchorTolerance.minVerticalGapPx && gap <= linkedinAnchorTolerance.maxVerticalGapPx ? gap : null;
  }

  function recoveryMenuRejection(menu, trigger, expandedBeforeClick, allowMarginCorrection, observeGeometry) {
    const reference = recoverySurfaceReference(menu, trigger);
    if (reference !== null) return reference ? null : "foreign_reference";
    // LinkedIn's current control opens a Floating UI popover outside the card
    // without an ARIA reference. Require both the button transition and its anchor.
    if (expandedBeforeClick !== null && expandedBeforeClick !== "false") return "control_already_expanded";
    const expanded = document.querySelectorAll(`${linkedinMenuButtonSelector}[aria-expanded="true"]`);
    if (expanded.length !== 1 || expanded[0] !== trigger) return "control_not_uniquely_expanded";

    const popover = menu.parentElement;
    if (!popover?.matches?.('[popover="manual"]:popover-open') ||
        !popover.parentElement?.hasAttribute('data-floating-ui-portal')) return "popover_not_anchored";
    const anchor = trigger.getBoundingClientRect();
    const panel = popover.getBoundingClientRect();
    if (!(anchor.width > 0 && anchor.height > 0 && panel.width > 0 && panel.height > 0)) return "missing_geometry";
    const { horizontalMatch, verticalMatch, verticalReason, gapY } =
      globalThis.AkuAnchorGeometry.compareAnchorGeometry(anchor, panel, linkedinAnchorTolerance);
    const correctedGapY = allowMarginCorrection && horizontalMatch && verticalReason === "overlap_too_large"
      ? correctedAboveMenuGap(menu, popover, anchor, panel) : null;
    const acceptedVertically = verticalMatch || correctedGapY !== null;
    observeGeometry?.(menu, horizontalMatch, acceptedVertically, acceptedVertically ? null : verticalReason, gapY, correctedGapY);
    return horizontalMatch && acceptedVertically ? null : "anchor_mismatch";
  }

  function recoveryMenuMatchesAuthorForCleanup(menu, owner, expandedBeforeClick) {
    if (recoverySurfaceReference(menu, owner.button) !== null ||
        (expandedBeforeClick !== null && expandedBeforeClick !== "false")) return false;
    const popover = menu.parentElement;
    if (!popover?.matches?.('[popover="manual"]:popover-open') ||
        !popover.parentElement?.hasAttribute('data-floating-ui-portal')) return false;

    // In a shifted portal, the author-specific action can establish which
    // control opened the menu. It does not authenticate the permalink.
    const buttons = [...document.querySelectorAll(linkedinMenuButtonSelector)];
    const expanded = buttons.filter(button => button.getAttribute("aria-expanded") === "true");
    const ownerLabel = compactRecoveryText(owner.label).toLowerCase();
    if (expanded.length !== 1 || expanded[0] !== owner.button ||
        buttons.filter(button => compactRecoveryText(button.getAttribute("aria-label")).toLowerCase() === ownerLabel).length !== 1) return false;
    const author = ownerLabel.replace(/^open control menu for post by\s+/, "");
    const actionLabels = [...menu.querySelectorAll('[role="menuitem"]')]
      .map(action => compactRecoveryText(action.getAttribute("aria-label") || action.innerText || action.textContent).toLowerCase());
    const hideActions = actionLabels.filter(label => label.startsWith("hide posts by "));
    if (hideActions.length) return hideActions.length === 1 && hideActions[0] === `hide posts by ${author}`;

    const unfollowActions = actionLabels.filter(label => label.startsWith("unfollow "));
    return unfollowActions.length === 1 && unfollowActions[0] === `unfollow ${author}` &&
      actionLabels.some(label => label === "copy link to post" || label === "embed this post");
  }

  function validateLinkedInRecoveredPermalink(container, recovered) {
    const proof = permalinkRecoveryOwners.get(recovered);
    if (!proof || proof.url !== recovered.url || proof.owner.container !== container ||
        (proof.sidebarCurrent && !proof.sidebarCurrent()) || !recoveryOwnerMatches(proof.owner, true)) return false;
    const nativeID = linkedinCandidateIdFromContainer(container);
    return !nativeID || nativeID === linkedinPlatformIdFromCandidates([proof.url]);
  }

  // Only a control scrolled completely past both upper edges can use an
  // adjacent snapshot's proof. Unknown geometry keeps ordinary recovery.
  function aboveRecoveryViewport(button, root) {
    try {
      const rect = button.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0 && rect.bottom <= 0)) return false;
      if (root === window) return true;
      return root?.contains(button) && rect.bottom <= root.getBoundingClientRect().top + root.clientTop;
    } catch { return false; }
  }

  async function recoverLinkedInPermalinks(containers, operationDeadlineAtMs, helpers) {
    const recovered = new WeakMap();
    const snapshotDeadlineAtMs = Math.min(Date.now() + 5_000,
      Number.isFinite(operationDeadlineAtMs) ? operationDeadlineAtMs : Date.now() + 5_000);
    const allMenus = () => [...document.querySelectorAll('[role="menu"]')];
    const allDialogs = () => [...document.querySelectorAll(linkedinDialogSelector)];
    const visible = nodes => nodes.filter(node => helpers.isVisibleInViewport(node));
    const sidebarMismatches = new WeakMap();
    const blockingMenus = () => visible(allMenus()).filter(menu => {
      const mismatch = globalThis.AkuLinkedInPromotionPolicy.sidebarPromotionMismatch(menu, linkedinDialogSelector);
      if (mismatch) sidebarMismatches.set(menu, mismatch);
      return Boolean(mismatch);
    });
    const menuEntries = (menu, visibleOnly = true) => [...menu.querySelectorAll('a[href], [role="menuitem"][href]')]
      .filter(node => !visibleOnly || helpers.isVisibleInViewport(node))
      .map(node => ({ url: globalThis.AkuLinkedInPermalinkPolicy?.canonicalFromEvidence(node.href),
        source: /\/preload\/embed-modal\//i.test(node.pathname) ? "embed_urn" : "menu_urn" }))
      .filter(entry => entry.url);
    const dialogEntries = dialog => [dialog, ...dialog.querySelectorAll(
      '[href], [src], [value], [data-urn], [data-id], input, textarea, code',
    )].map(permalinkEvidenceFromNode).filter(Boolean);
    const unavailable = reason => ({ url: null, source: "unavailable", reason });
    const diagnostic = globalThis.AkuLinkedInRecoveryDiagnostics;
    let failureSamples = 0;
    let anchorSamples = 0;
    let anchorGeometrySamples = 0;
    const noteFailure = (result, container, index, stage, reason, visibility) => {
      if (helpers.traceIdentity) recoveryFailures.set(result, { recoveryStage: stage, recoveryReason: reason });
      if (!diagnostic || failureSamples >= 8) return;
      result.failureDiagnostic = diagnostic.recordFailure(container, helpers, index, stage, reason,
        visibility ?? diagnostic.captureButtonVisibility(null, helpers.diagnosticScrollRoot));
      if (result.failureDiagnostic) failureSamples++;
    };
    let candidateIndex = 0;
    for (const container of containers) {
      const diagnosticCandidateIndex = candidateIndex++;
      if (helpers.findPermalinkDetails(container, "linkedin", container.querySelector("time"))) continue;
      const remainingMs = snapshotDeadlineAtMs - Date.now();
      const owner = recoveryOwner(container);
      if (remainingMs <= 0 || !owner) {
        const result = unavailable(remainingMs <= 0
          ? "LinkedIn permalink recovery budget was exhausted for this snapshot."
          : "Post author, body, and control ownership were not exposed.");
        noteFailure(result, container, diagnosticCandidateIndex, "candidate", remainingMs <= 0 ? "snapshot_budget" : "owner_missing",
          diagnostic && failureSamples < 8 ? diagnostic.captureButtonVisibility(owner?.button, helpers.diagnosticScrollRoot) : null);
        recovered.set(container, result);
        continue;
      }
      // Never consume or dismiss another interaction's menu/dialog. Hidden
      // portal content is also remembered so a delayed stale URN cannot win.
      let visibleMenus = blockingMenus();
      let sidebar = null;
      let sidebarCurrent = null;
      const expected = detailId(helpers.detailTarget);
      if (expected && detailId(window.location.href) === expected && containers.length === 1 &&
          visibleMenus.length === 1 && sidebarMismatches.get(visibleMenus[0]) === "action_shape") {
        const candidate = visibleMenus[0];
        const check = globalThis.AkuLinkedInPromotionPolicy.pinDetailSidebar(candidate, container, linkedinDialogSelector);
        if (check && remainingMs > 100) {
          await new Promise(resolve => setTimeout(resolve, 60));
          const current = blockingMenus();
          if (current.length === 1 && current[0] === candidate && check() &&
              Date.now() < snapshotDeadlineAtMs && recoveryOwnerMatches(owner)) {
            sidebar = candidate;
            sidebarCurrent = () => check() && detailId(window.location.href) === expected;
            visibleMenus = [];
          }
        }
      }
      const visibleRecoveryMenus = () => blockingMenus().filter(menu => menu !== sidebar);
      let visibleDialogs = null;
      if (visibleMenus.length || (visibleDialogs = visible(allDialogs())).length) {
        const result = unavailable("An existing menu or dialog prevents exclusive post recovery.");
        if (expected && containers.length === 1 && visibleMenus.length === 1 &&
            detailId(window.location.href) === expected && !visible(allDialogs()).length) {
          blockedDetailOwners.set(result, owner);
        }
        try {
          if (helpers.traceIdentity) {
            const trace = {
              recoveryStage: "before_menu", recoveryReason: visibleMenus.length ? "existing_menu" : "existing_dialog",
              menuCount: Math.min(8, visibleMenus.length), dialogCount: Math.min(8, visibleDialogs?.length ?? 0),
            };
            recoveryFailures.set(result, trace);
            for (const menu of visibleMenus.slice(0, 8)) {
              if (menu.closest?.("aside")) countDetail(trace, "sidebarCount");
              if (menu.closest?.("main")) countDetail(trace, "insideMain");
              if (menu.closest?.("[popover]")) countDetail(trace, "popoverCount");
              if (container.contains(menu)) countDetail(trace, "insidePost");
              const mismatch = sidebarMismatches.get(menu);
              if (mismatch) countDetail(trace, "promotion_" + mismatch);
              if (mismatch === "action_shape") globalThis.AkuLinkedInPromotionPolicy.countSidebarShape(menu, trace);
              const links = menu.querySelectorAll("a[href]");
              if (links.length === 1) {
                const url = new URL(links[0].href);
                if (url.origin === "https://www.linkedin.com" &&
                    ["/campaignmanager/accounts/", "/campaignmanager/claim-promo/", "/premium/products/"].includes(url.pathname)) {
                  countDetail(trace, "promotionLink");
                }
              }
            }
          }
          result.blockerDiagnostic = diagnostic?.recordBlocker(visibleMenus, visibleDialogs, owner, helpers, diagnosticCandidateIndex,
            () => diagnostic.inspectSurfaces(visibleMenus, visibleDialogs ?? allDialogs(), owner, sidebarMismatches));
          const priorRecoveryMenus = helpers.diagnosticMenuTracker?.correlate(visibleMenus, owner);
          if (priorRecoveryMenus?.length && result.blockerDiagnostic) result.blockerDiagnostic.priorRecoveryMenus = priorRecoveryMenus;
        }
        catch { /* Diagnostic reads cannot change the independently blocked operation. */ }
        recovered.set(container, result);
        continue;
      }
      const prior = helpers.recoveryHistory?.get(container);
      const proof = prior && permalinkRecoveryOwners.get(prior.result);
      if (!sidebar && proof && prior.index === helpers.snapshotIndex - 1 &&
          aboveRecoveryViewport(owner.button, helpers.scrollRoot) &&
          recoveryOwnerMatches(proof.owner) && validateLinkedInRecoveredPermalink(container, prior.result)) {
        // Do not copy the preceding click's diagnostics or chain reused proofs.
        const result = { url: proof.url, source: prior.result.source, reason: "", reused: true };
        permalinkRecoveryOwners.set(result, proof);
        recovered.set(container, result);
        continue;
      }
      const oldMenus = allMenus();
      const oldMenuURLs = new Set(oldMenus.filter(menu => menu !== sidebar).flatMap(menu => menuEntries(menu, false)).map(entry => entry.url));
      const oldDialogURLs = new Set(allDialogs().flatMap(dialogEntries).map(entry => entry.url));
      const candidateDeadline = Math.min(snapshotDeadlineAtMs, Date.now() + 1_200);
      let boundMenu = null;
      let boundDialog = null;
      let observedMenu = null;
      let cleanupOnlyMenu = null;
      let ambiguousMenu = false;
      const freshMenu = menu => !ambiguousMenu && !oldMenus.includes(menu);
      const ownerCurrent = () => (!sidebarCurrent || sidebarCurrent()) && recoveryOwnerMatches(owner);
      const expandedBeforeClick = owner.button.getAttribute?.("aria-expanded") ?? null;
      const anchorPolling = anchorSamples < 8 || anchorGeometrySamples < 8
        ? diagnostic?.trackAnchorMismatch?.(helpers.diagnosticScrollRoot, anchorGeometrySamples < 8) : null;
      let stage = "menu";
      let reason = "menu_not_observed";
      const reject = (nextStage, nextReason) => { stage = nextStage; reason = nextReason; return null; };
      let menuAttempt;
      try { menuAttempt = helpers.diagnosticMenuTracker?.begin(owner, helpers, diagnosticCandidateIndex, expandedBeforeClick); }
      catch { /* Diagnostic reads must not affect recovery. */ }
      const uniqueEvidence = entries => {
        const urls = new Set(entries.map(entry => entry.url));
        return urls.size === 1 ? entries[0] : null;
      };
      const menuCurrent = () => {
        if (!ownerCurrent() || !boundMenu) return false;
        const menus = visibleRecoveryMenus();
        return menus.length === 1 && menus[0] === boundMenu &&
          recoveryMenuRejection(boundMenu, owner.button, expandedBeforeClick, freshMenu(boundMenu)) === null;
      };
      try {
        const visibility = diagnostic && failureSamples < 8
          ? diagnostic.captureButtonVisibility(owner.button, helpers.diagnosticScrollRoot) : null;
        anchorPolling?.beforeClick();
        if (helpers.actions) helpers.actions.lastAction = "menu_open";
        owner.button.click();
        const observation = await helpers.waitForValue(() => {
          if (!ownerCurrent()) {
            anchorPolling?.interrupt();
            return reject("candidate", "owner_changed");
          }
          if (Date.now() >= candidateDeadline) return null;
          const menus = visibleRecoveryMenus();
          if (menus.length > 1 || observedMenu && menus.length === 0) ambiguousMenu = true;
          if (menus.length !== 1) {
            anchorPolling?.interrupt();
            return reject("menu", menus.length ? "multiple_menus" : "menu_not_observed");
          }
          if (observedMenu && observedMenu !== menus[0]) ambiguousMenu = true;
          if (sidebar && (oldMenus.includes(menus[0]) || menus[0].closest?.("aside"))) {
            return reject("menu", "unrelated_menu");
          }
          observedMenu = menus[0];
          anchorPolling?.beginPoll();
          const ownershipRejection =
            recoveryMenuRejection(observedMenu, owner.button, expandedBeforeClick, freshMenu(observedMenu), anchorPolling?.observe);
          anchorPolling?.endPoll();
          const menuMatches = ownershipRejection === null;
          if (!menuMatches && freshMenu(observedMenu) &&
              recoveryMenuMatchesAuthorForCleanup(observedMenu, owner, expandedBeforeClick)) cleanupOnlyMenu = observedMenu;
          try {
            if (menuAttempt && (menuMatches || recoverySurfaceReference(menus[0], owner.button) === null)) {
              menuAttempt.observe(menus[0], menuMatches);
            }
          } catch { /* Diagnostic reads must not affect recovery. */ }
          if (!menuMatches) return reject("ownership", ownershipRejection);
          if (boundMenu && boundMenu !== menus[0]) return reject("ownership", "menu_replaced");
          boundMenu = menus[0];
          const entries = menuEntries(boundMenu);
          if (entries.some(entry => oldMenuURLs.has(entry.url))) return reject("menu_evidence", "stale_urn");
          const evidence = uniqueEvidence(entries);
          if (evidence) return { evidence };
          if (entries.length) return reject("menu_evidence", "conflicting_urns");
          const actions = [...boundMenu.querySelectorAll('[role="menuitem"], button')]
            .filter(node => helpers.isVisibleInViewport(node) && /\bembed this post\b/i.test(elementLabel(node)));
          return actions.length === 1 ? { action: actions[0] }
            : reject("menu_evidence", actions.length ? "multiple_embed_actions" : "no_visible_urn_or_embed_action");
        }, Math.max(1, Math.ceil(Math.max(0, candidateDeadline - Date.now()) / 50)), 50);
        let evidence = menuCurrent() ? observation?.evidence : null;
        if (observation?.action) reject("embed_dialog", "dialog_not_started");
        // Direct URNs were consumed above. A link can navigate even when labelled as a menu item.
        const navigationLink = observation?.action?.closest?.("a[href], area[href]");
        if (navigationLink) {
          reject("menu_evidence", "embed_navigation_link");
          if (helpers.actions) helpers.actions.embedLinkSkipped = true;
        } else if (!evidence && observation?.action && menuCurrent() && !visible(allDialogs()).length) {
          const action = observation.action;
          reject("embed_dialog", "dialog_not_observed");
          if (helpers.actions) {
            helpers.actions.lastAction = "embed";
            helpers.actions.embedAttempted = true;
          }
          action.click();
          evidence = await helpers.waitForValue(() => {
            if (!ownerCurrent()) return reject("candidate", "owner_changed");
            if (Date.now() >= candidateDeadline) return null;
            const dialogs = visible(allDialogs());
            if (dialogs.length !== 1) return reject("embed_dialog", dialogs.length ? "multiple_dialogs" : "dialog_not_observed");
            if (recoverySurfaceReference(dialogs[0], action) === false) return reject("embed_dialog", "foreign_reference");
            if (boundDialog && boundDialog !== dialogs[0]) return reject("embed_dialog", "dialog_replaced");
            boundDialog = dialogs[0];
            const entries = dialogEntries(boundDialog);
            if (entries.some(entry => oldDialogURLs.has(entry.url))) return reject("embed_dialog", "stale_urn");
            return uniqueEvidence(entries) ?? reject("embed_dialog", entries.length ? "conflicting_urns" : "no_urn");
          }, Math.max(1, Math.ceil(Math.max(0, candidateDeadline - Date.now()) / 50)), 50);
        }
        const surfaceEvidence = boundDialog
          ? visible(allDialogs()).length === 1 && visible(allDialogs())[0] === boundDialog
            ? uniqueEvidence(dialogEntries(boundDialog)) : null
          : menuCurrent() ? uniqueEvidence(menuEntries(boundMenu)) : null;
        const result = evidence?.url && surfaceEvidence?.url === evidence.url && ownerCurrent()
          ? { url: evidence.url, source: evidence.source, reason: "" }
          : unavailable("No fresh, unambiguous native URN was bound to this post interaction.");
        if (result.url) {
          permalinkRecoveryOwners.set(result, { owner, url: result.url, sidebarCurrent });
          helpers.recoveryHistory?.set(container, { index: helpers.snapshotIndex, result });
        } else {
          if (evidence || observation?.evidence) reject("revalidation", "binding_or_evidence_changed");
          noteFailure(result, container, diagnosticCandidateIndex, stage, reason, visibility);
          const trace = recoveryFailures.get(result);
          if (trace) {
            trace.staticPair = sidebar ? 1 : 0;
            trace.menuObserved = observedMenu ? 1 : 0;
            trace.menuBound = boundMenu ? 1 : 0;
            trace.dialogBound = boundDialog ? 1 : 0;
            trace.embedAction = observation?.action ? 1 : 0;
            trace.ownerMenuForCleanup = cleanupOnlyMenu ? 1 : 0;
          }
        }
        const anchorMismatchDiagnostic = anchorSamples < 8
          ? anchorPolling?.report(container, helpers, diagnosticCandidateIndex) : null;
        if (anchorMismatchDiagnostic) {
          result.anchorMismatchDiagnostic = anchorMismatchDiagnostic;
          anchorSamples++;
        }
        const anchorGeometryDiagnostic = anchorPolling?.geometryReport(container, helpers, diagnosticCandidateIndex);
        if (anchorGeometryDiagnostic) {
          result.anchorGeometryDiagnostic = anchorGeometryDiagnostic;
          anchorGeometrySamples++;
        }
        recovered.set(container, result);
      } finally {
        // Cleanup only the exact surfaces opened for an unchanged owner.
        if (ownerCurrent() && boundDialog && visible(allDialogs()).includes(boundDialog)) {
          const close = [...boundDialog.querySelectorAll('button, [role="button"]')]
            .find(node => /\b(?:close|dismiss)\b/i.test(elementLabel(node)));
          if (close && helpers.actions) helpers.actions.lastAction = "dialog_close";
          close?.click();
          await helpers.waitForValue(() => !visible(allDialogs()).includes(boundDialog), 4, 25);
        }
        let menuToClose = menuCurrent() ? boundMenu : null;
        if (!menuToClose && cleanupOnlyMenu && !ambiguousMenu && ownerCurrent()) {
          const menus = visibleRecoveryMenus();
          if (menus.length === 1 && menus[0] === cleanupOnlyMenu && !visible(allDialogs()).length &&
              recoveryMenuMatchesAuthorForCleanup(cleanupOnlyMenu, owner, expandedBeforeClick)) menuToClose = cleanupOnlyMenu;
        }
        if (menuToClose) {
          if (helpers.actions) helpers.actions.lastAction = "menu_close";
          owner.button.click();
          const gone = await helpers.waitForValue(() => !visibleRecoveryMenus().includes(menuToClose), 4, 25);
          try { menuAttempt?.cleanup(menuToClose, gone === true); }
          catch { /* Diagnostic reads must not affect cleanup. */ }
        }
      }
    }
    return recovered;
  }

  function permalinkEvidenceFromNode(node) {
    const values = [
      node?.href,
      node?.src,
      node?.value,
      ...["href", "src", "value", "data-urn", "data-id", "data-target-urn"]
        .map((name) => node?.getAttribute?.(name)),
      node?.textContent,
      node?.innerText,
    ].filter(Boolean);
    for (const value of values) {
      const policy = globalThis.AkuLinkedInPermalinkPolicy;
      let candidate = String(value);
      let url = policy?.canonicalFromEvidence(candidate);
      for (let attempt = 0; !url && attempt < 2; attempt += 1) {
        try {
          const decoded = decodeURIComponent(candidate);
          if (decoded === candidate) break;
          candidate = decoded;
          const urn = candidate.match(/urn:li:(?:activity|share|ugcPost):\d+/i)?.[0];
          url = urn ? policy?.canonicalFromEvidence(urn) : null;
        } catch {
          break;
        }
      }
      if (url) return { url, source: "embed_urn" };
    }
    return null;
  }

  function elementLabel(element) {
    return [
      element?.getAttribute?.("aria-label"),
      element?.getAttribute?.("title"),
      element?.innerText,
      element?.textContent,
    ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  }

  function extractLinkedInRecoveryCandidates(container, {
    excludeRoot,
    collectRootCandidates,
    uniqueElements,
  }) {
    return linkedInMediaRoots(container, { excludeRoot, uniqueElements }).flatMap(({ root, kind }) =>
      collectRootCandidates(root, {
        kind: kind === "document" ? "image" : kind,
        alt: root.getAttribute?.("aria-label") || root.getAttribute?.("title") || "",
      }));
  }

  function detectLinkedInExpectedMediaKinds(container, { excludeRoot, uniqueElements }) {
    return linkedInMediaRoots(container, { excludeRoot, uniqueElements }).map(({ kind }) => kind);
  }

  function linkedInMediaRoots(container, { excludeRoot, uniqueElements }) {
    const imageSelector = ".update-components-image, .feed-shared-image";
    const videoSelector = "video, [data-view-name*='video' i], [aria-label*='video' i]";
    const documentSelector = "[data-test-document-container], iframe[title*='document' i]";
    const values = [
      ...uniqueElements([...container.querySelectorAll(imageSelector)])
        .map((root) => ({ root, kind: "image" })),
      ...uniqueElements([...container.querySelectorAll(videoSelector)])
        .map((root) => ({ root, kind: "video" })),
      ...uniqueElements([...container.querySelectorAll(documentSelector)])
        .map((root) => ({ root, kind: "document" })),
    ];
    return values.filter(({ root }, index, all) =>
      ownsPostNode(container, root) && !excludeRoot?.contains?.(root) && all.findIndex((entry) => entry.root === root) === index,
    );
  }

  function filterCandidates(candidates) {
    return candidates.filter((element) => {
      if (element.matches(
        '[data-view-name="feed-full-update"], .feed-shared-update-v2, [data-urn*="activity"], [data-id*="activity"]',
      )) return true;
      if (element.querySelector(
        '[data-view-name="feed-full-update"], .feed-shared-update-v2, [data-urn*="activity"], [data-id*="activity"]',
      )) return true;
      return [...element.querySelectorAll('a[href]')].some((anchor) =>
        /\/feed\/update\/|activity-\d+/i.test(anchor.href),
      );
    });
  }

  function actionAnchoredCandidates(compactText, uniqueElements) {
    const main = document.querySelector("main");
    if (!main) return [];
    const actions = [...main.querySelectorAll('button,[role="button"]')]
      .filter((element) => actionKind(element, compactText));
    const candidates = [];
    for (const action of actions) {
      let current = action.parentElement;
      while (current && current !== main && current !== document.body) {
        const text = compactText(current.innerText);
        const actionKinds = new Set(
          [...current.querySelectorAll('button,[role="button"]')]
            .map((element) => actionKind(element, compactText))
            .filter(Boolean),
        );
        if (text.length >= 80 && actionKinds.size >= 2) {
          candidates.push(current);
          break;
        }
        current = current.parentElement;
      }
    }
    return uniqueElements(candidates).filter((candidate) =>
      !candidates.some((other) => other !== candidate && candidate.contains(other)),
    );
  }

  function actionKind(element, compactText) {
    const label = compactText(
      element.getAttribute("aria-label") || element.getAttribute("title") || element.innerText,
    );
    return label.match(/^(like|comment|repost|send)(?:\b|$)/i)?.[1]?.toLowerCase() ?? null;
  }

  function engagementCounts(container, compactText) {
    const result = {};
    for (const element of container.querySelectorAll('button,[role="button"]')) {
      if (!ownsPostNode(container, element)) continue;
      const label = compactText(element.getAttribute("aria-label") || element.innerText);
      const visibleCount = compactText(element.innerText).match(/[\d,.]+(?:[KMB])?/i)?.[0] ?? "";
      if (/^Reaction button state:/i.test(label) && visibleCount) {
        result.like = visibleCount;
        continue;
      }
      if (/^Comment\b/i.test(label) && visibleCount) {
        result.comment = visibleCount;
        continue;
      }
      if (/^Repost\b/i.test(label) && visibleCount) {
        result.repost = visibleCount;
        continue;
      }
      const match = label.match(/([\d,.]+)\s+(reactions?|comments?|reposts?)/i);
      if (match) result[match[2].toLowerCase().replace(/s$/, "").replace("reaction", "like")] = match[1];
    }
    return result;
  }

  function extractLinkedInAttachments(container, helpers) {
    const attachments = [];
    for (const link of container.querySelectorAll('a[href]')) {
      if (!ownsPostNode(container, link)) continue;
      const directUrl = helpers.normalizeHttpsUrl(link.href);
      if (!directUrl) continue;
      const attachment = /\/jobs\/view\//i.test(directUrl)
        ? extractLinkedInJob(link, directUrl, helpers)
        : extractLinkedInExternalCard(link, directUrl, container, helpers);
      if (!attachment || attachments.some((value) => value.url === attachment.url)) continue;
      attachments.push(attachment);
      if (attachments.length >= 3) break;
    }
    return attachments;
  }

  function extractLinkedInJob(link, url, { compactText, normalizeHttpsUrl }) {
    const lines = String(link.innerText ?? "")
      .split(/\n+/)
      .map((line) => compactText(line))
      .filter(Boolean);
    const verified = lines.some((line) => /\bVerified job\b/i.test(line));
    const actionLabel = lines.find((line) => /^View job$/i.test(line)) ?? "View job";
    const footnote = lines.find((line) => /\balumni\b|\bwork here\b/i.test(line)) ?? "";
    const details = lines
      .filter((line) => line !== actionLabel && line !== footnote)
      .map((line) => line.replace(/\s*\(Verified job\)\s*$/i, "").trim())
      .filter(Boolean);
    const title = details[0] ?? "LinkedIn job";
    const distinctDetails = details.slice(1).filter((line) => line !== title);
    const images = [...link.querySelectorAll("img")].sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
    });
    return {
      kind: "job",
      title: compactText(title).slice(0, 300),
      subtitle: compactText(distinctDetails[0] ?? "").slice(0, 300),
      detail: compactText(distinctDetails[1] ?? "").slice(0, 300),
      actionLabel: compactText(actionLabel).slice(0, 80),
      footnote: compactText(footnote).slice(0, 300),
      url,
      imageUrl: linkedInThumbnailUrl(images[0]?.currentSrc || images[0]?.src, normalizeHttpsUrl),
      verified,
    };
  }

  function extractLinkedInExternalCard(link, directUrl, container, { compactText, normalizeHttpsUrl }) {
    const url = unwrapLinkedInExternalUrl(directUrl, normalizeHttpsUrl);
    if (!url) return null;
    const contentRoot = container.querySelector('[data-testid="expandable-text-box"]');
    if (contentRoot?.contains?.(link)) return null;
    const images = [...link.querySelectorAll("img")].sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
    });
    const rect = link.getBoundingClientRect?.() ?? { width: 0, height: 0 };
    const lines = String(link.innerText ?? "")
      .split(/\n+/)
      .map((line) => compactText(line))
      .filter(Boolean);
    const domain = new URL(url).hostname.replace(/^www\./i, "");
    const details = lines.filter((line) =>
      !/^https?:\/\//i.test(line) &&
      line.toLowerCase() !== domain.toLowerCase() &&
      !/^(?:learn more|visit website|open link)$/i.test(line),
    );
    const cardSized = rect.width >= 180 && rect.height >= 40;
    if (!cardSized && images.length === 0 && details.length < 2) return null;
    const title = details[0] || images[0]?.alt || domain;
    return {
      kind: "link_preview",
      title: compactText(title).slice(0, 300),
      subtitle: compactText(details[1] || "").slice(0, 300),
      detail: compactText(details[2] || "").slice(0, 300),
      actionLabel: "Open link",
      url,
      domain,
      imageUrl: linkedInThumbnailUrl(images[0]?.currentSrc || images[0]?.src, normalizeHttpsUrl),
    };
  }

  function unwrapLinkedInExternalUrl(value, normalizeHttpsUrl) {
    try {
      const url = new URL(value);
      const linkedInHost = url.hostname === "linkedin.com" || url.hostname.endsWith(".linkedin.com");
      if (!linkedInHost) return normalizeHttpsUrl(url.href);
      if (!/^\/safety\/go\/?$/i.test(url.pathname)) return null;
      const target = normalizeHttpsUrl(url.searchParams.get("url"));
      if (!target) return null;
      const targetURL = new URL(target);
      if (targetURL.hostname === "linkedin.com" || targetURL.hostname.endsWith(".linkedin.com")) return null;
      return targetURL.href;
    } catch {
      return null;
    }
  }

  function linkedInThumbnailUrl(value, normalizeHttpsUrl) {
    const normalized = normalizeHttpsUrl(value);
    if (!normalized) return null;
    try {
      const url = new URL(normalized);
      return url.hostname === "media.licdn.com" || url.hostname.endsWith(".licdn.com")
        ? url.href
        : null;
    } catch {
      return null;
    }
  }

  function profileIdentity(href) {
    try { const url = new URL(href); return url.protocol === "https:" && url.hostname === "www.linkedin.com"
      && /^\/in\/[^/]+\/?$/.test(url.pathname) ? `${url.origin}${url.pathname.replace(/\/$/, "")}` : ""; } catch { return ""; }
  }

  const linkedInCommentRootSelector = '.comments-comment-item, .comments-comment-entity, [data-id^="urn:li:comment:"], [id^="replaceableComment_urn:li:comment:"], [componentkey^="replaceableComment_urn:li:comment:"]';
  const linkedInCommentBodySelector = '.comments-comment-item__main-content, .comments-comment-item-content-body, .comments-comment-entity__content, [data-testid="expandable-text-box"]';
  const linkedInPostBodySelector = globalThis.AkuLinkedInPermalinkPolicy?.authoredBodySelector ??
    '[data-testid="expandable-text-box"], .update-components-text, .feed-shared-update-v2__description';

  function cleanCommentName(node, compactText) {
    const buttons = [...(node.querySelectorAll?.('button[aria-label]') || [])]
      .filter((button) => button.closest?.(linkedInCommentRootSelector) === node);
    for (const button of buttons) {
      const label = compactText(button.getAttribute?.("aria-label"));
      const match = label.match(/^View more options for (.+?)[’']s comment\.$/i);
      if (match?.[1]) return match[1].slice(0, 300);
    }
    return "";
  }

  function repostParent(container) {
    const policy = globalThis.AkuLinkedInPermalinkPolicy;
    const primary = resolvePostIdentity(container);
    if (primary.status !== "identified" || !policy?.repostSelector) return null;
    const parents = new Map();
    for (const anchor of container.querySelectorAll("a[href]")) {
      const repost = anchor.closest?.(policy.repostSelector);
      if (!repost || !container.contains(repost) || anchor.closest(policy.commentSelector) ||
          anchor.closest(policy.authoredBodySelector)) continue;
      const post = policy.nativePostFromUrl(anchor.href);
      if (post) parents.set(post.id, post.url);
    }
    return parents.size === 1 && !parents.has(primary.id) ? parents.values().next().value : null;
  }

  function interactionBanner(container, compactText) {
    const author = postAuthor(container, compactText);
    const lines = String(container.innerText || "").split(/\n+/).map(compactText).filter(Boolean);
    const index = lines.indexOf(author);
    const text = (index >= 0 ? lines.slice(0, index) : []).find((line) =>
      /\b(?:commented(?: on this)?|replied to .+|reposted(?: this)?|mengomentari(?: ini)?|membalas .+)$/i.test(line));
    if (!text) return null;
    const headers = [...container.querySelectorAll('.update-components-header__text-view, .feed-shared-header__text-view, [data-view-name="feed-social-context"]')];
    const header = headers.find((node) => compactText(node.innerText) === text);
    let actorNodes = header ? [...header.querySelectorAll('a[href*="/in/"]')] : [];
    // The current LinkedIn SDUI header may have no legacy header class. Accept
    // only a linked actor inside an ancestor whose complete visible text is the
    // already observed banner line, and never derive identity from plain text.
    if (!actorNodes.length) {
      for (const candidate of container.querySelectorAll('a[href*="/in/"]')) {
        if (candidate.closest?.(linkedInCommentRootSelector) || candidate.closest?.(linkedInPostBodySelector)) continue;
        for (let ancestor = candidate.parentElement; ancestor && ancestor !== container; ancestor = ancestor.parentElement) {
          if (compactText(ancestor.innerText) !== text) continue;
          if (ancestor.closest?.(linkedInCommentRootSelector) || ancestor.closest?.(linkedInPostBodySelector)) break;
          actorNodes.push(candidate);
          break;
        }
      }
    }
    const actors = actorNodes
      .map((node) => ({ url: profileIdentity(node.href), name: compactText(node.innerText).slice(0, 300) }))
      .filter((actor) => actor.url && actor.name);
    // A reply banner can mention both people. Only the leading linked name is
    // the actor; unlinked names never establish identity.
    const actorPrefix = text.replace(/\s+(?:commented(?: on this)?|replied to .+|reposted(?: this)?|mengomentari(?: ini)?|membalas .+)$/i, "").trim();
    const leadingActors = actors.filter((candidate) => candidate.name === actorPrefix);
    const leadingActorUrls = [...new Set(leadingActors.map((candidate) => candidate.url))];
    const actor = leadingActorUrls.length === 1 ? leadingActors.find((candidate) => candidate.url === leadingActorUrls[0]) : null;
    return { text: text.slice(0, 500), actor };
  }

  function extractLinkedInDirectContext(container, { compactText, structuredText }) {
    const banner = interactionBanner(container, compactText);
    if (!banner || /\breposted\b/i.test(banner.text)) return [];
    return extractActorComments(container, { compactText, structuredText }, banner);
  }

  function extractActorComments(container, { compactText, structuredText }, banner) {
    const selector = linkedInCommentRootSelector;
    const roots = [...new Set(container.querySelectorAll(selector))];
    const nodes = [];
    const visibility = new Map();
    const failedRootNodes = new Set();
    const own = (node, query) => [...(node.querySelectorAll?.(query) || [])]
      .filter((child) => child.closest?.(selector) === node);
    const isVisible = (node) => !node.getClientRects || node.getClientRects().length > 0;
    for (const node of roots) {
      try {
        const visible = isVisible(node);
        visibility.set(node, visible);
        if (visible) nodes.push(node);
      } catch {
        visibility.set(node, null);
        failedRootNodes.add(node);
      }
    }
    const authorOf = (node) => {
      const legacy = own(node, '.comments-post-meta__name-text, .comments-comment-meta__description-title, a[data-view-name="comment-actor"]')[0];
      if (legacy) {
        const url = profileIdentity(legacy.href || legacy.closest?.('a[href]')?.href);
        return { element: legacy, url, name: compactText(legacy.innerText).slice(0, 300), identityUrls: url ? [url] : [] };
      }
      const bodies = own(node, linkedInCommentBodySelector);
      const links = own(node, 'a[href*="/in/"]')
        .filter((link) => !bodies.some((body) => body.contains?.(link)))
        .map((element) => ({ element, url: profileIdentity(element.href || element.getAttribute?.('href')) }))
        .filter((author) => author.url);
      const identities = [...new Set(links.map((author) => author.url))];
      if (identities.length !== 1) {
        return { element: null, url: "", name: cleanCommentName(node, compactText), identityUrls: identities };
      }
      return {
        element: links.find((author) => author.url === identities[0]).element,
        url: identities[0],
        name: cleanCommentName(node, compactText),
        identityUrls: identities,
      };
    };
    const commentId = (node) => {
      const rawID = node.getAttribute?.('data-id') || node.getAttribute?.('data-comment-id') ||
        node.id?.replace(/^replaceableComment_/, '') || node.getAttribute?.('componentkey')?.replace(/^replaceableComment_/, '') || '';
      return /^(?:urn:li:comment:[A-Za-z0-9:(),_-]+|\d+)$/.test(rawID) ? rawID.slice(0, 200) : "";
    };
    const normalizeBodyText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
    const bodyEvidence = (node) => {
      const bodies = own(node, linkedInCommentBodySelector).filter(isVisible);
      const leafBodies = bodies.filter((candidate) => !bodies.some((other) =>
        other !== candidate && candidate.contains?.(other)));
      const candidatesByText = new Map();
      for (const candidate of leafBodies) {
        const fullText = String(structuredText?.(candidate) || compactText(candidate.innerText)).trim();
        const normalizedText = normalizeBodyText(fullText);
        if (normalizedText && !candidatesByText.has(normalizedText)) {
          candidatesByText.set(normalizedText, { body: candidate, fullText, normalizedText });
        }
      }
      const candidates = [...candidatesByText.values()];
      const resolved = candidates.length === 1 ? candidates[0] : null;
      const body = resolved?.body || null;
      const fullText = resolved?.fullText || "";
      const text = fullText.slice(0, 4000);
      const partial = Boolean(text && (fullText.length > 4000 || body?.querySelector?.('[data-testid="expandable-text-button"]')));
      let captureReason = "";
      if (candidates.length === 0) captureReason = "comment_body_not_observed";
      else if (candidates.length > 1) captureReason = "comment_body_ambiguous";
      return {
        body,
        text,
        partial,
        captureReason,
        comparisonText: captureReason ? "" : resolved.normalizedText,
      };
    };
    const baseEvidence = new Map();
    const baseFor = (node) => {
      if (!node) return null;
      if (baseEvidence.has(node)) return baseEvidence.get(node);
      try {
        const base = { node, id: commentId(node), author: authorOf(node), body: bodyEvidence(node) };
        baseEvidence.set(node, base);
        return base;
      } catch {
        failedRootNodes.add(node);
        const failed = { node, readFailed: true };
        baseEvidence.set(node, failed);
        return failed;
      }
    };
    const recordFor = (node) => {
      const base = baseFor(node);
      if (!base || base.readFailed) return null;
      let parentNode = null;
      let parentLookupFailed = false;
      try {
        parentNode = node.parentElement?.closest?.(selector) || null;
      } catch {
        parentLookupFailed = true;
        failedRootNodes.add(node);
      }
      const parentBaseCandidate = parentNode && visibility.get(parentNode) === true
        ? baseFor(parentNode)
        : null;
      const parentReadFailed = Boolean(parentNode && (
        failedRootNodes.has(parentNode) || parentBaseCandidate?.readFailed
      ));
      return {
        ...base,
        parentNode,
        parentBase: parentBaseCandidate && !parentBaseCandidate.readFailed ? parentBaseCandidate : null,
        parentLookupFailed,
        parentReadFailed,
        kind: !parentLookupFailed && parentNode ? "feed_reply" : "feed_comment",
      };
    };
    const records = [];
    for (const node of nodes) {
      const record = recordFor(node);
      if (record) records.push(record);
    }
    const uniqueValuesConflict = (values) => new Set(values.filter(Boolean)).size > 1;
    const authorUrls = (record) => [
      record.author?.url,
      ...(record.author?.identityUrls || []),
    ].filter(Boolean);
    const resolvedBodyTexts = (record) => record.body?.comparisonText ? [record.body.comparisonText] : [];
    const parentEvidenceConflicts = (group) => {
      const ancestryKnown = group.filter((record) => !record.parentLookupFailed);
      if (new Set(ancestryKnown.map((record) => Boolean(record.parentNode))).size > 1) return true;
      const parents = ancestryKnown.filter((record) => record.parentNode && record.parentBase);
      if (uniqueValuesConflict(parents.map((record) => record.parentBase.id))) return true;
      if (uniqueValuesConflict(parents.flatMap((record) => authorUrls(record.parentBase)))) return true;
      if (uniqueValuesConflict(parents.flatMap((record) => resolvedBodyTexts(record.parentBase)))) return true;
      return false;
    };
    const evidenceConflicts = (group) => (
      uniqueValuesConflict(group.flatMap(authorUrls)) ||
      uniqueValuesConflict(group.flatMap(resolvedBodyTexts)) ||
      parentEvidenceConflicts(group)
    );
    const recordsById = new Map();
    for (const record of records) {
      if (!record.id) continue;
      if (!recordsById.has(record.id)) recordsById.set(record.id, []);
      recordsById.get(record.id).push(record);
    }
    const ambiguousCommentIds = new Set([...recordsById]
      .filter(([, group]) => evidenceConflicts(group))
      .map(([id]) => id));
    const bodyEvidenceRank = (record) => record.body.comparisonText
      ? record.body.partial ? 2 : 3
      : 0;
    const preferredRecordById = new Map([...recordsById]
      .filter(([id]) => !ambiguousCommentIds.has(id))
      .map(([id, group]) => [id, [...group].sort((left, right) =>
        bodyEvidenceRank(right) - bodyEvidenceRank(left) ||
        nodes.indexOf(left.node) - nodes.indexOf(right.node))[0]]));
    const makeComment = (record) => ({
      kind: "comment",
      id: record.id,
      author: record.author?.name || "",
      text: record.body.text,
      availability: record.body.captureReason
        ? "reference_only"
        : record.body.partial ? "partial" : "captured",
      ...(record.body.captureReason ? { captureReason: record.body.captureReason } : {}),
    });
    const matchedGroups = [];
    if (banner.actor) {
      const stableGroups = new Map();
      const withoutIds = [];
      for (const record of records) {
        if (record.id) {
          if (!stableGroups.has(record.id)) stableGroups.set(record.id, []);
          stableGroups.get(record.id).push(record);
        } else {
          withoutIds.push(record);
        }
      }
      for (const [id, group] of stableGroups) {
        const matches = group.filter((record) => record.author?.url === banner.actor.url);
        if (!matches.length) continue;
        const conflicts = evidenceConflicts(group);
        const rankedMatches = [...matches].sort((left, right) =>
          bodyEvidenceRank(right) - bodyEvidenceRank(left) ||
          nodes.indexOf(left.node) - nodes.indexOf(right.node));
        matchedGroups.push({ id, records: group, record: rankedMatches[0], conflicts, order: nodes.indexOf(group[0].node) });
      }
      const exactUnknownIdClones = new Map();
      for (const record of withoutIds) {
        if (record.author?.url !== banner.actor.url) continue;
        const key = JSON.stringify({
          kind: record.kind,
          authorUrl: record.author.url,
          body: record.body.comparisonText || record.body.captureReason,
          parentId: record.parentBase?.id || "",
          parentAuthorUrl: record.parentBase?.author?.url || "",
          parentBody: record.parentBase?.body?.comparisonText || "",
        });
        if (!exactUnknownIdClones.has(key)) exactUnknownIdClones.set(key, []);
        exactUnknownIdClones.get(key).push(record);
      }
      for (const group of exactUnknownIdClones.values()) {
        matchedGroups.push({ id: "", records: group, record: group[0], conflicts: false, order: nodes.indexOf(group[0].node) });
      }
    }
    matchedGroups.sort((left, right) => left.order - right.order);

    const capturedAt = new Date().toISOString();
    const relationFor = (group) => {
      const record = group.record;
      const consistentKind = group.records.every((candidate) => candidate.kind === record.kind);
      const kind = consistentKind ? record.kind : "feed_comment";
      const target = group.conflicts
        ? { kind: "comment", id: group.id, availability: "reference_only", captureReason: "comment_identity_ambiguous" }
        : makeComment(record);
      const preferredParent = record.parentBase?.id
        ? preferredRecordById.get(record.parentBase.id) || record.parentBase
        : record.parentBase;
      const parentTarget = record.parentBase?.id && ambiguousCommentIds.has(record.parentBase.id)
        ? {
          kind: "comment",
          id: record.parentBase.id,
          availability: "reference_only",
          captureReason: "comment_identity_ambiguous",
        }
        : preferredParent ? makeComment(preferredParent)
          : record.parentReadFailed
            ? { kind: "comment", availability: "reference_only", captureReason: "comment_read_failed" }
            : null;
      return {
        kind,
        actor: banner.actor?.name || "",
        actorUrl: banner.actor?.url || "",
        observedText: banner.text,
        provenance: "observed_dom",
        capturedAt,
        matchBasis: "actor_profile",
        target,
        ...(!group.conflicts && record.kind === "feed_reply" && parentTarget
          ? { parent: parentTarget }
          : {}),
      };
    };
    if (!matchedGroups.length) {
      let captureReason = "matching_comments_not_observed";
      if (!banner.actor) captureReason = "actor_identity_unresolved";
      else if (failedRootNodes.size > 0) captureReason = "comment_read_failed";
      else if (roots.length === 0) captureReason = "comments_not_observed";
      else if (nodes.length === 0) captureReason = "comments_not_visible";
      else if (records.some((record) => !record.author?.url)) captureReason = "comment_author_unresolved";
      const relation = {
        kind: /\b(?:replied|membalas)\b/i.test(banner.text) ? "feed_reply" : "feed_comment",
        actor: banner.actor?.name || "",
        actorUrl: banner.actor?.url || "",
        observedText: banner.text,
        provenance: "observed_dom",
        capturedAt,
        target: { kind: "comment", availability: "reference_only", captureReason },
      };
      if (failedRootNodes.size) relation.commentReadErrorCount = failedRootNodes.size;
      return [relation];
    }
    const rankedGroups = [...matchedGroups].sort((left, right) => {
      const rank = (group) => group.conflicts || !group.record.body.comparisonText
        ? 0
        : group.record.body.partial ? 1 : 2;
      return rank(right) - rank(left) || left.order - right.order;
    });
    const selectedGroups = rankedGroups.slice(0, 8).sort((left, right) => left.order - right.order);
    const relations = selectedGroups.map(relationFor);
    const omittedCommentCount = Math.max(0, matchedGroups.length - relations.length);
    if (omittedCommentCount) relations[0].omittedCommentCount = omittedCommentCount;
    if (failedRootNodes.size) relations[0].commentReadErrorCount = failedRootNodes.size;
    return relations;
  }
})();
