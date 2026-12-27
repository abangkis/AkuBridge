export const MANAGED_LOAD_RECOVERY_RECREATE_ONCE = "recreate_managed_once";
export const MANAGED_READINESS_RECOVERY_ADAPTER_DIRECTED = "adapter_directed";

export function hiddenFeedNeedsRender(readiness) {
  const end = readiness?.pageContext?.end;
  const samples = readiness?.layout?.samples;
  return readiness?.state === "feed_not_visible" && readiness.documentReadyState === "complete" &&
    readiness.feedRootPresent === true && readiness.selectorCandidateCount > 0 &&
    readiness.visibleSelectorCandidateCount === 0 && readiness.windowVisibleSelectorCandidateCount === 0 &&
    end?.route === "feed_variant" && end.documentNavigation?.route === "feed" &&
    end.documentNavigation.httpStatus === 200 && !end.notice &&
    Array.isArray(samples) && samples.length > 0 &&
    samples.every(sample => sample?.layoutAncestors?.suppressed?.reason === "display_none");
}

// Only a complete, idle feed with no visible controls or text can be
// considered stalled. Compare bounded diagnostic counts, never post content.
export function suppressedLinkedInSignature(readiness) {
  const page = readiness?.pageContext?.end;
  const viewport = page?.viewport;
  const counts = viewport?.counts;
  const layout = readiness?.layout;
  if (!hiddenFeedNeedsRender(readiness) || readiness.loadingIndicator !== false ||
      readiness.availability || readiness.recoveryHint || readiness.visibleStructuralCandidateCount !== 0 ||
      page.complete !== true || page.visibleCandidates !== 0 || viewport?.truncated !== false ||
      counts?.buttons !== 0 || counts.links !== 0 || counts.frames !== 0 ||
      counts.progress !== 0 || counts.text !== 0 || layout.complete !== true ||
      layout.candidateCount !== readiness.selectorCandidateCount ||
      layout.samples.some(sample => sample.busy !== false || sample.visible !== false)) return null;
  return JSON.stringify([
    readiness.selectorCandidateCount, readiness.structuralCandidateCount,
    readiness.actionAnchoredCandidateCount, readiness.semanticSelectorCandidateCount,
    viewport.checked, counts.media, page.centerColumn,
    layout.samples.map(sample => [sample.childElementCount, sample.layoutAncestors.suppressed.depth]),
  ]);
}

// The original 1.5 s gate still handles late or less conclusive redirects.
// An earlier move requires a fresh run of matching, fully idle samples.
export function linkedInMoveProbe() {
  let previous, since, signature;
  let samples = 0;
  return (sample, elapsed) => {
    const reading = { ...sample, pageContext: { end: sample.pageSample } };
    const current = reading.layout?.samples?.length === reading.selectorCandidateCount
      ? suppressedLinkedInSignature(reading) : null;
    if (!current || current !== signature || elapsed < previous || elapsed - previous > 500) {
      since = elapsed;
      samples = 0;
    }
    signature = current;
    previous = elapsed;
    if (current) samples++;
    const stableMs = elapsed - since;
    if (elapsed >= 1_500 && hiddenFeedNeedsRender(reading)) {
      return { trigger: "standard", samples, stableMs };
    }
    if (elapsed >= 750 && samples >= 3 && stableMs >= 500) {
      return { trigger: "stable_hidden", samples, stableMs };
    }
    return null;
  };
}

// A single sign of progress or missing evidence restores the ordinary timeout.
// Budget starts at the first readiness wait, stability starts after the move.
export function linkedInStallProbe(before, startedAt, allowEarlyLayout = false) {
  const signature = suppressedLinkedInSignature(before);
  if (!signature) return null;
  // Only a fully sampled feed can request the earlier, pinned resize check.
  let earlyLayout = allowEarlyLayout && before.layout.samples.length === before.selectorCandidateCount;
  let stableSince, previous, samples = 0;
  let tracking = true;
  return (current, now) => {
    if (!tracking) return null;
    const reading = { ...current, pageContext: { end: current.pageSample } };
    if (suppressedLinkedInSignature(reading) !== signature) {
      tracking = false;
      return null;
    }
    if (previous !== undefined && (now - previous > 500 || now < previous)) earlyLayout = false;
    if (previous === undefined || now - previous > 1_000 || now < previous) {
      stableSince = now;
      samples = 0;
    }
    previous = now;
    samples++;
    const stableMs = now - stableSince;
    if (earlyLayout && samples >= 5 && stableMs >= 1_500) {
      return { reason: "persistent_hidden_feed", stableMs, samples, earlyLayout: true };
    }
    if (samples < 3 || stableMs < 3_000 || now - startedAt < 7_000) return null;
    return { reason: "persistent_hidden_feed", stableMs, samples };
  };
}

export function shouldRecoverManagedSurface({
  error,
  attempt,
  opened,
  reset,
  policy,
}) {
  if (attempt !== 0) return false;
  const managedLoad = typeof policy === "string" ? policy : policy?.managedLoad;
  if (error?.code === "tab_load_timeout") {
    return (opened === true || reset === true) &&
      managedLoad === MANAGED_LOAD_RECOVERY_RECREATE_ONCE;
  }
  const recovery = error?.details?.readiness?.recoveryHint;
  return error?.code === "source_readiness_failed" &&
    policy?.managedReadiness === MANAGED_READINESS_RECOVERY_ADAPTER_DIRECTED &&
    recovery?.action === "recreate_managed_surface" &&
    recovery?.maxAttempts === 1;
}

export function managedSurfaceReleaseAllowsRecreate(outcome) {
  if (outcome?.released === true) return true;
  return outcome?.reason === "surface_already_closed" ||
    outcome?.mode === "source_surface_already_closed";
}
