(() => {
  const registry = globalThis.AkuSourceAdapters;
  if (!registry) throw new Error("AkuBridge source-adapter runtime was not loaded.");

  const candidateSelectors = Object.freeze([
    'div[aria-posinset]',
    '[role="feed"] > div [role="article"]',
    'main [role="feed"] [role="article"]',
    'main [role="article"]',
  ]);
  const postActionSelector = '[aria-label^="Actions for this post by "]';
  const postMediaSelector = [
    'a[href*="/photo"] img[src]',
    'a[href*="/videos/"] img[src]',
    'a[href*="/reel/"] img[src]',
    '[data-ad-preview="message"] ~ * img[src]',
    'video',
  ].join(", ");
  const mediaEvidenceRuntime = globalThis.AkuMediaPostProcessor?.createEvidenceRuntime?.({
    source: "facebook",
    candidateIdFromContainer: facebookCandidateIdFromContainer,
    normalizeCandidateId: (value) => facebookPlatformIdFromCandidates([value]),
    normalizeMedia: normalizeFacebookStructuredMedia,
    ttlMs: 15 * 60 * 1_000,
  }) ?? null;

  registry.register({
    source: "facebook",
    version: "facebook-dom-v19",
    mediaHosts: Object.freeze(["fbcdn.net", "fbsbx.com"]),
    structuredMediaEvidence: Object.freeze({
      payloadField: "facebookStructuredMediaEvidence",
      runtime: () => mediaEvidenceRuntime,
      coverageKey: "facebookStructuredMediaEvidence",
      label: "Facebook media evidence",
    }),
    platformIdFromCandidates: facebookPlatformIdFromCandidates,
    resolvePostIdentity: facebookPostIdentity,
    ownsPostNode: ownsFacebookNode,
    ownership: {
      roles: ["primary","asset","comment","repost"],
      capture: "pin_if_known",
    },
    qualityProfile: "social-post-v2",
    evidenceProfile: Object.freeze({
      contentFamily: "feed_post",
      modalities: Object.freeze(["text", "image", "video", "attachment", "quoted_post"]),
    }),
    qualitySelectors: Object.freeze({
      author: `${postActionSelector}, h2 a[role="link"], h3 a[role="link"], h4 a[role="link"], strong a[role="link"], `
        + 'a[role="link"][aria-label], a[role="link"][href*="facebook.com/"]',
      avatar: 'a[role="link"] img[src]',
      content: '[data-ad-preview="message"], [data-ad-comet-preview="message"], div[dir="auto"]',
      media: postMediaSelector,
      timestamp: 'a[target="_blank"], a[href*="/posts/"], '
        + 'a[href*="story_fbid="], a[href*="/permalink/"]',
    }),
    freshness: Object.freeze({
      version: "facebook-freshness-v1",
      verification: Object.freeze({ enabled: false }),
      wakeWhenBackground: true,
      settledWakeIsCurrent: true,
      wakeObservationMs: 4_000,
      probeIntervalMs: 250,
      revealSupported: false,
      pendingContentPattern: /^(?:new posts?|see new posts?)$/i,
    }),
    mediaAcquisition: Object.freeze({
      version: "facebook-media-acquisition-v2",
      maxAttempts: 1,
      settleMs: 900,
      quietRecovery: "bounded_dom",
      createOwnerGuard: (container, id) => () => Boolean(id) && facebookCandidateIdFromContainer(container) === id,
      isComplete: (media, { contentKind, expectedKinds = [] } = {}) => {
        const videos = (media ?? []).filter(entry => entry.kind === "video");
        if (!videos.length) return contentKind !== "video" && !expectedKinds.includes("video");
        return videos.every(entry => entry.playbackMode === "inline" && safeFacebookMediaUrl(entry.playbackUrl, "video"));
      },
      detectExpectedKinds: (container, helpers) => facebookMediaRoots(container, helpers).map(({ kind }) => kind),
      extractStructuredCandidates: (container) => (
        mediaEvidenceRuntime?.lookupContainer?.(container) ?? []
      ).map((entry) => ({
        ...entry,
        trustedMediaRoot: true,
        urlSource: entry.provenance ?? "facebook_structured_json",
      })),
      extractCandidates: (container, helpers) => facebookMediaRoots(container, helpers).flatMap(({ root, kind }) =>
        helpers.collectRootCandidates(root, {
          kind,
          alt: root.getAttribute?.("aria-label") || root.getAttribute?.("alt") || "",
        })),
    }),
    captureTuning: Object.freeze({
      // Facebook virtualizes its Home Feed aggressively. One ordinary 0.75-viewport
      // step can remain inside a single tall gallery post, so advance farther without
      // changing the bounded scroll count or the behavior of any other adapter.
      scrollStepMultiplier: 2,
      // Prefer the next already-admitted Home Feed card over landing inside one
      // tall gallery post. The generic bounded scroll remains the fallback.
      scrollStrategy: "next_candidate",
    }),
    matchesPage: () => ["facebook.com", "www.facebook.com"].includes(window.location.hostname),
    availability: () => {
      const heading = [...document.querySelectorAll("h1, h2, h3")]
        .map((node) => String(node.textContent ?? "").trim())
        .find(Boolean) ?? "";
      const pageText = `${heading}\n${String(document.body?.innerText ?? "").slice(0, 2_000)}`;
      const pathOutage = window.location.pathname === "/sorry.php"
        && new URLSearchParams(window.location.search).get("msg") === "account";
      const textOutage = /account temporarily unavailable/i.test(pageText)
        && /unavailable due to a site issue/i.test(pageText)
        && !document.querySelector('div[aria-posinset], [role="feed"]');
      const unavailable = pathOutage || textOutage;
      if (!unavailable) return null;
      return Object.freeze({
        state: "source_unavailable",
        code: "site_outage",
        message: "Facebook reports that the account is temporarily unavailable due to a site issue.",
        retryable: true,
      });
    },
    loginRequired: () => /\/login|\/checkpoint/i.test(window.location.pathname) || Boolean(
      document.querySelector('input[name="email"], input[name="pass"], form[action*="login"]'),
    ),
    feedRootPresent: () => Boolean(document.querySelector('div[aria-posinset], main [role="feed"], [role="feed"], main')),
    discoverCandidates: ({ uniqueElements }) => {
      const matches = candidateSelectors.map(selector => [...document.querySelectorAll(selector)]);
      const selectorCounts = Object.fromEntries(candidateSelectors.map((selector, i) => [selector, matches[i].length]));
      const actionAnchoredCandidates = [...document.querySelectorAll(postActionSelector)]
        .map((action) => action.closest?.('div[aria-posinset], [role="article"]'))
        .filter(Boolean);
      const readinessCandidates = uniqueElements([
        ...actionAnchoredCandidates,
        ...matches.flat(),
      ]);
      const admission = readinessCandidates.map((candidate) => ({
        candidate,
        ...facebookPostAdmission(candidate),
      }));
      const candidates = admission.filter((entry) => entry.accepted)
        .map((entry) => entry.candidate);
      const admissionCounts = admission.reduce((counts, entry) => {
        const key = entry.accepted ? `admitted:${entry.reason}` : `rejected:${entry.reason}`;
        counts[key] = (counts[key] || 0) + 1;
        return counts;
      }, {});
      const admittedReasons = {};
      const rejectedReasons = {};
      for (const entry of admission) {
        const target = entry.accepted ? admittedReasons : rejectedReasons;
        target[entry.reason] = (target[entry.reason] || 0) + 1;
      }
      return {
        candidates,
        readinessCandidates,
        semanticCandidateCount: candidates.length,
        actionAnchoredCandidateCount: actionAnchoredCandidates.length,
        strategy: actionAnchoredCandidates.length > 0
          ? "post_action_anchor"
          : candidateSelectors.find((selector) => selectorCounts[selector] > 0) ?? "none",
        selectorCounts: {
          ...selectorCounts,
          [postActionSelector]: actionAnchoredCandidates.length,
          ...admissionCounts,
        },
        candidateDiagnostics: {
          structuralCandidates: readinessCandidates.length,
          eligibleCandidates: candidates.length,
          actionAnchoredCandidates: actionAnchoredCandidates.length,
          admittedReasons,
          rejectedReasons,
        },
      };
    },
    findAuthor: (container, { compactText }) => {
      const actionAuthor = facebookActionAuthor(container, compactText);
      if (actionAuthor) return actionAuthor;
      for (const selector of ['h2 a[role="link"]', 'h3 a[role="link"]', 'h4 a[role="link"]', 'strong a[role="link"]']) {
        const author = compactText(container.querySelector(selector)?.innerText);
        if (author && !/^(?:Facebook|Sponsored)$/i.test(author)) return author.slice(0, 300);
      }
      return facebookHeaderAuthor(container, compactText);
    },
    findAvatar: (container, { normalizeHttpUrl }) => {
      const images = [...container.querySelectorAll('a[role="link"] img[src]')];
      const avatar = images.find((image) => {
        const rect = image.getBoundingClientRect();
        return rect.width >= 28 && rect.width <= 80 && rect.height >= 28 && rect.height <= 80;
      });
      return normalizeHttpUrl(avatar?.currentSrc || avatar?.src);
    },
    contentRootSelector: '[data-ad-preview="message"], [data-ad-comet-preview="message"]',
    contentExpansion: Object.freeze({
      buttonSelector: '[role="button"]',
      restorable: true,
      attempts: 10,
      intervalMs: 40,
    }),
    avatarFallbackSelectors: Object.freeze(['a[role="link"] img[src]']),
    mediaRendering: Object.freeze({
      trustedRootSelector: 'a[href*="/photo"], a[href*="/videos/"], a[href*="/reel/"]',
      videoRootSelector: 'a[href*="/videos/"], a[href*="/reel/"], [aria-label="Video player"]',
    }),
    permalinkPatterns: Object.freeze([
      /\/posts\//,
      /\/permalink\//,
      /\/story\.php/,
      /\/photo/,
      /\/videos\//,
      /\/reel\//,
      /\/watch\/\?v=/,
      /\/video\.php\?v=/,
    ]),
    extractText: (container, { compactText, structuredText }) => {
      const read = typeof structuredText === "function" ? structuredText : compactText;
      const explicit = container.querySelector(
        '[data-ad-preview="message"], [data-ad-comet-preview="message"]',
      );
      if (explicit) return stripExpansionControl(read(explicit));
      const meaningful = [...container.querySelectorAll('div[dir="auto"]')]
        .map((element) => stripExpansionControl(read(element)))
        .filter((text) => text.length >= 20 && !isControlText(text));
      return meaningful.sort((left, right) => right.length - left.length)[0] ?? "";
    },
    extractSemantics: (container, { compactText, normalizeHttpUrl }) => {
      const text = compactText(container.innerText);
      const relationshipType = /\bshared a (?:post|memory)\b/i.test(text) ? "repost" : "original";
      const parentPermalink = relationshipType === "repost"
        ? facebookCanonicalPostURLs(container, normalizeHttpUrl)[1] ?? null
        : null;
      return {
        contentKind: [...container.querySelectorAll("video")].some(node => ownsFacebookNode(container, node)) ? "video" : "post",
        relationshipType,
        parentPermalink,
        engagement: engagementCounts(container, compactText),
      };
    },
    extractPresentation: (container, { compactText }) => {
      const lines = String(container.innerText ?? "").split(/\n+/).map(compactText).filter(Boolean);
      const sponsored = lines.some((line) => /^Sponsored$/i.test(line));
      const timestampText = facebookRenderedRelativeTime(container)
        || lines.find((line) => /^\d+\s*(?:m|h|d|w|mo|y)\b/i.test(line))
        || "";
      return {
        socialContext: lines.find((line) => /\bshared (?:this|a post)|commented on this$/i.test(line)) ?? "",
        attributionText: sponsored ? "Sponsored" : "",
        timestampText,
        timestampAvailability: timestampText
          ? "relative_text"
          : sponsored
            ? "not_exposed_promoted"
            : "unavailable",
        promoted: sponsored,
        originSignals: registry.extractOriginSignals(container, {
          source: "facebook",
          definitions: [{
            kind: "platform_ai_label",
            scope: "attached_media",
            labels: ["AI info", "Made with AI", "Imagined with AI"],
          }],
        }),
      };
    },
    estimateRelativeTimestamp: estimateFacebookRelativeTimestamp,
    findPermalinkDetails: (container, { normalizeHttpUrl }) => {
      const evidence = facebookPostPermalink(container, normalizeHttpUrl);
      return evidence?.url ? evidence : null;
    },
    imageSelector: "img[src]",
    shouldSkipImage: (image) => {
      const rect = image.getBoundingClientRect();
      return Boolean(image.closest('a[role="link"]')) && rect.width <= 96 && rect.height <= 96;
    },
  });

  function facebookPlatformIdFromCandidates(values) {
    for (const value of Array.isArray(values) ? values : []) {
      const candidate = String(value ?? "");
      const direct = candidate.match(/^facebook:post:(pfbid[A-Za-z0-9]+|\d+)$/i)?.[1];
      const id = direct
        ?? candidate.match(/[?&](?:story_fbid|fbid|photo_id|v)=(\d+)/i)?.[1]
        ?? candidate.match(/[?&]set=pcb\.(\d+)/i)?.[1]
        ?? candidate.match(/\/(?:posts|videos|reel)\/(pfbid[A-Za-z0-9]+|\d+)/i)?.[1];
      if (id) return `facebook:post:${id}`;
    }
    return null;
  }

  function facebookCandidateIdFromContainer(container) {
    return facebookPostIdentity(container).id ?? null;
  }

  function facebookPostIdentity(container) {
    if (!container || container.isConnected === false) return { status: "unverified" };
    const evidence = facebookPostPermalink(container, value => value);
    const id = evidence?.id ?? facebookPlatformIdFromCandidates([evidence?.url]);
    return id ? { status: "identified", id, ...evidence } : { status: "missing" };
  }

  function inPrimaryCard(container, node) {
    const nested = node.closest?.('article, [role="article"], [role="comment"], [data-comment-id], blockquote');
    return !nested || nested === container || !container.contains?.(nested);
  }

  function ownsFacebookNode(container, node) {
    if (!inPrimaryCard(container, node)) return false;
    if (!node.matches?.("video, img")) return true;
    const anchor = node.closest?.("a[href]");
    if (!anchor) return true;
    const link = canonicalFacebookPostURL(anchor.href, value => value);
    return !link || facebookPlatformIdFromCandidates([link.url]) === facebookCandidateIdFromContainer(container);
  }

  function normalizeFacebookStructuredMedia(value) {
    if (!value || value.kind !== "video") return null;
    const posterUrl = safeFacebookMediaUrl(value.posterUrl || value.url, "image");
    const playbackUrl = safeFacebookMediaUrl(value.playbackUrl, "video");
    if (!posterUrl || !playbackUrl) return null;
    return Object.freeze({
      kind: "video",
      url: posterUrl,
      posterUrl,
      playbackUrl,
      playbackMode: "inline",
      width: positiveMediaDimension(value.width),
      height: positiveMediaDimension(value.height),
      provenance: String(value.provenance || "facebook_structured_json").slice(0, 60),
    });
  }

  function safeFacebookMediaUrl(value, kind) {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      if (
        url.protocol !== "https:" || url.username || url.password || url.port ||
        !["fbcdn.net", "fbsbx.com"].some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
      ) return null;
      if (kind === "video" && !/\.mp4$/i.test(url.pathname)) return null;
      if (kind === "image" && !/\.(?:avif|gif|jpe?g|png|webp)$/i.test(url.pathname)) return null;
      url.hash = "";
      return url.href;
    } catch {
      return null;
    }
  }

  function positiveMediaDimension(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.min(8_192, Math.round(number)) : 0;
  }

  function facebookPostAdmission(candidate) {
    if (candidate.closest?.('[aria-label="Stories"], [aria-label="Reels"]')) {
      return { accepted: false, reason: "non_feed_surface" };
    }
    if (candidate.querySelector?.('[aria-label^="Actions for this reel by "]')) {
      return { accepted: false, reason: "reel_surface" };
    }
    if (candidate.parentElement?.closest?.('[role="article"]')) {
      return { accepted: false, reason: "nested_article" };
    }
    if (candidate.querySelector?.(postActionSelector)) {
      return { accepted: true, reason: "post_action_anchor" };
    }
    const actions = [...candidate.querySelectorAll('[role="button"], button')]
      .map((button) => String(button.getAttribute?.("aria-label") || button.innerText || "").trim())
      .map(facebookActionKind)
      .filter(Boolean);
    if (new Set(actions).size >= 2) {
      return { accepted: true, reason: "post_action_cluster" };
    }
    const anchors = [...candidate.querySelectorAll('a[href]')];
    const stablePermalink = anchors.some((anchor) => isFacebookPostHref(anchor.href));
    if (!stablePermalink) {
      return { accepted: false, reason: "no_stable_post_identity" };
    }
    const authorEvidence = Boolean(candidate.querySelector?.(
      'h2 a[role="link"], h3 a[role="link"], h4 a[role="link"], strong a[role="link"], a[role="link"][aria-label]',
    ));
    if (!authorEvidence) {
      return { accepted: false, reason: "no_author_evidence" };
    }
    const explicitText = String(candidate.querySelector?.(
      '[data-ad-preview="message"], [data-ad-comet-preview="message"]',
    )?.innerText ?? "").trim();
    const mediaEvidence = Boolean(candidate.querySelector?.(postMediaSelector));
    const timestampEvidence = anchors.some((anchor) =>
      anchor.target === "_blank" || /\b\d{1,3}\s*(?:m|h|d|w|y)\b/i.test(
        String(anchor.innerText ?? anchor.getAttribute?.("aria-label") ?? ""),
      )
    );
    if (!explicitText && !mediaEvidence && !timestampEvidence) {
      return { accepted: false, reason: "no_post_evidence" };
    }
    return { accepted: true, reason: "stable_identity_evidence" };
  }

  function isFacebookPostHref(value) {
    try {
      const url = new URL(String(value ?? ""), "https://www.facebook.com/");
      if (!["facebook.com", "www.facebook.com"].includes(url.hostname)) return false;
      return /\/(?:posts|videos)\/(?:pfbid[A-Za-z0-9]+|\d+)/i.test(url.pathname)
        || /^\/(?:story|permalink)\.php$/i.test(url.pathname)
          && Boolean(url.searchParams.get("story_fbid"))
        || /^\/(?:watch\/|video\.php)$/i.test(url.pathname)
          && Boolean(url.searchParams.get("v"))
        || /^\/(?:photo\/|photo\.php)$/i.test(url.pathname)
          && Boolean(
            url.searchParams.get("fbid") ||
            url.searchParams.get("photo_id") ||
            url.searchParams.get("set")?.match(/^pcb\.\d+$/i),
          );
    } catch {
      return false;
    }
  }

  function facebookActionAuthor(container, compactText) {
    const label = compactText(container.querySelector?.(postActionSelector)?.getAttribute?.("aria-label"));
    const author = label.match(/^Actions for this post by (.+)$/i)?.[1]?.trim() ?? "";
    return isFacebookAuthorLabel(author) ? author.slice(0, 300) : "";
  }

  function facebookHeaderAuthor(container, compactText) {
    const contentRoot = container.querySelector(
      '[data-ad-preview="message"], [data-ad-comet-preview="message"]',
    );
    for (const anchor of container.querySelectorAll('a[role="link"][href]')) {
      if (contentRoot && typeof anchor.compareDocumentPosition === "function") {
        const followsContent = anchor.compareDocumentPosition(contentRoot) & 2;
        if (followsContent) continue;
      }
      const label = compactText(anchor.innerText || anchor.getAttribute?.("aria-label"));
      if (!isFacebookAuthorLabel(label) || !isFacebookProfileLink(anchor.href)) continue;
      return label.slice(0, 300);
    }
    return "";
  }

  function isFacebookAuthorLabel(value) {
    return value.length >= 2 && value.length <= 120 &&
      !/^(?:Facebook|Sponsored|See more|See less|Hide post\b|Online status indicator\b|Active$)/i.test(value);
  }

  function isFacebookProfileLink(value) {
    try {
      const url = new URL(String(value ?? ""), "https://www.facebook.com/");
      if (url.hostname !== "facebook.com" && url.hostname !== "www.facebook.com") return false;
      if (/^\/profile\.php$/i.test(url.pathname)) return Boolean(url.searchParams.get("id"));
      return !isFacebookNavigationPath(url.pathname);
    } catch {
      return false;
    }
  }

  function facebookRenderedRelativeTime(container) {
    const readStyle = typeof globalThis.getComputedStyle === "function"
      ? (element) => globalThis.getComputedStyle(element)
      : typeof globalThis.window?.getComputedStyle === "function"
        ? (element) => globalThis.window.getComputedStyle(element)
        : null;
    if (typeof readStyle !== "function") return "";
    for (const anchor of container.querySelectorAll('a[target="_blank"]')) {
      const glyphs = [...anchor.querySelectorAll("span")].map((span) => {
        // Facebook inserts invisible combining/control characters between the
        // visible timestamp glyphs. Remove only those format characters before
        // validating each rendered glyph; CSS geometry still rejects decoys.
        const value = String(span.textContent ?? "")
          .replace(/[\u034f\u200b-\u200d\u2060\ufeff]/g, "")
          .trim();
        if (!/^[0-9smhdwy]$/i.test(value)) return null;
        const style = readStyle(span);
        const rect = span.getBoundingClientRect?.();
        if (style?.position === "absolute" || style?.display === "none" ||
            style?.visibility === "hidden" || Number(style?.opacity) === 0 ||
            !rect || rect.width <= 0 || rect.height <= 0) return null;
        return { value, x: rect.left, y: rect.top };
      }).filter(Boolean).sort((left, right) => Math.abs(left.y - right.y) > 2
        ? left.y - right.y
        : left.x - right.x);
      const value = glyphs.map((glyph) => glyph.value).join("").toLowerCase();
      if (/^\d{1,3}(?:m|h|d|w|y)$/.test(value)) return value;
    }
    return "";
  }

  function estimateFacebookRelativeTimestamp(value, capturedAt) {
    const match = String(value ?? "").trim().match(/^(\d{1,3})\s*(m|h|d|w|y)\b/i);
    const capturedMs = Date.parse(capturedAt);
    if (!match || !Number.isFinite(capturedMs)) return null;
    const amount = Number.parseInt(match[1], 10);
    const unit = match[2].toLowerCase();
    if (!Number.isInteger(amount) || amount < 1) return null;
    const estimate = new Date(capturedMs);
    const precision = { m: "minute", h: "hour", d: "day", w: "week", y: "year" }[unit];
    if (unit === "m") {
      estimate.setUTCSeconds(0, 0);
      estimate.setUTCMinutes(estimate.getUTCMinutes() - amount);
    } else if (unit === "h") {
      estimate.setUTCMinutes(0, 0, 0);
      estimate.setUTCHours(estimate.getUTCHours() - amount);
    } else if (unit === "d") {
      estimate.setUTCHours(0, 0, 0, 0);
      estimate.setUTCDate(estimate.getUTCDate() - amount);
    } else if (unit === "w") {
      estimate.setUTCHours(0, 0, 0, 0);
      estimate.setUTCDate(estimate.getUTCDate() - amount * 7);
    } else {
      estimate.setTime(Date.UTC(estimate.getUTCFullYear() - amount, 0, 1));
    }
    return {
      publishedAt: estimate.toISOString(),
      amount,
      unit,
      precision,
      estimated: true,
    };
  }

  function facebookActionKind(label) {
    if (/^(?:Like|React)(?:\b|$)/i.test(label)) return "like";
    if (/^(?:Comment|Leave a comment)(?:\b|$)/i.test(label)) return "comment";
    if (/^(?:Share|Send)(?:\b|$)/i.test(label)) return "share";
    return "";
  }

  function facebookPostPermalink(container, normalizeHttpUrl) {
    const { primary, videos } = facebookCanonicalPostURLs(container, normalizeHttpUrl, true);
    for (const name of ["data-urn", "data-id"]) {
      const value = container.getAttribute?.(name);
      if (!value) continue;
      const link = canonicalFacebookPostURL(value, normalizeHttpUrl);
      if (link?.source === "post_anchor" || link?.source === "story_anchor") primary.push(link);
      else if (/^facebook:post:(?:pfbid[A-Za-z0-9]+|\d+)$/i.test(value)) {
        primary.push({ id: facebookPlatformIdFromCandidates([value]), url: null, source: "post_attribute" });
      }
    }
    const candidates = primary.length ? primary : videos;
    const ids = new Set(candidates.map(entry => entry.id ?? facebookPlatformIdFromCandidates([entry.url])));
    if (ids.size !== 1) return null;
    return candidates.find(entry => entry.url) ?? candidates[0];
  }

  function facebookCanonicalPostURLs(container, normalizeHttpUrl, withSource = false) {
    const anchors = [...container.querySelectorAll('a[href]')].filter(anchor => !withSource ||
      (inPrimaryCard(container, anchor) && !anchor.closest?.('[data-ad-preview="message"], [data-ad-comet-preview="message"]')));
    const direct = [];
    const timed = [];
    for (const anchor of anchors) {
      const entry = canonicalFacebookPostURL(anchor.href, normalizeHttpUrl);
      if (!entry) continue;
      direct.push(entry);
      if (withSource && anchor.querySelector?.("time")) timed.push(entry);
    }
    // Keep all timestamp identities so conflicting owners fail the ID check.
    if (timed.length) return { primary: timed };
    const uniqueDirect = [...new Map(direct.map((entry) => [entry.url, entry])).values()];
    if (!withSource && uniqueDirect.length) return uniqueDirect.map(entry => entry.url);
    const posts = uniqueDirect.filter(entry => entry.source === "post_anchor" || entry.source === "story_anchor");
    if (posts.length) return { primary: posts };

    const parentPostIds = anchors.map((anchor) => {
      try {
        const url = new URL(anchor.href);
        if (!["https://facebook.com", "https://www.facebook.com"].includes(url.origin) ||
            url.username || url.password || !/^\/photos?(?:\.php|\/|$)/i.test(url.pathname)) return null;
        return url.searchParams.get("set")?.match(/^pcb\.(\d+)$/i)?.[1] ?? null;
      } catch {
        return null;
      }
    }).filter(Boolean);
    if (!parentPostIds.length) return withSource ? { primary: [], videos: uniqueDirect } : [];
    const author = facebookProfileIdentity(container);
    const fallback = [...new Set(parentPostIds)].map((postId) => {
      const url = author?.path
        ? `https://www.facebook.com${author.path}/posts/${postId}/`
        : author?.id
          ? `https://www.facebook.com/story.php?story_fbid=${postId}&id=${author.id}`
          : null;
      return url ? { url, source: "media_parent_id" } :
        { url: null, id: "facebook:post:" + postId, source: "media_parent_id" };
    });
    return withSource ? { primary: fallback } : fallback.map(entry => entry.url).filter(Boolean);
  }

  function canonicalFacebookPostURL(value, normalizeHttpUrl) {
    const normalized = normalizeHttpUrl(value);
    if (!normalized) return null;
    try {
      const url = new URL(normalized);
      if (url.protocol !== "https:" || url.username || url.password || url.port ||
          !["facebook.com", "www.facebook.com"].includes(url.hostname)) return null;
      const postPath = url.pathname.match(/^(\/(?:groups\/[^/]+|[^/]+)\/posts\/(?:pfbid[A-Za-z0-9]+|\d+))\/?$/i);
      if (postPath) return { url: `https://www.facebook.com${postPath[1]}/`, source: "post_anchor" };
      const videoPath = url.pathname.match(/^(\/(?:[^/]+\/)?videos\/(\d+))\/?$/i);
      if (videoPath) return { url: `https://www.facebook.com${videoPath[1]}/`, source: "video_anchor" };
      const reelPath = url.pathname.match(/^\/reel\/(\d+)\/?$/i);
      if (reelPath) return { url: `https://www.facebook.com/reel/${reelPath[1]}/`, source: "embedded_video_anchor" };
      if (/^\/(?:watch\/|video\.php)$/i.test(url.pathname) && /^\d+$/.test(url.searchParams.get("v") ?? "")) {
        return { url: `https://www.facebook.com/watch/?v=${url.searchParams.get("v")}`, source: "video_anchor" };
      }
      if (/^\/(?:story|permalink)\.php$/i.test(url.pathname)) {
        const story = url.searchParams.get("story_fbid");
        const owner = url.searchParams.get("id");
        if (/^\d+$/.test(story ?? "") && /^\d+$/.test(owner ?? "")) {
          return {
            url: `https://www.facebook.com/story.php?story_fbid=${story}&id=${owner}`,
            source: "story_anchor",
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  function facebookProfileIdentity(container) {
    for (const anchor of container.querySelectorAll('a[role="link"][href]')) {
      try {
        const url = new URL(anchor.href);
        if (url.hostname !== "facebook.com" && url.hostname !== "www.facebook.com") continue;
        if (/^\/profile\.php$/i.test(url.pathname) && /^\d+$/.test(url.searchParams.get("id") ?? "")) {
          return { id: url.searchParams.get("id"), path: "" };
        }
        if (/^\/[^/?#]+\/?$/.test(url.pathname) && !isFacebookNavigationPath(url.pathname)) {
          return { id: "", path: url.pathname.replace(/\/$/, "") };
        }
      } catch {
        // Ignore non-URL evidence.
      }
    }
    return null;
  }

  function isFacebookNavigationPath(value) {
    return /^\/(?:$|watch|marketplace|groups|events|gaming|reel|photo|photos|videos|posts|permalink|story\.php)(?:\/|$)/i.test(value);
  }

  function facebookMediaRoots(container, { excludeRoot, uniqueElements }) {
    return uniqueElements([...container.querySelectorAll(postMediaSelector)])
      .filter((root) => !excludeRoot?.contains?.(root) && ownsFacebookNode(container, root))
      .map((root) => ({
        root,
        kind: root.matches?.("video") || root.closest?.('a[href*="/videos/"], a[href*="/reel/"], [aria-label="Video player"]')
          ? "video"
          : "image",
      }));
  }

  function engagementCounts(container, compactText) {
    const result = {};
    for (const element of container.querySelectorAll('[aria-label], [role="button"]')) {
      const label = compactText(element.getAttribute?.("aria-label") || element.innerText);
      const match = label.match(/([\d,.]+(?:[KMB])?)\s+(reactions?|comments?|shares?)/i);
      if (!match) continue;
      result[match[2].toLowerCase().replace(/s$/, "").replace("reaction", "like")] = match[1];
    }
    return result;
  }

  function stripExpansionControl(value) {
    return String(value ?? "").replace(/(?:\s+|^)(?:See more|See less)$/i, "").trim();
  }

  function isControlText(value) {
    return /^(?:Like|Comment|Share|Send|Sponsored|See more|See less)$/i.test(value);
  }
})();
