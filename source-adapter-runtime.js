(() => {
  const runtimeRevision = "source-adapters-v19";
  const directContextLimit = 8;
  const supportedContentFamilies = new Set(["feed_post"]);
  const supportedEvidenceModalities = new Set([
    "text",
    "image",
    "video",
    "attachment",
    "quoted_post",
  ]);
  const supportedReadinessRecoveryActions = new Set([
    "recreate_managed_surface",
  ]);
  const supportedReadinessInPageActions = new Set([
    "align_first_candidate",
    "reset_feed_top",
  ]);

  const adapters = new Map();

  function positiveMediaDimension(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.min(8_192, Math.round(number)) : 0;
  }

  // Structured evidence has stricter transport rules than ordinary DOM media.
  // The adapter still has to verify the host, path and ownership.
  function parseStructuredMediaURL(value) {
    if (typeof value !== "string") return null;
    let url;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    url.hash = "";
    return url;
  }

  function cdnMediaURL(value, kind, hosts, imagePattern) {
    const url = parseStructuredMediaURL(value);
    if (!url || !hosts.some(host => url.hostname === host || url.hostname.endsWith("." + host))) return null;
    if (kind === "video" && /\.mp4$/i.test(url.pathname)) return url.href;
    if (kind === "image" && imagePattern.test(url.pathname)) return url.href;
    return null;
  }

  function ownershipContract(adapter) {
    const { roles, capture } = adapter.ownership ?? {};
    const allowed = ["primary", "asset", "quote", "comment", "repost", "slide"];
    if (!Array.isArray(roles) || !roles.includes("primary") || !roles.includes("asset") ||
        new Set(roles).size !== roles.length || roles.some(role => !allowed.includes(role))) {
      throw new Error(`Invalid evidence ownership roles for ${adapter.source}`);
    }
    if (!["pin", "pin_if_known", "recheck"].includes(capture) ||
        (capture !== "recheck" && (typeof adapter.resolvePostIdentity !== "function" ||
          typeof adapter.mediaAcquisition.createOwnerGuard !== "function"))) {
      throw new Error(`Invalid capture ownership guard for ${adapter.source}`);
    }
    const supported = Object.freeze([...roles]);
    // Evidence stays local. A card without a stable ID cannot prove an asset binding.
    function assess({ role, postId, assetId, expectedPostId, provenance, rejected = false }) {
      const key = value => typeof value === "string" && value.trim() ? value.trim() : null;
      const owner = key(postId);
      const asset = key(assetId);
      const origin = key(provenance);
      const decision = (status, reason) => Object.freeze({
        source: adapter.source, role, postId: owner, provenance: origin, status, reason,
        assetId: status === "verified" ? asset : null,
      });
      if (rejected || !supported.includes(role)) return decision("rejected", "owner_excluded");
      if (owner && expectedPostId && owner !== expectedPostId) return decision("conflicting", "owner_changed");
      if (!owner || !origin) return decision("missing", "unverified_owner");
      if ((role === "asset" || role === "slide") && !asset) return decision("missing", "asset_unverified");
      return decision("verified", null);
    }
    // Match one primary slot at most once. A known slide cannot be replaced
    // on poster evidence alone. Only a complete list can establish a new order.
    function mediaPairs(primary, incoming, xMatch) {
      const owned = adapter.ownership.pairMedia?.(primary, incoming);
      if (owned) return owned;
      const poster = item => {
        try {
          const url = new URL(item.posterUrl || item.url);
          url.hash = "";
          url.searchParams.sort();
          return url.href;
        } catch { return null; }
      };
      const matches = (left, right) => {
        if (adapter.source === "x") return Boolean(xMatch?.(left, right));
        if (left.videoBinding) return left.videoBinding === right.videoBinding;
        const key = poster(left);
        return Boolean(key && key === poster(right));
      };
      const available = new Set(primary);
      const pairs = [];
      for (const item of incoming) {
        if (pairs.some(([, other]) => matches(other, item) && matches(item, other))) continue;
        const match = primary.find(value => available.has(value) && matches(value, item));
        available.delete(match);
        pairs.push([match, item]);
      }
      if (available.size && pairs.every(([match]) => match)) {
        const updates = new Map(pairs);
        return primary.map(item => [item, updates.get(item)]);
      }
      for (const item of available) pairs.push([item, undefined]);
      return pairs;
    }
    return Object.freeze({ roles: supported, capture, assess, mediaPairs });
  }

  function register(adapter) {
    if (!adapter?.source || typeof adapter.source !== "string") {
      throw new Error("AkuBridge source adapter requires a source id.");
    }
    if (adapters.has(adapter.source)) {
      throw new Error(`AkuBridge source adapter already registered: ${adapter.source}.`);
    }
    for (const method of ["matchesPage", "discoverCandidates", "findAuthor", "extractSemantics"]) {
      if (typeof adapter[method] !== "function") {
        throw new Error(`AkuBridge ${adapter.source} adapter is missing ${method}().`);
      }
    }
    if (typeof adapter.qualityProfile !== "string" || !adapter.qualityProfile) {
      throw new Error(`AkuBridge ${adapter.source} adapter requires a quality profile.`);
    }
    if (!adapter.evidenceProfile || typeof adapter.evidenceProfile !== "object") {
      throw new Error(`AkuBridge ${adapter.source} adapter requires an evidence profile.`);
    }
    if (!supportedContentFamilies.has(adapter.evidenceProfile.contentFamily)) {
      throw new Error(`AkuBridge ${adapter.source} adapter has an unsupported content family.`);
    }
    if (!Array.isArray(adapter.evidenceProfile.modalities) ||
        adapter.evidenceProfile.modalities.length === 0 ||
        adapter.evidenceProfile.modalities.some((value) => !supportedEvidenceModalities.has(value))) {
      throw new Error(`AkuBridge ${adapter.source} adapter has invalid evidence modalities.`);
    }
    if (!adapter.qualitySelectors || typeof adapter.qualitySelectors !== "object") {
      throw new Error(`AkuBridge ${adapter.source} adapter requires quality selectors.`);
    }
    if (!adapter.freshness || typeof adapter.freshness !== "object") {
      throw new Error(`AkuBridge ${adapter.source} adapter requires a freshness strategy.`);
    }
    if (typeof adapter.freshness.pendingContentPattern?.test !== "function") {
      throw new Error(`AkuBridge ${adapter.source} adapter requires a pending-content pattern.`);
    }
    if (typeof adapter.freshness.version !== "string" || !adapter.freshness.version) {
      throw new Error(`AkuBridge ${adapter.source} adapter requires a freshness version.`);
    }
    if (adapter.freshness.revealSupported === true &&
        (!Number.isInteger(adapter.freshness.revealObservationMs) ||
          adapter.freshness.revealObservationMs < 500)) {
      throw new Error(
        `AkuBridge ${adapter.source} adapter requires a bounded reveal observation window.`,
      );
    }
    // Identity is also used for DOM ownership and media checks without a freshness action.
    const identity = adapter.feedIdentity;
    if (identity !== undefined && (typeof identity?.matchesFeedURL !== "function" ||
        typeof identity?.primaryIdentity !== "function")) {
      throw new Error(`AkuBridge ${adapter.source} adapter requires feed route and identity methods.`);
    }
    const verification = adapter.freshness.verification;
    if (verification !== undefined &&
        (!verification || typeof verification.enabled !== "boolean")) {
      throw new Error(`AkuBridge ${adapter.source} adapter has an invalid freshness verification policy.`);
    }
    if (verification?.enabled === true &&
        ((adapter.freshness.revealSupported !== true && verification.mode !== "settled_current") ||
          (verification.mode !== undefined && !["settled_current", "reveal"].includes(verification.mode)) ||
          (verification.mode === "settled_current" &&
            (!Number.isInteger(adapter.freshness.wakeObservationMs) || adapter.freshness.wakeObservationMs < 500 || adapter.freshness.wakeObservationMs > 4_000)) ||
          typeof verification.version !== "string" || !verification.version ||
          !identity)) {
      throw new Error(`AkuBridge ${adapter.source} adapter requires a valid freshness verification policy and feed identity.`);
    }
    if (!adapter.mediaAcquisition || typeof adapter.mediaAcquisition !== "object") {
      throw new Error(`AkuBridge ${adapter.source} adapter requires a media-acquisition strategy.`);
    }
    if (!Array.isArray(adapter.mediaHosts) || adapter.mediaHosts.length === 0 ||
        adapter.mediaHosts.some((host) => typeof host !== "string" || !host)) {
      throw new Error(`AkuBridge ${adapter.source} adapter requires bounded media hosts.`);
    }
    if (typeof adapter.mediaAcquisition.version !== "string" || !adapter.mediaAcquisition.version) {
      throw new Error(`AkuBridge ${adapter.source} adapter requires a media-acquisition version.`);
    }
    if (typeof adapter.mediaAcquisition.detectExpectedKinds !== "function") {
      throw new Error(`AkuBridge ${adapter.source} adapter requires media-kind detection.`);
    }
    if (adapter.mediaAcquisition.observeEvidence !== undefined &&
        typeof adapter.mediaAcquisition.observeEvidence !== "function") {
      throw new Error(`AkuBridge ${adapter.source} adapter has an invalid media evidence observer.`);
    }
    if (typeof adapter.mediaAcquisition.extractCandidates !== "function") {
      throw new Error(`AkuBridge ${adapter.source} adapter requires media acquisition extraction.`);
    }
    const scrollStepMultiplier = adapter.captureTuning?.scrollStepMultiplier;
    if (scrollStepMultiplier !== undefined &&
        (!Number.isFinite(scrollStepMultiplier) || scrollStepMultiplier < 1 || scrollStepMultiplier > 2)) {
      throw new Error(
        `AkuBridge ${adapter.source} adapter scroll-step multiplier must be between 1 and 2.`,
      );
    }
    const scrollStrategy = adapter.captureTuning?.scrollStrategy;
    if (scrollStrategy !== undefined && !["viewport", "next_candidate"].includes(scrollStrategy)) {
      throw new Error(
        `AkuBridge ${adapter.source} adapter has an unsupported scroll strategy.`,
      );
    }
    if (adapter.assessReadiness !== undefined && typeof adapter.assessReadiness !== "function") {
      throw new Error(`AkuBridge ${adapter.source} adapter readiness assessment must be a function.`);
    }
    if (adapter.extractReplyContext !== undefined && typeof adapter.extractReplyContext !== "function") {
      throw new Error(`AkuBridge ${adapter.source} adapter has an invalid reply extractor.`);
    }
    if (adapter.nextCaptureStep !== undefined && typeof adapter.nextCaptureStep !== "function") {
      throw new Error(`Invalid capture strategy for ${adapter.source}`);
    }
    const registered = { ...adapter };
    if (adapter.ownership !== undefined) registered.ownership = ownershipContract(adapter);
    if (adapter.extractReplyContext) {
      // extractReplyContext(container, context) returns null or
      // { provenance, capturedAt?, observedText?, target: { kind: "post",
      //   id?, permalink?, availability, author?, text?, hasMedia? } }.
      // The target must identify the immediate native parent within this source.
      registered.extractDirectContext = function (container, context) {
        const relations = adapter.extractDirectContext?.call(this, container, context) ?? [];
        if (!Array.isArray(relations)) throw new Error("Invalid direct context result");
        const reply = adapter.extractReplyContext.call(this, container, context);
        if (reply == null) return relations;
        if (reply.target?.kind !== "post") throw new Error("Reply context requires a post target");
        return [...relations.slice(0, directContextLimit - 1), { ...reply, kind: "replies_to" }];
      };
    }
    adapters.set(adapter.source, Object.freeze(registered));
  }

  function get(source) {
    const adapter = adapters.get(source);
    if (!adapter) throw new Error(`AkuBridge has no loaded source adapter for ${source}.`);
    return adapter;
  }

  function capabilities() {
    return [...adapters.values()].map((adapter) => ({
      source: adapter.source,
      version: adapter.version,
      qualityProfile: adapter.qualityProfile,
      contentFamily: adapter.evidenceProfile.contentFamily,
      evidenceModalities: [...adapter.evidenceProfile.modalities],
      freshnessVersion: adapter.freshness.version,
      mediaAcquisitionVersion: adapter.mediaAcquisition.version,
      scrollStepMultiplier: adapter.captureTuning?.scrollStepMultiplier ?? 1,
      scrollStrategy: adapter.captureTuning?.scrollStrategy ?? "viewport",
      actions: [
        "probe_readiness",
        ...(typeof adapter.assessReadiness === "function" ? ["diagnose_readiness"] : []),
        ...(typeof adapter.availability === "function" ? ["report_source_availability"] : []),
        "probe_freshness",
        ...(adapter.freshness.revealSupported ? ["reveal_pending_content"] : []),
        "collect_visible",
        "detect_pending_content",
        "report_adapter_health",
        "report_capture_quality",
        "acquire_missing_media",
        "extract_source_semantics",
        "extract_origin_signals",
        "report_frontier",
        "report_source_events",
      ],
    }));
  }

  function assessReadiness(source, context) {
    const adapter = get(source);
    if (typeof adapter.assessReadiness !== "function") return null;
    const assessment = adapter.assessReadiness(Object.freeze({ ...context }));
    if (!assessment || typeof assessment !== "object") {
      throw new Error(`AkuBridge ${source} adapter returned an invalid readiness assessment.`);
    }
    const state = String(assessment.state ?? context?.state ?? "").trim().slice(0, 80);
    const diagnosis = String(assessment.diagnosis ?? "").trim().slice(0, 120);
    if (!state || !diagnosis) {
      throw new Error(`AkuBridge ${source} adapter readiness assessment requires state and diagnosis.`);
    }
    let recovery = null;
    if (assessment.recovery !== undefined && assessment.recovery !== null) {
      const action = String(assessment.recovery.action ?? "").trim();
      const inPageAction = String(assessment.recovery.inPageAction ?? "").trim();
      const reason = String(assessment.recovery.reason ?? diagnosis).trim().slice(0, 120);
      const maxAttempts = Number(assessment.recovery.maxAttempts ?? 0);
      if (!supportedReadinessRecoveryActions.has(action) || !reason || maxAttempts !== 1) {
        throw new Error(`AkuBridge ${source} adapter returned an invalid readiness recovery hint.`);
      }
      if (inPageAction && (
        !supportedReadinessInPageActions.has(inPageAction) ||
        typeof adapter.recoverReadiness !== "function"
      )) {
        throw new Error(`AkuBridge ${source} adapter returned an invalid in-page readiness recovery hint.`);
      }
      recovery = Object.freeze({
        action,
        ...(inPageAction ? { inPageAction } : {}),
        reason,
        maxAttempts,
      });
    }
    return Object.freeze({ state, diagnosis, recovery });
  }

  function extractOriginSignals(container, contract = {}) {
    const source = String(contract.source ?? "").trim().slice(0, 40);
    const definitions = Array.isArray(contract.definitions) ? contract.definitions : [];
    const result = [];
    const seen = new Set();
    for (const definition of definitions) {
      const kind = String(definition?.kind ?? "").trim();
      const scope = String(definition?.scope ?? "").trim();
      if (!["platform_ai_label", "content_credentials"].includes(kind) ||
          !["social_post", "attached_media", "author_account"].includes(scope)) {
        continue;
      }
      const labels = new Map((definition.labels ?? []).map((label) => {
        const bounded = String(label ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
        return [bounded.toLocaleLowerCase(), bounded];
      }).filter(([label]) => label));
      if (!labels.size) continue;
      const selector = definition.selector || '[aria-label],[title],[role="button"],button,a';
      for (const element of container?.querySelectorAll?.(selector) ?? []) {
        const candidates = definition.readLabels?.(element) ?? [
          element.getAttribute?.("aria-label"),
          element.getAttribute?.("title"),
          element.innerText,
          element.textContent,
        ];
        for (const candidate of candidates) {
          const normalized = String(candidate ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
          const label = labels.get(normalized.toLocaleLowerCase());
          if (!label) continue;
          const key = `${kind}\u0000${scope}\u0000${label.toLocaleLowerCase()}`;
          if (seen.has(key)) break;
          seen.add(key);
          result.push(Object.freeze({
            kind,
            scope,
            authority: "platform",
            label,
            source,
          }));
          break;
        }
      }
    }
    return result.slice(0, 8);
  }

  globalThis.AkuSourceAdapters = Object.freeze({
    runtimeRevision,
    positiveMediaDimension,
    parseStructuredMediaURL,
    cdnMediaURL,
    register,
    get,
    capabilities,
    assessReadiness,
    extractOriginSignals,
  });
})();
