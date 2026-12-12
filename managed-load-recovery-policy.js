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

export function shouldRecoverManagedLoad({
  source,
  error,
  attempt,
  opened,
  reset,
  policy,
}) {
  return typeof source === "string" && source.length > 0 && shouldRecoverManagedSurface({
    error,
    attempt,
    opened,
    reset,
    policy,
  });
}

export function managedSurfaceReleaseAllowsRecreate(outcome) {
  if (outcome?.released === true) return true;
  return outcome?.reason === "surface_already_closed" ||
    outcome?.mode === "source_surface_already_closed";
}
