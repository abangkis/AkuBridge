(() => {
  const registry = globalThis.AkuSourceAdapters;
  if (!registry) throw new Error("AkuBridge source-adapter runtime was not loaded.");

  const nativePostPattern = /^\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)\/?$/;
  const reservedProfilePaths = new Set([
    "accounts",
    "direct",
    "explore",
    "reels",
    "stories",
    "legal",
    "about",
  ]);
  const mediaHosts = Object.freeze(["fbcdn.net", "cdninstagram.com"]);
  const mediaEvidenceRuntime = globalThis.AkuMediaPostProcessor?.createEvidenceRuntime?.({
    source: "instagram",
    candidateIdFromContainer: instagramCandidateIdFromContainer,
    normalizeCandidateId: normalizeInstagramMediaCandidateId,
    normalizeMedia: normalizeInstagramStructuredMedia,
    refreshSubset: refreshInstagramSubset,
    ttlMs: 15 * 60 * 1_000,
  }) ?? null;

  registry.register({
    source: "instagram",
    version: "instagram-dom-v9",
    mediaHosts,
    structuredMediaEvidence: Object.freeze({
      payloadField: "instagramStructuredMediaEvidence",
      runtime: () => mediaEvidenceRuntime,
      coverageKey: "instagramStructuredMediaEvidence",
      label: "Instagram media evidence",
    }),
    platformIdFromCandidates: instagramPlatformIdFromCandidates,
    resolvePostIdentity: instagramPostIdentity,
    scrollEligibility({ targeted, continuing, seq, feedMutation, windowRoot, restore }) {
      if (targeted) return "targeted";
      if (continuing || seq !== 1) return "continuation";
      if (feedMutation) return "feed_mutation";
      return windowRoot && restore ? "eligible" : "ineligible_capture";
    },
    async inspectFrontier({ advanced, allowWait, root, discover, seen, ...timing }) {
      if (!advanced) return false;
      const inspect = () => this.hasUnseenNextCandidate({ root, candidates: discover(), seen });
      if (inspect()) return true;
      if (!allowWait || window.location.pathname !== "/") return false;
      return this.waitForNextCandidate({ ...timing, inspect,
        loading: () => Boolean(document.querySelector('main [aria-busy="true"], main [role="progressbar"]')),
      });
    },
    beginScrollCheck,
    internalFeedScroll,
    deferNotificationPrompt,
    observeNotification(cursor) { notificationSampler?.observe(cursor); },
    notificationTiming(attempt) {
      return globalThis.AkuInstagramNotificationStart?.take(attempt, () => identifyNotification(false));
    },
    finishNotificationObservation(start, probes, notification, pilot) {
      return notificationSampler?.finish(start, probes, notification, pilot && {
        ...pilot, verify: notificationDeferralButton, pair: inspectNotificationPair,
      });
    },
    blocksFeedScroll,
    restoreAfterScrollRetry(position) {
      window.scrollTo({ left: position.x, top: position.y, behavior: "instant" });
    },
    // Inspect the mounted feed before scroll restoration. Never click or
    // hydrate another post merely to decide whether to request more time.
    async waitForNextCandidate({ now, sleep, deadline, valid, inspect, loading }) {
      // A late mount is useful only when it yields an identified unseen card.
      // No scrolling, clicking or forcing hydration during this check.
      if (!valid() || !Number.isFinite(deadline)) return false;
      const delay = loading() ? 350 : 120;
      if (now() + delay >= deadline) return false;
      await sleep(delay);
      return now() < deadline && valid() && inspect();
    },
    hasUnseenNextCandidate({ root, candidates, seen }) {
      const bottom = root === window ? window.innerHeight : root.getBoundingClientRect().bottom;
      return candidates.some(candidate => {
        const rect = candidate.getBoundingClientRect();
        if (rect.top < bottom - 2 || rect.width <= 0 || rect.height <= 0) return false;
        const post = instagramPostIdentity(candidate);
        return post.status === "identified" && !seen(post.id);
      });
    },
    ownership: {
      roles: ["primary","asset","slide"],
      capture: "pin",
    },
    qualityProfile: "social-post-v2",
    evidenceProfile: Object.freeze({
      contentFamily: "feed_post",
      modalities: Object.freeze(["text", "image", "video", "attachment", "quoted_post"]),
    }),
    qualitySelectors: Object.freeze({
      author: 'a[href^="/"] img[alt*="profile picture" i], a[href^="/"]',
      avatar: 'a[href^="/"] img[alt*="profile picture" i]',
      content: 'span[dir="auto"]',
      media: 'video, img:not([alt*="profile picture" i])',
      timestamp: "time",
    }),
    feedIdentity: Object.freeze({
      matchesFeedURL: instagramFreshnessFeedURL,
      primaryIdentity: instagramFreshnessPrimaryIdentity,
    }),
    freshness: Object.freeze({
      version: "instagram-freshness-v2",
      verification: Object.freeze({
        enabled: true,
        mode: "settled_current",
        version: "instagram-worker-current-v1",
      }),
      wakeWhenBackground: true,
      settledWakeIsCurrent: true,
      wakeObservationMs: 3_500,
      stableNewFeedMs: 1_250,
      probeIntervalMs: 250,
      revealSupported: false,
      pendingContentPattern: /^(?:new posts?|see new posts?)$/i,
    }),
    mediaAcquisition: Object.freeze({
      version: "instagram-media-acquisition-v2",
      selectDOMPlayback: instagramDOMPlayback,
      isComplete(media, { expectedKinds = [], contentKind } = {}) {
        const videos = (media ?? []).filter(item => item.kind === "video");
        if (!videos.length) return contentKind !== "video" && !expectedKinds.includes("video");
        return videos.every(item => item.playbackMode === "inline" && safeInstagramMediaUrl(item.playbackUrl, "video"));
      },
      createOwnerGuard: (container, id) => () => Boolean(id) && instagramCandidateIdFromContainer(container) === id,
      maxAttempts: 1,
      settleMs: 800,
      quietRecovery: "bounded_dom",
      detectExpectedKinds: (container, helpers) => instagramMediaRoots(container, helpers)
        .map(({ kind }) => kind),
      extractStructuredCandidates: (container) => (
        mediaEvidenceRuntime?.lookupContainer?.(container) ?? []
      ).map((entry) => ({
        ...entry,
        trustedMediaRoot: true,
        urlSource: entry.provenance ?? "instagram_structured_json",
      })),
      extractCandidates: (container, helpers) => instagramMediaRoots(container, helpers)
        .flatMap(({ root, kind }) => helpers.collectRootCandidates(root, {
          kind,
          alt: root.getAttribute?.("aria-label") || root.getAttribute?.("alt") || "",
        })),
    }),
    captureTuning: Object.freeze({
      scrollStepMultiplier: 1,
      scrollStrategy: "next_candidate",
    }),
    matchesPage: () => ["instagram.com", "www.instagram.com"].includes(window.location.hostname),
    loginRequired: () => /\/accounts\/login/i.test(window.location.pathname) || Boolean(
      document.querySelector('input[name="username"], input[name="password"]'),
    ),
    feedRootPresent: () => Boolean(document.querySelector("main")),
    assessReadiness: assessInstagramReadiness,
    recoverReadiness: recoverInstagramReadiness,
    matchUnlinkedArticles,
    discoverCandidates: ({ uniqueElements }) => {
      const structural = uniqueElements([...document.querySelectorAll("main article")]);
      const { containers, linkCount } = instagramPermalinkAnchoredCandidates();
      const permalinkAnchored = uniqueElements(containers)
        .filter((candidate) => !structural.includes(candidate));
      const readinessCandidates = uniqueElements([...structural, ...permalinkAnchored]);
      const rejectedReasons = {};
      const candidates = readinessCandidates.filter((candidate) => {
        const { status } = instagramPostIdentity(candidate);
        if (status === "identified") return true;
        const reason = status === "conflicting" ? "ambiguous_identity" :
          status === "missing" ? "missing_identity" : "identity_unverified";
        rejectedReasons[reason] = (rejectedReasons[reason] ?? 0) + 1;
        return false;
      });
      return {
        candidates,
        readinessCandidates,
        candidateDiagnostics: { rejectedReasons },
        semanticCandidateCount: candidates.length,
        actionAnchoredCandidateCount: 0,
        strategy: candidates.length > 0 && structural.some((candidate) => candidates.includes(candidate))
          ? "main_article_native_permalink"
          : candidates.length > 0
            ? "native_permalink_ancestor"
            : structural.length > 0
          ? "main_article_unresolved"
          : "none",
        selectorCounts: {
          main_article: structural.length,
          native_permalink_links: linkCount,
          native_permalink_ancestor: permalinkAnchored.length,
          native_permalink: candidates.length,
        },
      };
    },
    findAuthor: instagramAuthor,
    findAvatar: (container, { normalizeHttpUrl }) => {
      for (const anchor of instagramProfileAnchors(container)) {
        const image = anchor.querySelector?.('img[alt*="profile picture" i]');
        const url = normalizeHttpUrl(image?.currentSrc || image?.src || image?.getAttribute?.("src"));
        if (url) return url;
      }
      return null;
    },
    contentExpansion: Object.freeze({
      buttonSelector: '[role="button"], button',
      resolveRoot: instagramExpansionRoot,
      ownerIdentity: instagramExpansionOwner,
      isCollapsed: instagramCollapseDetected,
      restorable: false,
      attempts: 12,
      intervalMs: 40,
    }),
    avatarFallbackSelectors: Object.freeze([
      'a[href^="/"] img[alt*="profile picture" i]',
    ]),
    mediaRendering: Object.freeze({
      trustedRootSelector: 'video, img:not([alt*="profile picture" i])',
      videoRootSelector: "video",
      trustedVideo: true,
    }),
    permalinkPatterns: Object.freeze([
      /^\/(?:p|reel|tv)\/[A-Za-z0-9_-]+\/?$/,
    ]),
    findPermalinkDetails: (container, { normalizeHttpUrl }) => {
      const url = normalizeHttpUrl(instagramPermalink(container));
      return url ? { url, source: "native_post_anchor" } : null;
    },
    extractText: (container, { compactText }) => instagramCaption(container, compactText),
    extractSemantics: (container, { compactText }) => ({
      contentKind: container.querySelector("video") ? "video" : "post",
      relationshipType: "original",
      parentPermalink: null,
      engagement: instagramEngagement(container, compactText),
    }),
    extractPresentation: (container, { compactText }) => ({
      promoted: /(?:^|\n)Sponsored(?:\n|$)/i.test(String(container.innerText ?? "")),
      timestampText: compactText(container.querySelector("time")?.textContent),
      timestampAvailability: container.querySelector("time") ? "native_datetime" : "unavailable",
      originSignals: registry.extractOriginSignals(container, {
        source: "instagram",
        definitions: [{
          kind: "platform_ai_label",
          scope: "attached_media",
          labels: ["AI info", "Made with AI"],
        }],
      }),
    }),
    imageSelector: 'img:not([alt*="profile picture" i])',
    shouldSkipImage: (image) => {
      if (/profile picture/i.test(image.getAttribute?.("alt") || "")) return true;
      const rect = image.getBoundingClientRect?.() ?? {};
      const width = rect.width || image.naturalWidth || 0;
      const height = rect.height || image.naturalHeight || 0;
      return width > 0 && height > 0 && (width < 180 || height < 90);
    },
  });

  // This allowlist is diagnostic only. A generic dismiss button, a caption or
  // an arbitrary occurrence of "notifications" does not identify a prompt.
  function instagramDialogCategory(value, isDialogLabel = false) {
    if (typeof value !== "string" || value.length > 128) return null;
    const label = value.replace(/[\u200b-\u200f\ufeff]/gu, "").trim().replace(/\s+/gu, " ").replace(/[?!.]+$/, "").toLowerCase();
    if (/^(?:turn on (?:push )?notifications(?: for instagram)?|get notifications from instagram|(?:aktifkan|nyalakan) (?:notifikasi|pemberitahuan)(?: push)?(?: instagram)?)$/.test(label)) return "notifications";
    if (/^(?:save (?:your )?login (?:info|information)(?: on this (?:browser|device))?|simpan (?:info|informasi) login(?: anda)?(?: di (?:browser|perangkat) ini)?)$/.test(label)) return "save_login";
    if (/^(?:allow the use of cookies from instagram(?: on this browser)?|allow all cookies|izinkan (?:penggunaan cookie dari instagram|semua cookie))$/.test(label)) return "cookies";
    if (/^(?:open in (?:the )?instagram app|use the instagram app|switch to the app|buka di aplikasi instagram|gunakan aplikasi instagram)$/.test(label)) return "open_app";
    if (/^(?:confirm your identity|enter security code|verify it's you|konfirmasi identitas anda|masukkan kode keamanan)$/.test(label)) return "verification";
    if (/^(?:log in to instagram|sign up for instagram|masuk ke instagram|daftar instagram)$/.test(label)) return "login";
    if (/^(?:something went wrong|try again later|terjadi kesalahan|coba lagi nanti)$/.test(label)) return "error";
    // These short names are common controls inside unrelated dialogs.
    if (isDialogLabel) {
      if (/^(?:messages|direct messages|chats|pesan|obrolan)$/.test(label)) return "messages";
      if (/^(?:comments|komentar)$/.test(label)) return "comments";
      if (/^(?:share|share to|bagikan|bagikan ke)$/.test(label)) return "share";
      if (/^(?:create new post|buat postingan baru)$/.test(label)) return "create_post";
    }
    return null;
  }

  // Shared by blocker diagnostics and read-only freshness sampling. Do not
  // read input values or serialize DOM strings. This never authorizes action.
  function instagramDialogDiagnostic(dialog, containsMain, onNotificationText, onButton, measureBox = true) {
    const unknown = { version: 1, category: "unknown" };
    try {
      const role = dialog.getAttribute("role");
      const active = document.activeElement;
      const rect = measureBox ? dialog.getBoundingClientRect?.() : null;
      const info = {
        ...unknown,
        role: role === "dialog" || role === "alertdialog" ? role : dialog.localName === "dialog" ? "native" : "other",
        ariaModal: dialog.getAttribute("aria-modal") === "true",
        focus: active === dialog ? "self" : !active || !dialog.contains(active) ? "outside"
          : active.localName === "button" || active.getAttribute?.("role") === "button" ? "button"
          : active.localName === "input" || active.localName === "textarea" || active.isContentEditable ? "editable"
          : active.localName === "a" ? "link" : "other",
        box: !rect ? "unknown" : !rect.width || !rect.height ? "empty"
          : rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth
            ? "in_view" : "offscreen",
        buttons: 0, limited: false, basis: "none",
      };
      if (containsMain) return { ...info, basis: "encloses_feed" };

      // Inspect short standalone labels, never a subtree's combined text.
      // Walk at most 160 nodes even when a dialog contains an entire page.
      const label = instagramDialogCategory(dialog.getAttribute("aria-label"), true);
      const matches = new Set(label ? [label] : []);
      const pending = [dialog];
      for (let visited = 0; pending.length && visited < 160; visited++) {
        const node = pending.pop();
        if (node !== dialog && node.nextSibling) pending.push(node.nextSibling);
        if (node.nodeType === 3 && node.length <= 128) {
          const category = instagramDialogCategory(node.data);
          if (category) matches.add(category);
          if (category === "notifications") onNotificationText?.(node);
          continue;
        }
        if (node.nodeType !== 1) continue;
        const tag = node.localName;
        const nodeRole = node.getAttribute("role");
        if (node.getAttribute("contenteditable") != null || nodeRole === "textbox" || node.hidden || node.inert ||
            node.getAttribute("aria-hidden") === "true") continue;
        if (node !== dialog && (["article", "main", "dialog", "nav", "aside", "input", "textarea", "select",
          "style", "script", "template", "svg"].includes(tag) ||
          ["feed", "article", "dialog", "alertdialog", "log", "navigation", "listitem"].includes(nodeRole) ||
          node.getAttribute("aria-modal") === "true")) continue;
        if (tag === "button" || nodeRole === "button") {
          info.buttons = Math.min(8, info.buttons + 1);
          if (info.buttons <= 3) onButton?.(node);
        }
        if (node.firstChild) pending.push(node.firstChild);
      }
      info.limited = pending.length > 0;
      if (matches.size > 1) info.basis = "ambiguous";
      else if (info.limited && !label) info.basis = "incomplete";
      else if (matches.size === 1) {
        info.category = matches.values().next().value;
        info.basis = label ? "label" : "prompt";
      }
      return info;
    } catch {
      return { ...unknown, basis: "unavailable" };
    }
  }

  // A mounted portal can outlive its dialog. Only display:none on the dialog
  // or an ancestor proves the entire subtree has no layout. A native modal
  // can still make the rest of the document inert even without a painted box.
  const dialogSelector = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],:modal';
  const notificationSampler = globalThis.AkuInstagramNotification?.createSampler(locateNotification, promptVisibilityFailure);

  function locateNotification() {
    if (window.location.href !== "https://www.instagram.com/" ||
        document.visibilityState !== "hidden" || document.hasFocus()) return null;
    return identifyNotification();
  }

  function identifyNotification(measureBox = true) {
    const dialogs = document.querySelectorAll(dialogSelector);
    if (dialogs.length !== 1) return null;
    const dialog = dialogs[0];
    if (!dialog.isConnected || dialog.contains(document.querySelector("main"))) return null;
    let text, duplicate = false;
    // Reuse the bounded walk. The third entry only signals an ambiguous pair.
    const controls = [];
    const probe = instagramDialogDiagnostic(dialog, false, node => {
      if (text) duplicate = true;
      text = node;
    }, node => controls.push(node), measureBox);
    if (probe.category !== "notifications" || probe.role !== "dialog" || !probe.ariaModal ||
        probe.limited || !text || duplicate || text.parentElement.closest('button,[role="button"]')) return null;
    return { dialog, text, controls };
  }

  function blocksFeedScroll(probe) {
    const sample = probe ?? {};
    function blocked(dialog) {
      if (probe) sample.dialogDiagnostic = instagramDialogDiagnostic(dialog, sample.dialogContainsMain);
      return true;
    }
    try {
      if (!document.querySelector(dialogSelector)) return false;
      sample.dialogState = "unknown";
      const dialogs = document.querySelectorAll(dialogSelector);
      if (!dialogs.length || dialogs.length > 8) return true;
      const main = document.querySelector("main");
      for (const dialog of dialogs) {
        if (!dialog.isConnected) return true;
        if (dialog.matches(":modal")) {
          sample.dialogState = "modal";
          return blocked(dialog);
        }
        const ownsFocus = dialog.contains(document.activeElement);
        const containsMain = dialog.contains(main);
        if (ownsFocus || containsMain) {
          sample.dialogState = "owns_focus_or_feed";
          sample.dialogOwnsFocus = ownsFocus;
          sample.dialogContainsMain = containsMain;
          return blocked(dialog);
        }
        let hidden = false;
        let el = dialog;
        for (let depth = 0; el && depth < 16; depth++, el = el.parentElement) {
          if (getComputedStyle(el).display === "none") {
            hidden = true;
            break;
          }
        }
        if (!hidden) {
          sample.dialogState = "blocking";
          const rect = dialog.getBoundingClientRect?.();
          if (rect) sample.dialogInViewport = rect.width > 0 && rect.height > 0 &&
            rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
          return blocked(dialog);
        }
      }
      sample.dialogState = "hidden";
      return false;
    } catch {
      sample.dialogState = "unknown";
      return true;
    }
  }

  function rendered(el) {
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }

  // A display:contents wrapper has no box of its own. Only this case may
  // use the text range, which by itself also exists for invisible text.
  function promptVisibilityFailure(node, dialog, trace) {
    let box = node.parentElement;
    if (rendered(box)) return box.getClientRects().length ? null : "no_box";
    let style = getComputedStyle(box);
    if (style.display !== "contents") {
      if (style.visibility !== "visible" || !(Number(style.opacity) > 0)) return "hidden_style";
      return box.getClientRects().length ? "not_rendered" : "no_box";
    }
    trace.promptLayout = "contents";
    for (let depth = 0; style.display === "contents"; depth++) {
      if (box === dialog || depth >= 8) return "wrapper_limit";
      if (style.visibility !== "visible" || !(Number(style.opacity) > 0) ||
          style.contentVisibility === "hidden") return "hidden_wrapper";
      box = box.parentElement;
      if (!box) return "detached";
      style = getComputedStyle(box);
    }
    if (!rendered(box) || !box.getClientRects().length) return "hidden_ancestor";
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    if (!rects.length) return "no_text_bounds";
    const bounds = dialog.getBoundingClientRect();
    for (const rect of rects) {
      if (!(rect.width > 0 && rect.height > 0)) return "no_text_bounds";
      if (!(rect.left >= Math.max(0, bounds.left) && rect.right <= Math.min(window.innerWidth, bounds.right) &&
          rect.top >= Math.max(0, bounds.top) && rect.bottom <= Math.min(window.innerHeight, bounds.bottom))) {
        return "text_outside";
      }
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      // Chrome targets the text's immediate wrapper even when it has no
      // box. Hitting the ancestor alone can mean the text was clipped.
      if (hit !== node.parentElement) return "text_obscured";
    }
    return null;
  }

  // A diagnostic match alone never authorizes a click. Require a visible,
  // standalone prompt and both native controls, in the same language.
  // The target stays local. Only fixed codes from the existing checks reach
  // coverage, including when a DOM read throws partway through verification.
  function notificationDeferralButton(dialog, trace) {
    const reject = reason => {
      trace.reason = reason;
      return null;
    };
    const probe = instagramDialogDiagnostic(dialog, false);
    const label = dialog.getAttribute("aria-label");
    if (probe.basis === "unavailable") return reject("probe_failed");
    if (probe.limited) return reject("probe_limit");
    if (probe.category !== "notifications") return reject("category_changed");
    if (probe.buttons !== 2) return reject("button_count");
    if (label && instagramDialogCategory(label, true) !== "notifications") return reject("dialog_label");
    if (probe.role !== "dialog") return reject("dialog_role");
    if (!probe.ariaModal) return reject("not_modal");
    if (probe.box !== "in_view") return reject("outside_viewport");
    const protectedNode = dialog.querySelector('form,input,textarea,select,a,iframe,article,main,[contenteditable],[role="textbox"],[role="link"]');
    if (protectedNode) {
      // Report only a coarse category. Never save a DOM attribute or href.
      switch (protectedNode.localName) {
        case "a": trace.protectedKind = "link"; break;
        case "form": trace.protectedKind = "form"; break;
        case "iframe": trace.protectedKind = "frame"; break;
        case "article": case "main": trace.protectedKind = "feed"; break;
        default: trace.protectedKind = "interactive";
      }
      return reject("protected_content");
    }
    if (!rendered(dialog)) return reject("not_rendered");
    trace.phase = "prompt";
    const walker = document.createTreeWalker(dialog);
    let language;
    let visited = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++visited > 160) return reject("walk_limit");
      if (node.nodeType !== 3) continue;
      if (instagramDialogCategory(node.data) !== "notifications") continue;
      const parent = node.parentElement;
      if (language) return reject("multiple_prompts");
      if (parent.closest('button,[role="button"],[aria-hidden="true"],[hidden],[inert]')) return reject("not_standalone");
      const failure = promptVisibilityFailure(node, dialog, trace);
      if (failure) {
        // Only explain an existing rejection. Nothing here can permit a click.
        if (globalThis.AkuInstagramNotification) {
          trace.obstruction = globalThis.AkuInstagramNotification.obstruction(node, dialog);
        }
        return reject(failure);
      }
      language = /^(turn|get)\s/i.test(node.data.trim()) ? "en" : "id";
    }
    if (!language) return reject("prompt_missing");
    const later = inspectNotificationPair(dialog, language, trace, true);
    if (!later) return null;
    trace.phase = "hit_test";
    const rect = later.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!(rect.width > 0 && rect.height > 0)) return reject("empty_bounds");
    if (!later.contains(hit)) return reject(hit ? "occluded" : "no_target");
    return later;
  }

  function inspectNotificationPair(dialog, language, trace, requireVisible) {
    const reject = reason => {
      trace.reason = reason;
      return null;
    };
    trace.phase = "controls";
    const buttons = [...dialog.querySelectorAll('button,[role="button"]')];
    if (buttons.length !== 2) return reject("button_count");
    for (const b of buttons) {
      if (b.localName !== "button") return reject("non_native_button");
      if (b.form) return reject("form_owner");
      if (b.matches(':disabled,[form],[formaction],[popovertarget],[commandfor]')) return reject("disabled_or_bound");
      if (b.closest('[inert],[hidden],[aria-disabled="true"],[aria-hidden="true"]')) return reject("inactive");
      if (requireVisible && !rendered(b)) return reject("not_rendered");
    }
    trace.phase = "labels";
    const normalize = text => text.trim().replace(/\s+/g, " ").toLowerCase();
    const actions = language === "en"
      ? [/^not now$/, /^turn on(?: notifications)?$/]
      : [/^(?:lain kali|nanti saja|jangan sekarang)$/, /^(?:aktifkan|nyalakan)(?: notifikasi)?$/];
    const [later, enable] = actions.map((pattern, index) => {
      let mismatch = "unrecognized";
      const match = buttons.find(b => {
        if (!pattern.test(normalize(b.innerText))) return false;
        if (normalize(b.textContent) !== normalize(b.innerText)) mismatch = "text_mismatch";
        else if (b.hasAttribute("aria-label") && normalize(b.getAttribute("aria-label")) !== normalize(b.innerText)) {
          mismatch = "aria_mismatch";
        } else if (b.hasAttribute("aria-labelledby")) mismatch = "indirect_label";
        else return true;
        return false;
      });
      if (!match) trace[index === 0 ? "deferLabel" : "enableLabel"] = mismatch;
      return match;
    });
    if (!later || !enable) return reject("pair_unverified");
    return later;
  }

  async function deferNotificationPrompt({ tab, initialFeed, deadline, settleMs, sleep, signal, trace = {} }) {
    Object.assign(trace, { version: 1, phase: "context", clickAttempted: false });
    function finish(status, reason) {
      trace.reason = reason;
      return status;
    }
    const surface = tab?.captureSurface;
    function safe() {
      if (signal?.aborted) trace.context = "aborted";
      else if (window.location.href !== "https://www.instagram.com/") trace.context = "route_changed";
      else if (tab?.captureVisibilityMode !== "managed_window_adaptive" || tab.ownership !== "managed" ||
          tab.opened !== true || tab.openedTabDisposition !== "close_after_session") trace.context = "unmanaged_tab";
      else if (surface?.available !== true || surface.windowFocused !== false || surface.windowState !== "minimized") {
        trace.context = "unsafe_surface";
      } else if (document.visibilityState !== "hidden" || document.hasFocus()) trace.context = "visible_or_focused";
      else if (initialFeed.doc !== document.scrollingElement || !initialFeed.main.isConnected ||
          initialFeed.main !== document.querySelector("main")) trace.context = "feed_replaced";
      else return true;
      return false;
    }
    try {
      if (!safe()) return finish("context_changed", "unsafe_context");
      trace.phase = "dialog";
      const dialogs = document.querySelectorAll(dialogSelector);
      const dialog = dialogs[0];
      if (dialogs.length !== 1) return finish("unverified", dialogs.length ? "multiple_dialogs" : "dialog_missing");
      if (!dialog.isConnected) return finish("unverified", "detached");
      if (!dialog.contains(document.activeElement)) return finish("unverified", "focus_outside");
      if (dialog.contains(initialFeed.main)) return finish("unverified", "encloses_feed");
      const later = notificationDeferralButton(dialog, trace);
      if (!later) return "unverified";
      if (tab.renderPilot === true) return finish("unverified", "pilot_read_only");
      trace.phase = "before_click";
      if (!later.isConnected) return finish("unverified", "detached");
      if (!safe()) return finish("unverified", "unsafe_context");
      const until = Date.now() + 350;
      if (!(until + settleMs < deadline)) return finish("budget", "insufficient_time");
      trace.phase = "click";
      trace.clickAttempted = true;
      later.click();
      trace.phase = "settle";
      for (let i = 0; i < 7; i++) {
        if (!safe()) return finish("context_changed", "unsafe_context");
        if (!blocksFeedScroll()) return finish("deferred", "cleared");
        const wait = Math.min(50, until - Date.now());
        if (wait <= 0) break;
        await sleep(wait);
      }
      if (!safe()) return finish("still_blocked", "unsafe_context");
      return blocksFeedScroll() ? finish("still_blocked", "dialog_present") : finish("deferred", "cleared");
    } catch {
      return finish("unverified", "operation_failed");
    }
  }

  // Only a single vertical feed ancestor may own the coordinates for this capture.
  function internalFeedScroll({ tab, visible, deadline, settleMs, probe = {} }) {
    // The probe is serialized. Never attach DOM references, post IDs or exception text.
    function reject(sample, reason, retryable = false) {
      sample.reason = reason;
      if (retryable) sample.retryable = true;
      return null;
    }
    const surface = tab?.captureSurface;
    if (tab?.ownership !== "managed" || tab.opened !== true ||
        tab.openedTabDisposition !== "close_after_session") return reject(probe, "unmanaged_tab");
    if (surface?.available !== true || surface.windowFocused !== false ||
        surface.windowState !== "minimized") return reject(probe, "unsafe_surface");
    if (!Number.isFinite(deadline)) return reject(probe, "invalid_deadline");
    const doc = document.scrollingElement;
    const main = document.querySelector("main");
    const excluded = 'aside,nav,dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[aria-roledescription="carousel" i]';
    function blocker(sample) {
      if (window.location.href !== "https://www.instagram.com/") return "not_home";
      if (document.visibilityState !== "hidden" || document.hasFocus()) return "visible_or_focused";
      if (!doc || doc !== document.scrollingElement) return "document_changed";
      if (!main || !main.isConnected || document.querySelector("main") !== main) return "main_unavailable";
      if (blocksFeedScroll(sample)) return "dialog";
      if (doc.clientHeight <= 0) return "empty_viewport";
      if (doc.scrollHeight - doc.clientHeight >= 2) return "document_scrollable";
      return null;
    }
    function identify(sample) {
      sample.viewportHeight = window.innerHeight;
      sample.viewportWidth = window.innerWidth;
      if (doc) sample.documentRange = Math.max(0, doc.scrollHeight - doc.clientHeight);
      const blocked = blocker(sample);
      if (blocked) return reject(sample, blocked,
        blocked === "empty_viewport" || (blocked === "document_scrollable" && window.scrollY === 0));
      const articles = [...main.querySelectorAll("article")];
      const allowed = articles.filter(card => !card.closest(excluded));
      const inView = allowed.filter(card => visible(card, window));
      const cards = inView.filter(card => instagramPostIdentity(card).id);
      Object.assign(sample, { articles: articles.length, excluded: articles.length - allowed.length,
        visible: inView.length, identified: cards.length });
      if (!articles.length) return reject(sample, "no_articles", true);
      if (!allowed.length) return reject(sample, "excluded_panel");
      if (!inView.length) return reject(sample, "no_visible_article", true);
      if (!cards.length) return reject(sample, "missing_identity", true);
      let root;
      for (let el = cards[0].parentElement; el && el !== doc; el = el.parentElement) {
        if (el.scrollHeight <= el.clientHeight + 2 || !/^(auto|scroll)$/.test(getComputedStyle(el).overflowY)) continue;
        if (root) return reject(sample, "multiple_roots");
        Object.assign(sample, { height: el.clientHeight, width: el.clientWidth,
          remaining: Math.floor(el.scrollHeight - el.clientHeight - el.scrollTop) });
        if (el.closest("article")) return reject(sample, "inside_article");
        if (!visible(el, window)) return reject(sample, "root_hidden", true);
        if (el.clientHeight < window.innerHeight / 2) return reject(sample, "root_short", true);
        if (el.clientWidth < window.innerWidth / 3) return reject(sample, "root_narrow", true);
        if (!cards.every(card => el.contains(card))) return reject(sample, "split_cards");
        root = el;
      }
      if (!root) return reject(sample, "no_scrollable_ancestor", true);
      if (!cards.some(card => visible(card, root))) return reject(sample, "outside_root", true);
      if (sample.remaining < 2) return reject(sample, "no_range", true);
      sample.reason = "selected";
      return { root, cards };
    }
    const root = identify(probe)?.root;
    if (!root) return null;
    const trace = { root: "element", viewport: root.clientHeight, height: root.scrollHeight,
      remaining: Math.floor(root.scrollHeight - root.clientHeight - root.scrollTop),
      attempted: false, outcome: "not_requested", verifiedSteps: 0 };
    let anchor, id, top, start;
    function stop(reason) {
      trace.outcome = reason;
      return false;
    }
    return {
      root, trace,
      advance(blocks, step, sample = {}) {
        trace.validation = sample;
        sample.reason = "probe_error";
        const current = identify(sample);
        if (!current) return stop(sample.reason === "no_range" ? "no_range" : "context_changed");
        if (current.root !== root) {
          sample.reason = "root_changed";
          return stop("context_changed");
        }
        anchor = current.cards.find(card => {
          const post = instagramPostIdentity(card);
          return post.id && visible(card, root) && blocks.some(b => b.platformId === post.id || b.permalink === post.url);
        });
        if (!anchor) return stop("anchor_missing");
        start = root.scrollTop;
        const distance = Math.min(step, root.scrollHeight - root.clientHeight - start);
        if (distance < 2) return stop("no_range");
        id = instagramPostIdentity(anchor).id;
        top = anchor.getBoundingClientRect().top;
        if (Date.now() + settleMs >= deadline) return stop("budget");
        trace.attempted = true;
        root.scrollTo({ top: start + distance, behavior: "instant" });
        trace.immediateDelta = Math.round(root.scrollTop - start);
        return true;
      },
      verify() {
        if (Date.now() >= deadline) return stop("budget");
        const reason = blocker(trace);
        if (reason || !root.isConnected || !root.contains(anchor) || anchor.closest(excluded) ||
            instagramPostIdentity(anchor).id !== id) {
          trace.verifyReason = reason || "anchor_changed";
          return stop("context_changed");
        }
        const delta = root.scrollTop - start;
        trace.delta = Math.round(delta);
        if (delta < 2) return stop("no_movement");
        if (!(Math.abs(top - anchor.getBoundingClientRect().top - delta) <= 3)) return stop("anchor_mismatch");
        trace.verifiedSteps++;
        trace.outcome = "verified";
        return true;
      },
      restore(position) {
        if (root.isConnected) root.scrollTo({ left: position.x, top: position.y, behavior: "instant" });
      },
    };
  }

  // A readable first card does not establish that the document can scroll.
  // Keep DOM references local. Only numeric geometry and categories leave the page.
  function beginScrollCheck({ tab, step, deadline, settleMs, sleep, enabled, valid }) {
    if (window.location.href !== "https://www.instagram.com/" ||
        tab?.ownership !== "managed" || tab.opened !== true ||
        tab.openedTabDisposition !== "close_after_session") return null;
    const root = document.scrollingElement;
    const main = document.querySelector("main");
    if (!root || !main) return null;
    const top = window.scrollY;
    const remaining = () => Math.max(0, Math.floor(root.scrollHeight - root.clientHeight - window.scrollY));
    const trace = {
      root: root === document.documentElement ? "document" : "body",
      viewport: root.clientHeight, height: root.scrollHeight, remaining: remaining(),
      nestedRange: 0, attempted: false,
    };
    // Ignore carousels inside a post. An ancestor is evidence, not permission
    // to change scroll roots (continuation anchors still use window coordinates).
    for (let el = main.querySelector("article")?.parentElement ?? main; el && el !== root; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 2 && /^(auto|scroll)$/.test(getComputedStyle(el).overflowY)) {
        trace.nestedRange = Math.max(0, Math.floor(el.scrollHeight - el.clientHeight - el.scrollTop));
        break;
      }
    }
    const surface = tab.captureSurface;
    const quietAtStart = document.visibilityState === "hidden" && !document.hasFocus();
    const safe = () => window.location.href === "https://www.instagram.com/" &&
      root === document.scrollingElement && main === document.querySelector("main") &&
      quietAtStart && document.visibilityState === "hidden" && !document.hasFocus() && valid() &&
      !blocksFeedScroll(trace);
    function finish(outcome) {
      trace.outcome = outcome;
      trace.delta = Math.round(window.scrollY - top);
      return trace;
    }
    return async immediateDelta => {
      trace.beforeSettleDelta = immediateDelta;
      trace.initialDelta = Math.round(window.scrollY - top);
      trace.remainingAfter = remaining();
      if (Math.abs(trace.initialDelta) >= 2) return finish("moved");
      if (!enabled) return finish("disabled");
      if (surface?.windowState !== "minimized" || surface.windowFocused !== false ||
          surface.available !== true || !safe()) return finish("context_changed");
      if (trace.remainingAfter < 2) return finish(trace.nestedRange >= 2 ? "nested_scroll" : "no_range");
      // The normal scroll may inherit smooth scrolling in a hidden document.
      // Retry one viewport step synchronously, with the original settle allowance.
      if (!Number.isFinite(deadline) || Date.now() + settleMs >= deadline) return finish("budget");
      const start = Date.now();
      trace.attempted = true;
      try {
        window.scrollTo({ top: top + Math.min(step, trace.remainingAfter), behavior: "instant" });
        trace.immediateDelta = Math.round(window.scrollY - top);
        if (Date.now() + settleMs >= deadline) return finish("budget");
        await sleep(settleMs);
      } catch {
        return finish("unavailable");
      }
      trace.elapsedMs = Date.now() - start;
      if (Date.now() >= deadline) return finish("budget");
      if (!safe()) return finish("context_changed");
      return finish(window.scrollY - top >= 2 ? "recovered" : "stalled");
    };
  }

  // A bootstrap script may include unrelated recommendations. Match its
  // native identity to one article using both the profile and a post asset.
  // Only indices leave the isolated page, in the order of the mounted feed.
  function matchUnlinkedArticles(candidates, expectedArticles) {
    if (window.location.href !== "https://www.instagram.com/" || document.readyState !== "complete" ||
        document.visibilityState !== "hidden" || document.hasFocus() || blocksFeedScroll() ||
        document.querySelector('input[name="username"], input[name="password"], [aria-busy="true"], [role="progressbar"]') ||
        !Array.isArray(candidates) || candidates.length > 5 || instagramPermalinkAnchoredCandidates().linkCount) return [];
    const articles = [...document.querySelectorAll("main article")];
    if (articles.length !== expectedArticles || articles.length > 5 ||
        articles.some(article => instagramPostIdentity(article).status !== "missing")) return [];
    const mediaKey = (raw, kind) => {
      const url = safeInstagramMediaUrl(raw, kind);
      return url ? url.split("?")[0] : null;
    };
    const keys = candidates.map(candidate => {
      const match = /^https:\/\/www\.instagram\.com\/(p|reel|tv)\/([\w-]{3,80})\/$/.exec(candidate?.permalink);
      if (!match || typeof candidate.author !== "string" || !/^[\w.]{1,80}$/.test(candidate.author) ||
          candidate.candidateId !== "instagram:post:" + match[2] ||
          candidate.platformId !== "instagram:" + match[1] + ":" + match[2] ||
          !["product_type", "structured_link"].includes(candidate.routeSource) ||
          !Array.isArray(candidate.media)) return new Set();
      return new Set(candidate.media.slice(0, 20).flatMap(entry => [
        mediaKey(entry?.url, "image"), mediaKey(entry?.playbackUrl, "video"),
      ]).filter(Boolean));
    });
    const excluded = 'aside,nav,dialog,[role="dialog"],[role="alertdialog"],[aria-hidden="true"],[inert],' +
      '[data-comment-id],[data-commentid],[data-testid*="comment" i]';
    const rendered = node => !node.closest(excluded) &&
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
    const matches = articles.map(article => {
      if (!rendered(article)) return [];
      const rect = article.getBoundingClientRect();
      if (!(rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth)) return [];
      if (/^\s*(sponsored|bersponsor|paid partnership.*|kemitraan berbayar.*)\s*$/im.test(article.innerText)) return [];
      const owned = node => node.closest('article,[role="article"]') === article && rendered(node);
      const byline = instagramProfileAnchors(article)[0];
      if (!byline || !owned(byline)) return [];
      const profile = new URL(byline.href, window.location.href);
      if (profile.protocol !== "https:" || profile.port || profile.username || profile.password) return [];
      const owner = profile.pathname.split("/")[1].toLowerCase();
      const assets = instagramMediaRoots(article, { uniqueElements: values => [...new Set(values)] })
        .filter(({ root }) => {
          // A hidden carousel slide can retain its natural image dimensions.
          if (!owned(root)) return false;
          const box = root.getBoundingClientRect();
          return box.width >= 180 && box.height >= 90 &&
            Math.max(0, rect.left, box.left) < Math.min(window.innerWidth, rect.right, box.right) &&
            Math.max(0, rect.top, box.top) < Math.min(window.innerHeight, rect.bottom, box.bottom);
        })
        .flatMap(({ root, kind }) => [mediaKey(root.currentSrc || root.src, kind),
          kind === "video" && mediaKey(root.poster, "image")]).filter(Boolean);
      return candidates.flatMap((candidate, index) =>
        keys[index].size && candidate.author.toLowerCase() === owner && assets.some(key => keys[index].has(key))
          ? [index] : []);
    });
    return matches.flatMap(row => row.length === 1 &&
      matches.filter(other => other.includes(row[0])).length === 1 ? row : []);
  }

  function assessInstagramReadiness(context) {
    // Adapter diagnosis must not replace access or navigation blockers.
    if (["source_unavailable", "login_required", "challenge_required", "wrong_page"].includes(context.state)) {
      return { state: context.state, diagnosis: context.state };
    }
    if (context.state === "loading" || context.loadingIndicator === true &&
        (context.visibleSelectorCandidateCount ?? 0) === 0) {
      return { state: "loading", diagnosis: "navigation_incomplete" };
    }
    if (context.feedRootPresent === true &&
        context.documentReadyState === "complete" &&
        (context.visibleSelectorCandidateCount ?? 0) === 0) {
      const selectorPostsPresent = context.selectorCandidateCount > 0;
      const structuralPostsPresent = context.structuralCandidateCount > 0;
      // The no-configuration visual default is not evidence of a settled feed.
      const visuallySettledWithoutCandidates = context.visualHydrationRequired === true &&
        context.visualHydrationReady === true &&
        !selectorPostsPresent && !structuralPostsPresent;
      return {
        state: selectorPostsPresent
          ? context.state
          : structuralPostsPresent
            ? "feed_hydrating"
            : "selector_mismatch",
        diagnosis: selectorPostsPresent
          ? "post_outside_capture_viewport"
          : structuralPostsPresent
            ? "post_permalink_unhydrated"
            : visuallySettledWithoutCandidates
              ? "dom_contract_mismatch"
              : "feed_state_unverified",
        ...(selectorPostsPresent || structuralPostsPresent ? {
          recovery: {
            action: "recreate_managed_surface",
            inPageAction: selectorPostsPresent
              ? "align_first_candidate"
              : "reset_feed_top",
            reason: selectorPostsPresent
              ? "post_outside_capture_viewport"
              : "post_permalink_unhydrated",
            maxAttempts: 1,
          },
        } : {}),
      };
    }
    return {
      state: context.state,
      diagnosis: context.state === "loading" ? "navigation_incomplete" : "readiness_observed",
    };
  }

  function recoverInstagramReadiness(context) {
    const requestedAction = context?.recoveryHint?.inPageAction;
    if (!["align_first_candidate", "reset_feed_top"].includes(requestedAction)) {
      return { attempted: false, outcome: "unsupported" };
    }
    const candidates = [...new Set([
      ...document.querySelectorAll("main article"),
      ...instagramPermalinkAnchoredCandidates().containers,
    ])].filter((candidate) => Boolean(instagramPermalink(candidate)));
    const target = candidates.find((candidate) => {
      const rect = candidate.getBoundingClientRect?.() ?? {};
      return Number(rect.width) > 0 && Number(rect.height) > 0;
    });
    if (target?.scrollIntoView) {
      target.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
      return { attempted: true, outcome: "candidate_aligned" };
    }
    if (document.querySelector("main") && typeof window.scrollTo === "function") {
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      return { attempted: true, outcome: "feed_top_reset" };
    }
    return { attempted: false, outcome: "feed_unavailable" };
  }

  function instagramPlatformIdFromCandidates(values) {
    let id = null;
    for (const value of Array.isArray(values) ? values : []) {
      const match = String(value ?? "").split(/[?#]/, 1)[0].match(/\/(p|reel|tv)\/([A-Za-z0-9_-]+)\/?$/i);
      if (!match) continue;
      const next = `instagram:${match[1].toLowerCase()}:${match[2]}`;
      if (id && id !== next) return null;
      id = next;
    }
    return id;
  }

  function instagramFreshnessURL(value) {
    if (typeof value !== "string" || /[\u0000-\u0020\u007f\\]/.test(value) || /^(?:https:\/\/)[^/]*:/i.test(value)) return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.hostname === "www.instagram.com" &&
        !url.username && !url.password && !url.port ? url : null;
    } catch { return null; }
  }

  function instagramFreshnessFeedURL(value) {
    const url = instagramFreshnessURL(value);
    return Boolean(url && url.pathname === "/" && !/%|\/\./.test(value.split("?")[0].split("#")[0]));
  }

  function instagramFreshnessPrimaryIdentity(post) {
    if (typeof post?.id !== "string") return null;
    if (typeof post.permalink !== "string" || /%|\/\./.test(post.permalink.split("?")[0].split("#")[0])) return null;
    const url = instagramFreshnessURL(post.permalink);
    const match = url?.pathname.match(/^\/(p|reel|tv)\/([A-Za-z0-9_-]+)\/?$/);
    if (!match || url.search || url.hash || post.id !== `instagram:${match[1]}:${match[2]}`) return null;
    return { id: post.id, permalink: `https://www.instagram.com/${match[1]}/${match[2]}/` };
  }

  function instagramCandidateIdFromContainer(container) {
    return instagramPostIdentity(container).id ?? null;
  }

  function normalizeInstagramMediaCandidateId(value) {
    if (typeof value !== "string") return null;
    const direct = value.trim().match(/^instagram:(?:post|p|reel|tv):([A-Za-z0-9_-]+)$/i);
    if (direct) return `instagram:post:${direct[1]}`;
    const platformId = instagramPlatformIdFromCandidates([value]);
    const shortcode = platformId?.match(/^instagram:(?:p|reel|tv):([A-Za-z0-9_-]+)$/i)?.[1];
    return shortcode ? `instagram:post:${shortcode}` : null;
  }

  function refreshInstagramSubset(previous, fresh) {
    // Only a strict, uniquely identifiable subset proves which slots to refresh.
    if (fresh.length >= previous.length) return fresh;
    const key = ({ value }) => value.videoBinding || JSON.stringify([value.kind, value.posterUrl || value.url]);
    const owners = new Set([...previous, ...fresh].filter(s => s.value.videoBinding)
      .map(s => s.value.videoBinding.split(":").slice(0, 4).join(":")));
    const existing = new Set(previous.map(key));
    const updates = new Map(fresh.map(item => [key(item), item]));
    if (owners.size > 1 || existing.size !== previous.length || updates.size !== fresh.length ||
        fresh.some(item => !existing.has(key(item)))) return fresh;
    return previous.map(item => updates.get(key(item)) ?? item);
  }

  function normalizeInstagramStructuredMedia(value) {
    if (!value || (value.kind !== "image" && value.kind !== "video")) return null;
    const posterUrl = safeInstagramMediaUrl(value.posterUrl || value.url, "image");
    if (!posterUrl) return null;
    if (value.kind === "image") {
      return Object.freeze({
        kind: "image",
        url: posterUrl,
        posterUrl: null,
        playbackUrl: null,
        playbackMode: null,
        width: registry.positiveMediaDimension(value.width),
        height: registry.positiveMediaDimension(value.height),
        provenance: String(value.provenance || "instagram_structured_json").slice(0, 60),
      });
    }
    const playbackUrl = safeInstagramMediaUrl(value.playbackUrl, "video");
    const posterOnly = value.playbackMode === "native" && value.playbackUrl == null
      && typeof value.videoBinding === "string" && /^ig1:[A-Za-z0-9_-]{3,80}(?::[1-9]\d{0,29}){3}$/.test(value.videoBinding);
    if (!playbackUrl && !posterOnly) return null;
    return Object.freeze({
      kind: "video",
      url: posterUrl,
      posterUrl,
      playbackUrl,
      playbackMode: playbackUrl ? "inline" : "native",
      ...(typeof value.videoBinding === "string" && /^ig1:[A-Za-z0-9_-]{3,80}(?::[1-9]\d{0,29}){3}$/.test(value.videoBinding)
        ? { videoBinding: value.videoBinding } : {}),
      width: registry.positiveMediaDimension(value.width),
      height: registry.positiveMediaDimension(value.height),
      provenance: String(value.provenance || "instagram_structured_json").slice(0, 60),
    });
  }

  function instagramDOMPlayback(video) {
    const active = safeInstagramMediaUrl(video.currentSrc, "video");
    if (active) return active;
    // A fallback must be unambiguous within this one player. Never borrow
    // URLs from the page, an adjacent carousel item or a different player.
    const choices = new Set();
    const add = value => {
      const url = safeInstagramMediaUrl(value, "video");
      if (url) choices.add(url);
    };
    add(video.src);
    const children = video.querySelectorAll?.("source[src]") ?? [];
    if (children.length > 16) return null;
    for (const child of children) add(child.src);
    return choices.size === 1 ? choices.values().next().value : null;
  }

  function safeInstagramMediaUrl(value, kind) {
    return registry.cdnMediaURL(value, kind, mediaHosts, /\.(?:avif|gif|heic|jpe?g|png|webp)$/i);
  }

  function instagramPermalink(container) {
    return instagramPostIdentity(container).url ?? null;
  }

  function instagramPostIdentity(container) {
    if (!container || container.isConnected === false) return { status: "unverified" };
    let url = null;
    for (const anchor of container.querySelectorAll?.("a[href]") ?? []) {
      const permalink = instagramPermalinkFromAnchor(anchor);
      if (!permalink) continue;
      if (url && url !== permalink) return { status: "conflicting" };
      url = permalink;
    }
    return url ? { status: "identified", id: instagramPlatformIdFromCandidates([url]), url, source: "native_post_anchor" }
      : { status: "missing" };
  }

  function instagramPermalinkFromAnchor(anchor) {
    try {
      const href = anchor?.href || anchor?.getAttribute?.("href");
      if (!href) return null;
      const url = new URL(href, window.location.href);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
          ["instagram.com", "www.instagram.com"].includes(url.hostname) &&
          nativePostPattern.test(url.pathname)) {
        return "https://www.instagram.com" + url.pathname.replace(/\/?$/, "/");
      }
    } catch {
      // Ignore malformed DOM hrefs; the native source URL must fail closed.
    }
    return null;
  }

  function instagramPermalinkAnchoredCandidates() {
    const main = document.querySelector?.("main");
    if (!main) return { containers: [], linkCount: 0 };
    const anchors = [...(main.querySelectorAll?.("a[href]") ?? [])]
      .filter((anchor) => Boolean(instagramPermalinkFromAnchor(anchor)));
    const containers = anchors
      .map((anchor) => instagramCandidateContainer(anchor, main))
      .filter(Boolean);
    return { containers, linkCount: anchors.length };
  }

  function instagramCandidateContainer(anchor, main) {
    // Do not select a smaller wrapper that hides another identity in the same article.
    const article = anchor.closest?.('article, [role="article"]');
    if (article && main.contains?.(article)) return article;
    let current = anchor?.parentElement ?? null;
    let distance = 0;
    let best = null;
    while (current && current !== main) {
      const { status } = instagramPostIdentity(current);
      if (status === "identified") {
        const score = instagramCandidateScore(current);
        if (score > 0 && (!best || score > best.score || score === best.score && distance < best.distance)) {
          best = { element: current, score, distance };
        }
        const tagName = String(current.tagName ?? "").toLowerCase();
        const role = String(current.getAttribute?.("role") ?? "").toLowerCase();
        if (tagName === "article" || role === "article") return current;
      } else if (status === "conflicting") {
        if (current.matches?.('article, [role="article"]')) return null;
        break;
      }
      current = current.parentElement;
      distance += 1;
    }
    return best?.element ?? null;
  }

  function instagramCandidateScore(element) {
    let score = 0;
    const tagName = String(element.tagName ?? "").toLowerCase();
    const role = String(element.getAttribute?.("role") ?? "").toLowerCase();
    if (tagName === "article") score += 6;
    if (role === "article") score += 5;
    if (element.querySelector?.("time")) score += 3;
    if (element.querySelector?.("img, video")) score += 2;
    // Rank only already identified ancestors. Avatars and navigation thumbnails
    // are not evidence that this wrapper contains the post's media.
    const author = instagramAuthor(element, { compactText: value => String(value ?? "").trim() });
    if (author && instagramMediaRoots(element, { uniqueElements: values => [...new Set(values)] }).length) score += 10;
    if (element.querySelector?.('span[dir="auto"]')) score += 1;
    if (String(element.innerText ?? element.textContent ?? "").trim().length >= 40) score += 1;
    return score;
  }

  function instagramProfileAnchors(container) {
    return [...(container.querySelectorAll?.('a[href^="/"]') ?? [])].filter((anchor) => {
      try {
        const url = new URL(anchor.href, window.location.href);
        const parts = url.pathname.split("/").filter(Boolean);
        return ["instagram.com", "www.instagram.com"].includes(url.hostname) &&
          parts.length === 1 && !reservedProfilePaths.has(parts[0].toLowerCase());
      } catch {
        return false;
      }
    });
  }

  function instagramAuthor(container, { compactText }) {
    for (const anchor of instagramProfileAnchors(container)) {
      const text = compactText(anchor.innerText || anchor.textContent);
      if (text) return text.slice(0, 300);
      const alt = compactText(anchor.querySelector?.("img")?.getAttribute?.("alt"));
      const match = alt.match(/^(.+?)(?:'s|’s) profile picture$/i);
      if (match?.[1]) return compactText(match[1]).slice(0, 300);
    }
    return "";
  }

  const instagramInterfaceLabels = new Set([
    "sponsored",
    "bersponsor",
    "see translation",
    "lihat terjemahan",
    "suggested for you",
    "disarankan untuk anda",
    "suggested posts",
    "postingan yang disarankan",
    "liked by",
    "and others",
    "disukai oleh",
    "dan lainnya",
    "view all comments",
    "see all comments",
    "lihat semua komentar",
  ]);
  const instagramDynamicInterfaceLabels = [
    /^liked by .+ and (?:[\d,.]+(?:[km])?\s+)?others$/,
    /^disukai oleh .+ dan (?:[\d.,]+\s+)?lainnya$/,
    /^view all (?:[\d,.]+\s+)?comments$/,
    /^see all (?:[\d,.]+\s+)?comments$/,
    /^lihat semua(?: [\d.,]+)? komentar$/,
  ];

  function isInstagramInterfaceLabel(text) {
    const normalized = text.normalize("NFKC").toLowerCase();
    return instagramInterfaceLabels.has(normalized) ||
      instagramDynamicInterfaceLabels.some((pattern) => pattern.test(normalized));
  }

  function instagramCaption(container, compactText) {
    return instagramCaptionSelection(container, compactText)?.text ?? "";
  }

  function instagramCaptionSelection(container, compactText) {
    const author = instagramAuthor(container, { compactText }).toLocaleLowerCase();
    const candidates = [...new Set([
      ...(container.matches?.('span[dir="auto"]') ? [container] : []),
      ...(container.querySelectorAll?.('span[dir="auto"]') ?? []),
    ])]
      .map((element) => ({
        element,
        text: instagramCaptionText(element, compactText),
      }))
      .filter(({ element, text }) => text &&
        instagramPrimaryCaptionElement(container, element) &&
        !element.closest?.("a,time") &&
        !element.closest?.('[role="button"]') &&
        text.toLocaleLowerCase() !== author &&
        !isInstagramInterfaceLabel(text));
    candidates.sort((left, right) => right.text.length - left.text.length);
    return candidates[0] ?? null;
  }

  function instagramCaptionText(element, compactText) {
    let text = compactText(element.innerText || element.textContent);
    const label = globalThis.AkuCapturePrimitives?.expansionLabel;
    const controls = [...(element.querySelectorAll?.('[role="button"], button') ?? [])]
      .map(control => compactText(control.innerText || control.textContent))
      .filter(value => label?.(value, "more") || label?.(value, "less"));
    for (const value of controls) if (text.toLowerCase().endsWith(value.toLowerCase())) {
      text = text.slice(0, -value.length).trim();
    }
    return text;
  }

  function instagramPrimaryCaptionElement(container, element) {
    const article = container.closest?.('article, [role="article"]');
    const owner = element.closest?.('article, [role="article"]');
    if (owner && owner !== article && owner !== container) return false;
    const comment = element.closest?.('[data-comment-id], [data-commentid], [data-testid*="comment" i]');
    return !comment || !container.contains?.(comment);
  }

  function instagramExpansionOwner(container) {
    return instagramCandidateIdFromContainer(container);
  }

  function instagramExpansionRoot(container, direction = "more") {
    const label = globalThis.AkuCapturePrimitives?.expansionLabel;
    if (typeof label !== "function") return null;
    for (const root of instagramCaptionRoots(container)) {
      const controls = [...(root.querySelectorAll?.('[role="button"], button') ?? [])]
        .filter(control => label(control.innerText || control.textContent, direction));
      if (controls.length > 1) return null;
      if (controls.length === 1 && !controls[0].closest?.('a[href], time')) return root;
    }
    return null;
  }

  function instagramCollapseDetected(container) {
    const label = globalThis.AkuCapturePrimitives?.expansionLabel;
    return typeof label === "function" && instagramCaptionRoots(container).some(root =>
      [...(root.querySelectorAll?.('[role="button"], button') ?? [])]
        .some(control => label(control.innerText || control.textContent, "more")));
  }

  function instagramCaptionRoots(container) {
    if (!container || container.isConnected === false) return [];
    const compactText = value => String(value ?? "").replace(/\s+/g, " ").trim();
    const primary = instagramCaptionSelection(container, compactText);
    if (!primary) return [];
    // Expansion is confined to the selected primary caption and its smallest
    // text-equivalent wrapper, never the article or a neighboring comment/post.
    const article = container.closest?.('article, [role="article"]');
    const captionArticle = primary.element.closest?.('article, [role="article"]');
    if (captionArticle && captionArticle !== article && captionArticle !== container) return [];
    const roots = [];
    for (let root = primary.element; root && root !== container; root = root.parentElement) {
      const comment = root.closest?.('[data-comment-id], [data-commentid], [data-testid*="comment" i]');
      if (comment && container.contains?.(comment)) return [];
      if (instagramCaptionText(root, compactText) !== primary.text) break;
      roots.push(root);
    }
    return roots;
  }

  function instagramMediaRoots(container, { excludeRoot, uniqueElements }) {
    const roots = uniqueElements([
      ...(container.querySelectorAll?.("video") ?? []),
      ...(container.querySelectorAll?.('img:not([alt*="profile picture" i])') ?? []),
    ]).filter((root) => !excludeRoot?.contains?.(root)).filter((root) => {
      const rect = root.getBoundingClientRect?.() ?? {};
      const width = rect.width || root.naturalWidth || root.videoWidth || 0;
      const height = rect.height || root.naturalHeight || root.videoHeight || 0;
      return width >= 180 && height >= 90;
    });
    return roots.map((root) => ({ root, kind: root.tagName === "VIDEO" ? "video" : "image" }));
  }

  function instagramEngagement(container, compactText) {
    const result = {};
    let activeKind = null;
    for (const control of container.querySelectorAll?.('[role="button"], button') ?? []) {
      const label = compactText(
        control.getAttribute?.("aria-label") ||
        control.querySelector?.("svg[aria-label]")?.getAttribute?.("aria-label") ||
        control.innerText,
      );
      if (/^(?:like|unlike)$/i.test(label)) {
        activeKind = "like";
        continue;
      }
      if (/^comment$/i.test(label)) {
        activeKind = "comment";
        continue;
      }
      if (/^(?:share|send|save|more options)$/i.test(label)) {
        activeKind = null;
        continue;
      }
      const count = label.match(/^[\d,.]+(?:[KMB])?$/i)?.[0];
      if (activeKind && count && !result[activeKind]) {
        result[activeKind] = count;
        activeKind = null;
      }
    }
    return result;
  }
})();
