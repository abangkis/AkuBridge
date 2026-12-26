export function observationEvidenceBlockCount(observation) {
  return (observation?.snapshots ?? []).reduce(
    (total, snapshot) => total + (Array.isArray(snapshot?.blocks) ? snapshot.blocks.length : 0),
    0,
  );
}

// The transport carries a single frame per command. Only the adapter decides
// whether its observed frontier is worth continuing.
export function adapterDeliveryFrame(payload, observation, elapsedMs, nowMs) {
  const grant = payload.adapterGrant;
  const delivery = payload.adapterDelivery;
  const stream = delivery?.final === false && Number.isSafeInteger(delivery.remainingKeys) &&
    Number.isSafeInteger(delivery.expiresAtMs) && (delivery.seq === 1 ||
      (delivery.stream === true && delivery.seq === payload.acquisitionRound));
  if ((payload.source !== "linkedin" && !(["x", "instagram"].includes(payload.source) && stream)) ||
      grant?.source !== payload.source || grant.version !== 2 ||
      typeof grant.grantId !== "string" || !grant.grantId ||
      !Number.isSafeInteger(delivery?.seq) || delivery.seq < 1 ||
      (!stream && (delivery.seq > 2 || delivery.stream === true || (delivery.seq === 2 && !delivery.final))) ||
      ![elapsedMs, delivery.usedMs, delivery.usedKeys, grant.browserMs, grant.maxKeys, grant.deadlineMs]
        .every(value => Number.isSafeInteger(value) && value >= 0)) return null;

  const browserMs = delivery.usedMs + elapsedMs;
  const { frontier, performedScrolls } = observation.coverage ?? {};
  const prior = new Set(delivery.priorIdentities ?? []);
  const keys = new Set((observation.snapshots ?? []).flatMap(snapshot =>
    (snapshot.blocks ?? []).map(block => block.platformId || block.permalink || block.evidenceKey)
      .filter(key => key && !prior.has(key))));
  const discovered = observation.coverage?.discoveredKeys ?? keys.size;
  const exhausted = observation.coverage?.scrollStopReason === "adapter_exhausted" ||
    nowMs >= delivery.expiresAtMs || nowMs >= grant.deadlineMs || browserMs >= grant.browserMs ||
    delivery.usedKeys + discovered >= grant.maxKeys;
  const productive = payload.source === "linkedin" || (observation.coverage?.captureQuality?.verdict === "complete" &&
    (payload.source !== "instagram" || (observation.coverage.captureMethod === "native_dom" && frontier?.continuationReady === true)) &&
    observation.coverage.scrollStopReason === "budget_exhausted" &&
    (frontier?.newCandidateCount > 0 || (payload.source === "x" && stream && frontier?.unseenAhead === true)) &&
    (delivery.seq === 1 || observation.coverage.continuationAnchorMatched === true));
  const progress = productive && discovered > 0 && performedScrolls > 0 && frontier?.hasMoreCandidateSignal === true &&
    frontier.continuationReady !== false && Array.isArray(frontier.anchorKeys) &&
    frontier.anchorKeys.some(key => typeof key === "string" && key.trim());
  const stop = exhausted ? "exhausted" : delivery.final ? "complete" : progress ? "progress" : "no_gain";
  return { version: 2, grantId: grant.grantId, seq: delivery.seq, browserMs, stop, ...(stream ? { stream: true } : {}) };
}

// Each command has its own clock. The frame's browserMs also includes prior deliveries.
export function linkedInCommandTiming(coverage, commandMs) {
  const readinessMs = coverage.sourceReadinessWaitMs;
  const freshnessMs = coverage.sourceFreshness?.waitMs;
  const contentMs = coverage.elapsedMs;
  if (![commandMs, readinessMs, freshnessMs, contentMs].every(ms => Number.isSafeInteger(ms) && ms >= 0)) {
    return { commandMs, otherWorkerMs: null };
  }
  const residual = commandMs - readinessMs - freshnessMs - contentMs;
  return { commandMs, otherWorkerMs: residual >= 0 ? residual : null };
}

export function emptyCaptureDiagnostics(observation) {
  const coverage = observation?.coverage ?? {};
  const latestSnapshot = (observation?.snapshots ?? []).at(-1) ?? {};
  const selectorCandidateCount =
    coverage.sourceSelectorCandidateCount ?? latestSnapshot.selectorCandidateCount ?? 0;
  const visibleSelectorCandidateCount =
    coverage.sourceVisibleSelectorCandidateCount ?? latestSnapshot.visibleContainerCount ?? 0;
  const observedBlockCount = coverage.observedBlockCount ?? 0;
  return {
    source: observation?.source ?? null,
    adapterVersion: coverage.adapterVersion ?? latestSnapshot.adapterVersion ?? null,
    adapterState: coverage.adapterHealth?.state ?? null,
    selectorStrategy: latestSnapshot.selectorStrategy ?? null,
    selectorCounts: coverage.adapterHealth?.selectorCounts ?? latestSnapshot.selectorCounts ?? {},
    selectorCandidateCount,
    visibleSelectorCandidateCount,
    readinessState: coverage.sourceReadinessState ?? null,
    readinessWaitMs: coverage.sourceReadinessWaitMs ?? 0,
    captureVisibilityMode: coverage.captureVisibilityMode ?? null,
    captureSurfaceReason: coverage.captureSurfaceReason ?? null,
    snapshotCount: coverage.snapshotCount ?? observation?.snapshots?.length ?? 0,
    observedBlockCount,
    captureFailureReason: observedBlockCount > 0
      ? null
      : visibleSelectorCandidateCount > 0
        ? "visible_candidates_without_usable_blocks"
        : selectorCandidateCount > 0
          ? "candidates_not_visible_or_not_observed"
          : "no_capture_candidates",
    candidateDiagnostics: latestSnapshot.candidateDiagnostics ?? null,
    ...(coverage.xRecaptureSelection ? { xRecaptureSelection: coverage.xRecaptureSelection } : {}),
    ...(coverage.linkedInRecaptureSelection ? { linkedInRecaptureSelection: coverage.linkedInRecaptureSelection } : {}),
    captureQuality: coverage.captureQuality ?? null,
    structuredFeedFallback: coverage.structuredFeedFallback ?? null,
  };
}
