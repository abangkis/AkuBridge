(() => {
  const expansionContexts = new WeakMap();

  // Shared classification only: readiness is never account or admission proof.
  // Callers retain their own visibility measurements and adapter assessment.
  function sourceReadinessState({ availability, loginRequired = false,
    visibleCandidateCount = 0, visibleStructuralCandidateCount = 0,
    loading = false, documentReady = false, candidateCount = 0,
    structuralCandidateCount = 0, feedRootPresent = false } = {}) {
    return availability?.state ?? (loginRequired ? "login_required"
      : visibleCandidateCount > 0 ? "feed_ready"
      : visibleStructuralCandidateCount > 0 ? "feed_empty"
      : loading || !documentReady ? "loading"
      : candidateCount > 0 || structuralCandidateCount > 0 ? "feed_not_visible"
      : feedRootPresent ? "selector_mismatch" : "page_shell");
  }

  function structuredText(value, excludedNode = null) {
    if (typeof value === "string") return normalizeStructuredWhitespace(value);
    if (!value || typeof value !== "object") return "";
    if (!value.childNodes || value.childNodes.length === 0) {
      return normalizeStructuredWhitespace(value.innerText || value.textContent || "");
    }
    return normalizeStructuredWhitespace(readStructuredNode(value, excludedNode));
  }

  function readStructuredNode(node, excludedNode) {
    if (!node || node === excludedNode) return "";
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeType !== 1) return "";
    const tag = String(node.tagName || "").toLowerCase();
    if (tag === "img") return node.getAttribute?.("alt") || "";
    if (tag === "br") return "\n";
    const body = [...(node.childNodes || [])].map((child) => readStructuredNode(child, excludedNode)).join("");
    return ["div", "p", "li", "section", "article"].includes(tag) ? `${body}\n` : body;
  }

  function normalizeStructuredWhitespace(value) {
    return String(value || "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/[\t\f\v\u00a0 ]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  const X_ACCESS_CHALLENGE_MESSAGES = Object.freeze({
    cloudflare: "Cloudflare is asking for human verification in the source browser. Complete the check there, then start capture again.",
    x_human_verification: "X is asking for access verification in the source browser. Complete the check there, then start capture again.",
  });
  const X_CLOUDFLARE_CHALLENGE_SELECTORS = Object.freeze([
    "#challenge-running",
    "#challenge-stage",
    "#challenge-form",
    ".cf-browser-verification",
    "[data-cf-challenge]",
    'iframe[src*="challenges.cloudflare.com"]',
  ]);
  const X_PLATFORM_CHALLENGE_SELECTORS = Object.freeze([
    'iframe[src*="captcha"]',
    'iframe[src*="arkoselabs"]',
  ]);
  const X_POST_TEXT_SELECTORS = Object.freeze([
    'article[data-testid="tweet"]',
    '[data-testid="tweetText"]',
    '[data-testid="quoteTweet"]',
  ]);

  function detectXAccessChallenge(document = globalThis.document, location = globalThis.location) {
    if (String(location?.hostname ?? "").toLowerCase() !== "x.com" || !document?.body) return null;
    if (X_CLOUDFLARE_CHALLENGE_SELECTORS.some((selector) => {
      try { return Boolean(document.querySelector?.(selector)); } catch { return false; }
    })) return xAccessChallenge("cloudflare");
    if (X_PLATFORM_CHALLENGE_SELECTORS.some((selector) => {
      try { return Boolean(document.querySelector?.(selector)); } catch { return false; }
    })) return xAccessChallenge("x_human_verification");

    const pageText = pageTextOutsideXPosts(document.body).replace(/[‘’]/g, "'").toLowerCase();
    if (pageText.includes("performing security verification") && pageText.includes("verify you are human")) {
      return xAccessChallenge("cloudflare");
    }
    if (pageText.includes("let's confirm you are a human") &&
        pageText.includes("open the x app on your phone to continue")) {
      return xAccessChallenge("x_human_verification");
    }
    return null;
  }

  function xAccessChallenge(category) {
    return Object.freeze({
      code: "challenge_required",
      category,
      message: X_ACCESS_CHALLENGE_MESSAGES[category],
    });
  }

  function pageTextOutsideXPosts(root) {
    const text = [];
    let length = 0;
    const maxCharacters = 96_000;
    const visit = (node) => {
      if (!node || length >= maxCharacters) return;
      if (node.nodeType === 3) {
        const value = String(node.nodeValue ?? "");
        if (length + value.length > maxCharacters) {
          text.push(value.slice(0, maxCharacters - length));
          length = maxCharacters;
        } else {
          text.push(value);
          length += value.length;
        }
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
      if (node.nodeType === 1) {
        const tag = String(node.tagName ?? "").toLowerCase();
        if (["script", "style", "noscript", "template"].includes(tag) || node.hidden === true ||
            String(node.getAttribute?.("aria-hidden") ?? "").toLowerCase() === "true") return;
        try {
          if (X_POST_TEXT_SELECTORS.some((selector) => node.matches?.(selector))) return;
        } catch { /* A nonstandard DOM fixture may not support every selector. */ }
      }
      for (const child of Array.from(node.childNodes ?? [])) visit(child);
    };
    visit(root);
    return text.join(" ");
  }

  function canonicalizeXPermalink(value) {
    try {
      const raw = String(value ?? "");
      const authority = raw.match(/^https:\/\/([^/?#]+)/i)?.[1];
      if (!authority || authority.toLowerCase() !== "x.com") return null;
      const url = new URL(raw);
      if (url.protocol !== "https:" || url.hostname !== "x.com" ||
          url.username || url.password || url.port) return null;
      const match = url.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/.*)?$/);
      if (!match) return null;
      return `https://x.com/${match[1]}/status/${match[2]}`;
    } catch {
      return null;
    }
  }

  function xWrappedPostPermalink(root) {
    if (root?.tagName !== "ARTICLE") return null;
    const wrapper = root.parentElement;
    if (!wrapper?.matches?.('[role="link"][data-href]')) return null;
    return xExactStatusPermalink(wrapper.getAttribute("data-href"));
  }

  function xExactStatusPermalink(value) {
    if (typeof value !== "string") return null;
    if (!/^(?:https:\/\/x\.com)?\/[\w]{1,15}\/status\/\d+\/?(?:[?#].*)?$/i.test(value)) return null;
    return canonicalizeXPermalink(value.startsWith("/") ? `https://x.com${value}` : value);
  }

  const xHomeListRowSelector = 'main section[aria-labelledby] ul > li > div[role="link"]';

  function xHomeListPermalinks(root) {
    if (root?.tagName !== "DIV" || globalThis.location?.pathname !== "/home" ||
        !root.matches?.(xHomeListRowSelector) || root.parentElement?.parentElement?.closest?.('li, article, [role="link"]')) return [];
    const boundary = 'article, [role="link"], [data-testid="quoteTweet"], [data-testid="tweetText"], div[dir="auto"].whitespace-pre-wrap';
    const urls = new Set();
    for (const anchor of root.querySelectorAll('a[href*="/status/"]')) {
      if (anchor.closest(boundary) !== root) continue;
      const url = xExactStatusPermalink(anchor.href);
      if (url) urls.add(url);
    }
    return [...urls];
  }

  let rootReporter;
  function observedRoot(phase, outcome, element) {
    rootReporter ??= globalThis.AkuCaptureDecisionDiagnostics?.create("x_post_roots");
    rootReporter?.(phase, outcome);
    return element;
  }

  function xHomeListPostRoot(row, urls) {
    // A Home row can wrap its own article. Use that article as the post root
    // when the row's independent status link corroborates the wrapper identity.
    const articles = row.querySelectorAll(":scope > article");
    if (articles.length !== 1) return observedRoot("post_root", "row_article_count", row);
    if (urls.length !== 1) return observedRoot("post_root", "row_link_count", row);
    if (xWrappedPostPermalink(articles[0]) === urls[0]) return observedRoot("post_root", "matched_article", articles[0]);
    return observedRoot("post_root", "row_identity_mismatch", row);
  }

  function xQuotedPostRoot(container) {
    const explicit = container.querySelector('[data-testid="quoteTweet"]');
    if (explicit) return observedRoot("quote_root", "explicit_quote", explicit);
    const nestedPost = [...(container.querySelectorAll?.("article") ?? [])]
      .find((article) => xWrappedPostPermalink(article));
    if (nestedPost) return observedRoot("quote_root", "wrapped_article", nestedPost);
    if (container.tagName === 'DIV' && container.matches?.(xHomeListRowSelector)) {
      const nested = [...container.querySelectorAll('[role="link"]')].find(card =>
        card.querySelector('div[dir="auto"].whitespace-pre-wrap') && card.querySelector('a[href*="/status/"]'));
      if (nested) return observedRoot("quote_root", "home_card", nested);
    }
    const textRoots = [...container.querySelectorAll('[data-testid="tweetText"]')];
    for (const textRoot of textRoots) {
      const quoted = textRoot.closest?.('[role="link"]');
      if (quoted && quoted !== container && container.contains(quoted)) return observedRoot("quote_root", "text_link", quoted);
    }
    return observedRoot("quote_root", "none", null);
  }

  function xFirstOwnElement(container, selector, quote = xQuotedPostRoot(container)) {
    return [...container.querySelectorAll(selector)].find((element) => !quote?.contains?.(element));
  }

  function xDetailDatePermalink(root, isExcluded) {
    const parent = root.parentElement;
    const postBoundary = 'article, [data-testid="quoteTweet"], [role="link"]';
    if (root.tagName !== "ARTICLE" ||
        !parent?.matches?.('div[data-navigation-stop]:not([role="link"]):not([data-href])') ||
        parent.closest(postBoundary)) return null;
    const route = xExactStatusPermalink(typeof window === "undefined" ? null : window.location?.href);
    if (!route) return null;
    // The focused post exposes a text-only date link outside the authored body.
    // Route equality corroborates this link. The route alone cannot identify an article.
    const linkBoundary = postBoundary +
      ', [data-testid="tweetText"], [data-testid="twitterArticleReadView"], div[dir="auto"].whitespace-pre-wrap';
    for (const anchor of root.querySelectorAll('a[href*="/status/"]')) {
      if (isExcluded?.(anchor) || anchor.closest(linkBoundary) !== root ||
          anchor.childElementCount !== 0 || !anchor.textContent?.trim()) continue;
      if (xExactStatusPermalink(anchor.getAttribute("href")) === route) return route;
    }
    return null;
  }

  function xHomeHeaderPermalink(root, isExcluded) {
    if (globalThis.location?.pathname !== "/home" || root.tagName !== "ARTICLE" ||
        !root.closest?.("main") || root.parentElement?.closest?.('article, [data-testid="quoteTweet"]')) return null;
    const bodySelector = '[data-testid="tweetText"], [data-testid="twitterArticleReadView"], div[dir="auto"].whitespace-pre-wrap';
    const outsidePost = node => isExcluded?.(node) || node.closest("article") !== root ||
      node.closest(bodySelector) || node.closest('[data-testid="quoteTweet"]');
    const statusLinks = [];
    const urls = new Set();
    for (const node of root.querySelectorAll('a[href*="/status/"], [role="link"][data-href*="/status/"]')) {
      if (outsidePost(node)) continue;
      const url = xExactStatusPermalink(node.getAttribute("href") ?? node.getAttribute("data-href"));
      if (!url) continue;
      urls.add(url);
      if (urls.size > 1) return null;
      if (node.matches("a[href]")) statusLinks.push(node);
    }
    if (!statusLinks.length) return null;
    const [permalink] = urls;
    const handle = new URL(permalink).pathname.split("/")[1].toLowerCase();
    if (handle === "i") return null;
    const profile = "https://x.com/" + handle;
    for (const link of statusLinks) {
      for (let header = link.parentElement; header && header !== root; header = header.parentElement) {
        if (header.querySelector(bodySelector)) break;
        for (const anchor of header.querySelectorAll("a[href]")) {
          if (!outsidePost(anchor) && anchor.href.replace(/\/$/, "").toLowerCase() === profile &&
              anchor.innerText?.trim()) return permalink;
        }
      }
    }
    return null;
  }

  function xPostIdentityClaims(root, { owner = "primary", isExcluded, quoteContentRoot, allowQuoteAnchors = false } = {}) {
    const claims = new Map();
    // A citation inside authored quote text can point at a different post.
    const quoteBody = allowQuoteAnchors ? quoteContentRoot?.() : null;
    const excluded = node => isExcluded?.(node) || (allowQuoteAnchors &&
      (quoteBody?.contains(node) || node.closest?.('[data-testid="tweetText"], [data-testid="twitterArticleReadView"], div[dir="auto"].whitespace-pre-wrap')));
    const add = (value, provenance) => {
      const locator = canonicalizeXPermalink(value);
      const id = locator?.match(/\/status\/(\d+)$/)?.[1];
      if (!id || id.length > 32) return;
      claims.set(`${locator}:${provenance}`, { key: `x:status:${id}`, owner, provenance, locator });
    };
    add(xWrappedPostPermalink(root), "post-wrapper");
    for (const url of xHomeListPermalinks(root)) add(url, "home-list-anchor");
    for (const time of root.querySelectorAll("time")) {
      if (excluded(time)) continue;
      add(time.closest("a[href]")?.href, "time-anchor");
      if (claims.size > 8) break;
    }
    if (!claims.size && owner === "primary" && !allowQuoteAnchors) {
      add(xHomeHeaderPermalink(root, isExcluded), "home-header-anchor");
      add(xDetailDatePermalink(root, isExcluded), "detail-date-anchor");
    }
    if (allowQuoteAnchors && !claims.size) {
      for (const anchor of root.querySelectorAll('a[href*="/status/"]')) {
        if (excluded(anchor)) continue;
        add(xExactStatusPermalink(anchor.href), "quote-anchor");
        if (claims.size > 8) break;
      }
    }
    return [...claims.values()];
  }

  function mergeXReplyDirectContext(post, incomingRelations) {
    const incoming = (Array.isArray(incomingRelations) ? incomingRelations : [])
      .filter(relation => relation?.kind === 'replies_to');
    if (!incoming.length || post?.presentation?.directContextStatus === 'ambiguous') return post;
    const ownerId = xReplyOwnerId(post);
    if (!ownerId) return post;
    const directContext = Array.isArray(post.directContext) ? post.directContext : [];
    const existing = directContext.filter(relation => relation?.kind === 'replies_to');
    const retained = directContext.filter(relation => relation?.kind !== 'replies_to');
    if (incoming.length !== 1) {
      const validIncomingIds = incoming.map(relation => exactReplyIdentity(relation, ownerId)).filter(Boolean);
      const existingId = existing.length === 1 ? exactReplyIdentity(existing[0], ownerId) : null;
      const hasMalformed = validIncomingIds.length < incoming.length;
      if (existingId && (!validIncomingIds.length
          || (hasMalformed && validIncomingIds.length === 1 && validIncomingIds[0] === existingId))) return post;
      return markReplyContextAmbiguous(post, retained);
    }
    const incomingId = exactReplyIdentity(incoming[0], ownerId);
    if (!incomingId) {
      const existingId = existing.length === 1 ? exactReplyIdentity(existing[0], ownerId) : null;
      return existingId ? post : markReplyContextAmbiguous(post, retained);
    }
    if (conflictingReplyParentPermalink(post, incomingId)) return markReplyContextAmbiguous(post, retained);
    if (existing.length > 1) return markReplyContextAmbiguous(post, retained);
    if (existing.length === 1) {
      const existingId = exactReplyIdentity(existing[0], ownerId);
      if (existingId === incomingId) return withResolvedReplySemantics(post, incoming[0]);
      if (!existingId && isUnresolvedDomReply(existing[0])) {
        const relation = {...incoming[0],
          ...(typeof existing[0].observedText === 'string' && existing[0].observedText.length <= 500
            ? {observedText: existing[0].observedText} : {}),
        };
        return withResolvedReplySemantics({...post, directContext: [...retained, relation]}, relation);
      }
      if (existingId) return markReplyContextAmbiguous(post, retained);
      return withResolvedReplySemantics({...post, directContext: [...retained, incoming[0]]}, incoming[0]);
    }
    if (directContext.length >= 8) return post;
    return withResolvedReplySemantics({...post, directContext: [...directContext, incoming[0]]}, incoming[0]);
  }

  function markXReplyContextAmbiguous(post) {
    const directContext = Array.isArray(post?.directContext) ? post.directContext : [];
    return markReplyContextAmbiguous(post, directContext.filter(relation => relation?.kind !== 'replies_to'));
  }

  // X embeds detail responses as JSON strings in the hydration stream.
  // Read only the focal result and top-level thread entries, never a quoted tweet.
  function xDetailReplyTarget(doc, targetId) {
    if (typeof targetId !== 'string' || !/^\d{5,30}$/.test(targetId)) return null;
    const parents = new Set();
    function consider(result) {
      const tweet = result?.__typename === 'TweetWithVisibilityResults' ? result.tweet : result;
      if (tweet?.__typename !== 'Tweet' || tweet.rest_id !== targetId) return;
      const parent = tweet.reply_to_results?.rest_id;
      if (typeof parent === 'string' && /^\d{5,30}$/.test(parent) && parent !== targetId) parents.add(parent);
    }
    const scripts = doc?.scripts;
    let remaining = 2 * 1024 * 1024;
    for (let i = 0; i < Math.min(scripts?.length ?? 0, 160); i++) {
      const script = scripts[i];
      if (script.src) continue;
      const source = script.textContent ?? '';
      if (!(source.startsWith('(self.$R=self.$R||{})["tsr"]') || source.startsWith('($R=>$R['))) continue;
      remaining -= source.length;
      if (remaining < 0) return null;
      if (!source.includes(targetId) || !source.includes('reply_to_results')) continue;
      // Consume entire string tokens so text inside one cannot masquerade as a value field.
      for (const match of source.matchAll(/([,{]\s*value\s*:\s*)?"(?:[^"\\]|\\.)*"/g)) {
        if (!match[1]) continue;
        let data;
        try {
          const value = JSON.parse(match[0].slice(match[1].length));
          if (!value.startsWith('{')) continue;
          data = JSON.parse(value)?.data;
        } catch { continue; }
        consider(data?.tweet_result_by_rest_id?.result);
        const instructions = data?.threaded_conversation_with_injections_v2?.instructions;
        if (!Array.isArray(instructions)) continue;
        for (const instruction of instructions) {
          if (!Array.isArray(instruction?.entries)) continue;
          for (const entry of instruction.entries) consider(entry?.content?.content?.tweet_results?.result);
        }
      }
    }
    if (parents.size === 0) return null;
    return parents.size === 1 ? { parentId: [...parents][0] } : { ambiguous: true };
  }

  function mergeXResponseReply(post, replyToId) {
    const ownerId = xReplyOwnerId(post);
    if (!ownerId || typeof replyToId !== 'string' || !/^\d{5,30}$/.test(replyToId) || replyToId === ownerId) return post;
    const relation = {kind: 'replies_to', provenance: 'observed_response', capturedAt: new Date().toISOString(),
      target: {kind: 'post', id: replyToId, permalink: 'https://x.com/i/status/' + replyToId,
        text: '', author: '', availability: 'reference_only'}};
    return mergeXReplyDirectContext(post, [relation]);
  }

  function markReplyContextAmbiguous(post, retained) {
    const clearReplyParent = post?.relationshipType === 'reply' && !isQuotePost(post);
    return {...post, directContext: retained,
      presentation: {...(post.presentation && typeof post.presentation === 'object' ? post.presentation : {}),
        directContextStatus: 'ambiguous'},
      ...(clearReplyParent ? {parentPermalink: ''} : {})};
  }

  function withResolvedReplySemantics(post, relation) {
    if (isQuotePost(post) || (post.relationshipType === 'reply' && post.parentPermalink === relation.target.permalink)) return post;
    return {...post, relationshipType: 'reply', parentPermalink: relation.target.permalink};
  }

  function isQuotePost(post) {
    return post?.relationshipType === 'quote' || post?.quotedPostObserved === true
      || Boolean(post?.quotedPost) || (Array.isArray(post?.directContext)
        && post.directContext.some(relation => relation?.kind === 'quotes'));
  }

  function xReplyPermalinkId(value) {
    if (typeof value !== 'string' || value.length > 4096) return null;
    const canonical = canonicalizeXPermalink(value.trim());
    return canonical?.match(/\/status\/(\d{5,30})$/)?.[1] ?? null;
  }

  function xReplyOwnerId(post) {
    const nativeId = post?.platformId ?? post?.id;
    if (typeof nativeId !== 'string') return null;
    const id = /^(?:x:status:)?(\d{5,30})$/.exec(nativeId)?.[1];
    if (!id || id !== xReplyPermalinkId(post.permalink)) return null;
    const primary = post.presentation?.primaryIdentity;
    if (primary && (primary.status !== 'identified' || xReplyPermalinkId(primary.permalink) !== id)) return null;
    if (post.platformId != null && post.id != null && post.id !== id && post.id !== 'x:status:' + id) return null;
    return id;
  }

  // Duplicate owners within a viewport are ambiguous. A later viewport may
  // independently contain the same post, so each snapshot has its own index.
  function xReplySnapshotOwners(posts) {
    const indices = new Map();
    for (const [index, post] of posts.entries()) {
      const id = xReplyOwnerId(post);
      if (id) indices.set(id, indices.has(id) ? null : index);
    }
    for (const [id, index] of indices) if (index === null) indices.delete(id);
    return indices;
  }

  function conflictingReplyParentPermalink(post, replyToId) {
    if (post?.relationshipType !== 'reply' || !post.parentPermalink) return false;
    return xReplyPermalinkId(post.parentPermalink) !== replyToId;
  }

  function exactReplyIdentity(relation, ownerId) {
    if (!relation || relation.kind !== 'replies_to'
        || !['observed_dom', 'observed_response'].includes(relation.provenance)
        || !isCanonicalCaptureTime(relation.capturedAt)) return null;
    const target = relation.target;
    if (!target || target.kind !== 'post' || typeof target.id !== 'string'
        || !/^\d{5,30}$/.test(target.id) || target.id === ownerId
        || typeof target.permalink !== 'string') return null;
    const permalinkId = xReplyPermalinkId(target.permalink);
    if (!permalinkId || permalinkId !== target.id) return null;
    if (!['captured', 'reference_only'].includes(target.availability)
        || typeof target.text !== 'string' || target.text.length > 4000
        || typeof target.author !== 'string' || target.author.length > 300) return null;
    const hasMedia = target.hasMedia === true;
    if (target.availability === 'reference_only' && (target.text || hasMedia)) return null;
    // The adapter can know the exact reply edge from a response while getting the
    // bounded parent body from the one matching DOM article. Response-created
    // relations themselves stay reference-only with an empty body.
    if (target.availability === 'captured' && (!target.text && !hasMedia)) return null;
    if (typeof relation.observedText === 'string' && relation.observedText.length > 500) return null;
    return target.id;
  }

  function isUnresolvedDomReply(relation) {
    const target = relation?.target;
    return relation?.kind === 'replies_to' && relation.provenance === 'observed_dom'
      && isCanonicalCaptureTime(relation.capturedAt) && target?.kind === 'post'
      && target.id === '' && target.permalink === '' && target.availability === 'reference_only'
      && typeof target.text === 'string' && !target.text && typeof target.author === 'string' && !target.author
      && (!relation.observedText || typeof relation.observedText === 'string' && relation.observedText.length <= 500);
  }

  function isCanonicalCaptureTime(value) {
    if (typeof value !== 'string') return false;
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
  }

  function expansionLabel(value, direction) {
    const text = String(value ?? "")
      .replace(/^(?:(?:…|\.{3})\s*)+/, "")
      .replace(/[\t\f\v\u00a0 ]+/g, " ")
      .trim()
      .toLowerCase();
    const choices = direction === "less"
      ? ["less", "show less", "see less"]
      : direction === "more"
        ? ["more", "show more", "see more"]
        : [];
    return choices.includes(text);
  }

  // A dedicated text box can contain the full post even while CSS clips it.
  // Never use the height of the entire card (media and comments can resize it).
  function textBox(root, container) {
    if (!root || root === container || !root.isConnected || !container.contains?.(root)) return null;
    const { clientWidth: width, clientHeight: height, scrollHeight } = root;
    if (![width, height, scrollHeight].every(value => Number.isFinite(value) && value > 0)) return null;
    return { width, height, clipped: scrollHeight > height + 1 };
  }

  function textWithoutControl(root, control) {
    return structuredText(root, control).replace(/(?:…|\.{3})$/u, "").trimEnd();
  }

  function overflowCleared(previous, root, container, body) {
    const current = textBox(root, container);
    return current && !current.clipped && current.height > previous.height + 1 &&
      Math.abs(current.width - previous.width) <= 1 && textWithoutControl(root) === body;
  }

  async function expandContent({
    container,
    adapter,
    readText = structuredText,
    route = defaultRoute,
    canExpand = () => true,
    onControlClick,
    expectedPermalink = null,
    requireExactXPermalink = false,
    deadlineAt = Infinity,
    wait = defaultWait,
  } = {}) {
    const policy = adapter?.contentExpansion;
    if (!policy || !container) return { state: "not_applicable", expanded: false, button: null, contentRoot: null, before: "" };
    const getContainer = () => adapter.resolveContainer?.(container) ?? container;
    const startRoute = readRoute(route);
    const attempts = clampInteger(policy.attempts, 10, 0, 50);
    const intervalMs = clampInteger(policy.intervalMs, 40, 0, 1_000);
    const state = (name, details = {}) => ({
      state: name,
      expanded: false,
      button: details.button ?? null,
      contentRoot: details.contentRoot ?? null,
      before: details.before ?? "",
      capturedRoute: startRoute,
    });
    if (routeChanged(route, startRoute)) return state("route_changed");
    if (Date.now() >= deadlineAt) return state("deadline_expired");

    const initialContainer = getContainer();
    const hasSourceOwner = typeof policy.ownerIdentity === "function";
    const sourceOwner = hasSourceOwner ? policy.ownerIdentity(initialContainer) : null;
    const pinXOwner = adapter.source === "x" || requireExactXPermalink;
    const hasIdentity = pinXOwner && typeof adapter.resolveIdentity === "function";
    const initialIdentity = hasIdentity ? adapter.resolveIdentity(initialContainer) : null;
    const pinnedPermalink = pinXOwner ? canonicalizeXPermalink(initialIdentity?.permalink ?? expectedPermalink) : null;
    const preservesOwner = (currentContainer) => {
      if (hasSourceOwner && (!sourceOwner || policy.ownerIdentity(currentContainer) !== sourceOwner)) return false;
      if (!pinXOwner) return true;
      if (hasIdentity) {
        const currentIdentity = adapter.resolveIdentity(currentContainer);
        if (initialIdentity?.status !== "identified" || currentIdentity?.status !== "identified" ||
            !pinnedPermalink || canonicalizeXPermalink(currentIdentity.permalink) !== pinnedPermalink) return false;
      }
      const currentPermalink = canonicalizeXPermalink(readRoute(route));
      // Feed expansion is allowed for Windowed capture. On a detail route,
      // both callers must keep the exact owner; a worker requires that route.
      return (!requireExactXPermalink || Boolean(pinnedPermalink && currentPermalink)) &&
        (!currentPermalink || !pinnedPermalink || currentPermalink === pinnedPermalink);
    };
    const initialRoot = findContentRoot(initialContainer, adapter);
    let before = readText(initialRoot) || "";
    let button = findExpansionButton(initialContainer, adapter, "more");
    let box = policy.verifyTextOverflow === true ? textBox(initialRoot, initialContainer) : null;
    if (!button && box?.clipped) {
      // The control can hydrate after the text. Wait only for a clipped root,
      // within the adapter's polling budget and the caller's deadline.
      const body = textWithoutControl(initialRoot);
      for (let attempt = 0; !button && attempt < attempts; attempt++) {
        await waitWithinDeadline(wait, intervalMs, deadlineAt);
        if (routeChanged(route, startRoute)) return state("route_changed");
        if (Date.now() >= deadlineAt) return state("deadline_expired");
        if (getContainer() !== initialContainer || !preservesOwner(initialContainer) ||
            findContentRoot(initialContainer, adapter) !== initialRoot) return state("not_allowed");
        button = findExpansionButton(initialContainer, adapter, "more");
        box = textBox(initialRoot, initialContainer);
        if (!box?.clipped || !body || (button && !initialRoot.contains?.(button)) ||
            textWithoutControl(initialRoot, button) !== body) return state("not_allowed");
      }
      if (!button) return state("not_allowed", { contentRoot: initialRoot, before });
      before = readText(initialRoot) || "";
    }
    if (!button) return state(policy.isCollapsed?.(initialContainer) === true ? "not_allowed" : "no_collapse_observed", { contentRoot: initialRoot, before });
    if (!preservesOwner(initialContainer) || !canExpandSafely(canExpand, button, { container: initialContainer, contentRoot: initialRoot, route: startRoute })) {
      return state("not_allowed", { button, contentRoot: initialRoot, before });
    }

    const clippedBody = box?.clipped && initialRoot.contains?.(button)
      ? textWithoutControl(initialRoot, button) : null;
    const canRestore = policy.createRestoreGuard?.(initialContainer);
    try {
      onControlClick?.("expand");
      button.click();
    } catch {
      return state("expand_failed", { button, contentRoot: initialRoot, before });
    }

    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      if (routeChanged(route, startRoute)) return state("route_changed", { button, contentRoot: findContentRoot(getContainer(), adapter), before });
      if (Date.now() >= deadlineAt) return state("deadline_expired", { button, contentRoot: findContentRoot(getContainer(), adapter), before });
      const currentContainer = getContainer();
      const contentRoot = findContentRoot(currentContainer, adapter);
      const currentText = readText(contentRoot) || "";
      const less = findExpansionButton(currentContainer, adapter, "less");
      const more = less ? null : findExpansionButton(currentContainer, adapter, "more");
      button = less ?? more ?? button;
      if (!preservesOwner(currentContainer) || !canExpandSafely(canExpand, button, { container: currentContainer, contentRoot, route: startRoute })) {
        return state("not_allowed", { button, contentRoot, before });
      }
      const verifiedByLayout = clippedBody && !less && !more && currentContainer === initialContainer &&
        contentRoot === initialRoot && policy.isCollapsed?.(currentContainer) !== true &&
        overflowCleared(box, contentRoot, currentContainer, clippedBody);
      if (codePointLength(currentText) > codePointLength(before) ||
          (policy.restorable === true && less) || verifiedByLayout) {
        const expansion = {
          state: policy.restorable === true && !verifiedByLayout ? "expanded" : "expanded_no_restore_control",
          expanded: true,
          button: policy.restorable === true ? less : null,
          contentRoot,
          before,
          capturedRoute: startRoute,
        };
        if (!verifiedByLayout) {
          expansionContexts.set(expansion, { container, adapter, readText, route, wait, intervalMs, attempts, canRestore, onControlClick });
        }
        return expansion;
      }
      if (attempt === attempts) break;
      await waitWithinDeadline(wait, intervalMs, deadlineAt);
    }
    return state("expand_failed", { button, contentRoot: findContentRoot(getContainer(), adapter), before });
  }

  async function restoreContent(expansion, {
    route = null,
    wait = null,
    deadlineAt = Infinity,
  } = {}) {
    const context = expansionContexts.get(expansion);
    if (!expansion?.expanded) return expansion?.state ?? "not_applicable";
    const selectedRoute = route ?? context?.route ?? defaultRoute;
    const selectedWait = wait ?? context?.wait ?? defaultWait;
    if (routeChanged(selectedRoute, expansion.capturedRoute)) {
      expansion.state = "expanded_route_changed";
      return expansion.state;
    }
    const adapter = context?.adapter;
    const policy = adapter?.contentExpansion;
    if (!context || policy?.restorable !== true) {
      expansion.state = "expanded_no_restore_control";
      return expansion.state;
    }
    const intervalMs = context.intervalMs ?? clampInteger(policy.intervalMs, 40, 0, 1_000);
    const attempts = Math.min(20, context.attempts ?? 8);
    const getContainer = () => adapter.resolveContainer?.(context.container) ?? context.container;
    if (Date.now() >= deadlineAt) {
      expansion.state = "expanded_restore_failed";
      return expansion.state;
    }
    let container = getContainer();
    if (context.canRestore && (!context.canRestore(container) || Date.now() >= deadlineAt)) {
      expansion.state = "expanded_restore_failed";
      return expansion.state;
    }
    let contentRoot = findContentRoot(container, adapter);
    let button = findExpansionButton(container, adapter, "less");
    if (!button) {
      expansion.state = "expanded_no_restore_control";
      expansion.contentRoot = contentRoot;
      expansion.button = null;
      return expansion.state;
    }
    try {
      context.onControlClick?.("collapse");
      button.click();
    } catch {
      expansion.state = "expanded_restore_failed";
      return expansion.state;
    }
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      if (routeChanged(selectedRoute, expansion.capturedRoute)) {
        expansion.state = "expanded_route_changed";
        return expansion.state;
      }
      container = getContainer();
      if (context.canRestore && (!context.canRestore(container) || Date.now() >= deadlineAt)) break;
      contentRoot = findContentRoot(container, adapter);
      const currentText = context.readText(contentRoot) || "";
      button = findExpansionButton(container, adapter, "more") ?? findExpansionButton(container, adapter, "less");
      if (codePointLength(currentText) <= codePointLength(expansion.before) ||
          button && expansionLabel(button.innerText || button.textContent, "more")) {
        expansion.state = "expanded_restored";
        expansion.contentRoot = contentRoot;
        expansion.button = button;
        return expansion.state;
      }
      if (attempt === attempts || Date.now() >= deadlineAt) break;
      await waitWithinDeadline(selectedWait, intervalMs, deadlineAt);
    }
    expansion.state = "expanded_restore_failed";
    expansion.contentRoot = findContentRoot(getContainer(), adapter);
    expansion.button = findExpansionButton(getContainer(), adapter, "less");
    return expansion.state;
  }

  function textCompleteness({
    textStatus = "unknown",
    expansionState = "unknown",
    collapsed = false,
    truncated = false,
    recoveryVerified = false,
  } = {}) {
    if (truncated === true || textStatus === "truncated") return "truncated";
    if (recoveryVerified === true || textStatus === "recovery_verified" || textStatus === "permalink_text_verified") {
      return "recovery_verified";
    }
    if (collapsed === true || [
      "partial",
      "requires_permalink_capture",
      "visible_text_may_be_collapsed",
      "expand_failed",
      "route_changed",
      "not_allowed",
      "deadline_expired",
      "navigation_changed",
    ].includes(textStatus) || ["expand_failed", "route_changed", "not_allowed", "deadline_expired"].includes(expansionState)) {
      return "partial";
    }
    if (expansionState === "expanded" || textStatus === "expanded" ||
        typeof expansionState === "string" && expansionState.startsWith("expanded")) return "expanded";
    if (expansionState === "no_collapse_observed" || textStatus === "visible_text_no_collapse_control") {
      return "no_collapse_observed";
    }
    return "unknown";
  }

  function evaluateTextReplacement({ originalText = "", recoveredText = "", identityMatches = false, resolved = false } = {}) {
    return identityMatches === true && resolved === true &&
      codePointLength(recoveredText) > codePointLength(originalText);
  }

  function resolvePrimaryIdentity({ permalinks = [], expectedPermalink = null } = {}) {
    const observed = [...new Set((Array.isArray(permalinks) ? permalinks : [])
      .map(canonicalizeXPermalink).filter(Boolean))];
    const expectedProvided = expectedPermalink !== null && expectedPermalink !== undefined && expectedPermalink !== "";
    const expected = expectedProvided ? canonicalizeXPermalink(expectedPermalink) : null;
    let status;
    let permalink = null;
    if (expectedProvided && !expected) status = "conflicting";
    else if (observed.length === 0) status = "missing";
    else if (observed.length > 1) status = expectedProvided ? "conflicting" : "ambiguous";
    else if (expectedProvided && observed[0] !== expected) status = "conflicting";
    else {
      status = "identified";
      permalink = observed[0];
    }
    return Object.freeze({ status, permalink, candidates: Object.freeze(observed), expectedPermalink: expected });
  }

  function resolveQuoteIdentity({
    primaryId = null,
    domPermalink = null,
    explicitQuoteIds = [],
    bounded = false,
  } = {}) {
    const primary = numericId(primaryId);
    const explicit = [...new Set((Array.isArray(explicitQuoteIds) ? explicitQuoteIds : [])
      .map(numericId).filter(Boolean))];
    const domCanonical = canonicalizeXPermalink(domPermalink);
    const dom = statusId(domCanonical);
    let conflictReason = null;
    if (explicit.length > 1) conflictReason = "multiple_explicit_ids";
    else if (dom && explicit.some((id) => id !== dom)) conflictReason = "dom_explicit_mismatch";
    else if (dom && primary && dom === primary) conflictReason = "primary_self_reference";
    else if (!dom && explicit.some((id) => primary && id === primary)) conflictReason = "primary_self_reference";
    if (conflictReason) {
      return Object.freeze({ status: "conflicting_identity", id: null, permalink: null, source: null, conflictReason });
    }
    if (dom) return Object.freeze({ status: "identified", id: dom, permalink: domCanonical, source: "dom_permalink", conflictReason: null });
    if (explicit.length === 1 && bounded !== true) {
      return Object.freeze({ status: "identified", id: explicit[0], permalink: `https://x.com/i/status/${explicit[0]}`, source: "main_structured_quote_relation", conflictReason: null });
    }
    return Object.freeze({ status: bounded === true ? "bounded_unresolved" : "unknown", id: null, permalink: null, source: null, conflictReason: null });
  }

  function findContentRoot(container, adapter) {
    if (typeof adapter.contentExpansion?.resolveRoot === "function") {
      return adapter.contentExpansion.resolveRoot(container, "more")
        ?? adapter.contentExpansion.resolveRoot(container, "less") ?? container;
    }
    const quotedRoot = adapter.findQuotedRoot?.(container) ?? null;
    if (adapter.resolveContentRoot) {
      const resolved = adapter.resolveContentRoot(container);
      if (resolved && !quotedRoot?.contains?.(resolved)) return resolved;
    }
    if (adapter.contentRootSelector) {
      const roots = [...(container?.querySelectorAll?.(adapter.contentRootSelector) ?? [])];
      const selected = roots.find((root) => !quotedRoot?.contains?.(root) && adapter.ownsPostNode?.(container, root) !== false);
      if (selected) return selected;
    }
    return container;
  }

  function findExpansionButton(container, adapter, direction) {
    const policy = adapter.contentExpansion;
    if (!policy || !container) return null;
    if (typeof policy.resolveRoot === "function") {
      const root = policy.resolveRoot(container, direction);
      if (!root) return null;
      const matches = [...(root.querySelectorAll?.(policy.buttonSelector) ?? [])]
        .filter(candidate => expansionLabel(candidate.innerText || candidate.textContent, direction));
      return matches.length === 1 ? matches[0] : null;
    }
    const quotedRoot = adapter.findQuotedRoot?.(container) ?? null;
    const legacyButton = policy.buttonSelector && [...(container.querySelectorAll?.(policy.buttonSelector) ?? [])]
      .find((candidate) => !quotedRoot?.contains?.(candidate) &&
        (!policy.ownsButton || policy.ownsButton(container, candidate)) &&
        expansionLabel(candidate?.innerText || candidate?.textContent, direction));
    if (legacyButton) return legacyButton;
    const button = policy.findInlineButton?.(container, direction, quotedRoot);
    return button && !quotedRoot?.contains?.(button) ? button : null;
  }

  function canExpandSafely(canExpand, button, context) {
    try { return canExpand(button, context) !== false; } catch { return false; }
  }

  async function waitWithinDeadline(wait, milliseconds, deadlineAt) {
    const remaining = Math.max(0, deadlineAt - Date.now());
    await wait(Math.max(0, Math.min(milliseconds, remaining)));
  }

  function routeChanged(route, expected) {
    return readRoute(route) !== expected;
  }

  function readRoute(route) {
    try { return String((typeof route === "function" ? route() : route) ?? ""); } catch { return ""; }
  }

  function defaultRoute() {
    return globalThis.location?.href ?? "";
  }

  function defaultWait(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  function clampInteger(value, fallback, minimum, maximum) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(minimum, Math.min(maximum, Math.trunc(number))) : fallback;
  }

  function codePointLength(value) {
    return Array.from(String(value ?? "")).length;
  }

  function numericId(value) {
    if (typeof value === "number") {
      return Number.isSafeInteger(value) && value >= 0 ? String(value) : "";
    }
    if (typeof value !== "string") return "";
    const text = value.trim();
    return text.length <= 39 && /^(?:x:status:)?\d+$/.test(text)
      ? text.replace(/^x:status:/, "")
      : "";
  }

  function statusId(value) {
    return String(value ?? "").match(/\/status\/(\d+)/)?.[1] ?? "";
  }

  globalThis.AkuCapturePrimitives = Object.freeze({
    sourceReadinessState,
    structuredText,
    detectXAccessChallenge,
    canonicalizeXPermalink,
    xExactStatusPermalink,
    xWrappedPostPermalink,
    xHomeListRowSelector,
    xHomeListPermalinks,
    xHomeListPostRoot,
    xQuotedPostRoot,
    xFirstOwnElement,
    xPostIdentityClaims,
    xReplyOwnerId,
    xReplySnapshotOwners,
    xDetailReplyTarget,
    mergeXReplyDirectContext,
    markXReplyContextAmbiguous,
    mergeXResponseReply,
    expansionLabel,
    findContentRoot,
    findExpansionButton,
    expandContent,
    restoreContent,
    textCompleteness,
    evaluateTextReplacement,
    resolvePrimaryIdentity,
    resolveQuoteIdentity,
  });
})();
