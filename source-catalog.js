import "./source-feed-routes.js";
import { X_DOM_SHADOW_SCRIPTS, INSTAGRAM_DOM_SHADOW_SCRIPTS, LINKEDIN_DOM_SHADOW_SCRIPTS, DIAGNOSTIC_SCRIPTS, X_REPLY_DIAGNOSTIC_SCRIPT, LINKEDIN_RECOVERY_DIAGNOSTIC_SCRIPT, INSTAGRAM_NOTIFICATION_SCRIPT, ANCHOR_GEOMETRY_SCRIPT } from "./source-access-policy.js";

const { routes: feedRoutes } = globalThis.AkuSourceFeedRoutes;
const SOURCE_DEFINITIONS = Object.freeze([
  Object.freeze({
    id: "x",
    displayName: "X",
    adapterVersion: "x-dom-v26",
    adapterScript: "adapters/x-adapter.js",
    supportScripts: Object.freeze([X_REPLY_DIAGNOSTIC_SCRIPT, "x-media-evidence-runtime.js", ...X_DOM_SHADOW_SCRIPTS]),
    ...feedRoutes.x,
    matchPatterns: Object.freeze(["https://x.com/*"]),
    nativePostPath: /\/status\//,
    navigation: Object.freeze({ readinessMode: "tab_complete_or_source_ready" }),
    requiresVisualHydration: true,
    mediaEvidenceAdapterVersion: "x-response-evidence-v2",
    structuredMediaCollector: "x_response",
    structuredMediaPayloadField: "xStructuredMediaEvidence",
    hydration: Object.freeze({ defaultTimeoutMs: 12_000, minTimeoutMs: 7_000, maxTimeoutMs: 17_000 }),
    readiness: Object.freeze({ initialTimeoutMs: 12_000, activateWhenBackground: true, revealCandidate: true }),
    captureRecovery: Object.freeze({
      managedLoad: "recreate_managed_once",
      managedReadiness: "adapter_directed",
    }),
  }),
  Object.freeze({
    id: "linkedin",
    displayName: "LinkedIn",
    adapterVersion: "linkedin-dom-v26",
    adapterScript: "adapters/linkedin-adapter.js",
    supportScripts: Object.freeze(["linkedin-promotion-policy.js", "linkedin-permalink-policy.js", "linkedin-timestamp-policy.js", "linkedin-continuation.js", "adapters/linkedin-embed-video.js", LINKEDIN_RECOVERY_DIAGNOSTIC_SCRIPT, ANCHOR_GEOMETRY_SCRIPT, ...LINKEDIN_DOM_SHADOW_SCRIPTS]),
    ...feedRoutes.linkedin,
    matchPatterns: Object.freeze(["https://www.linkedin.com/*"]),
    nativePostPath: /\/(?:posts\/|feed\/update\/)/,
    mediaEvidenceAdapterVersion: "linkedin-main-world-video-v1",
    structuredMediaCollector: "linkedin_main_world",
    structuredMediaPayloadField: "linkedinStructuredMediaEvidence",
    hydration: Object.freeze({ defaultTimeoutMs: 18_000, minTimeoutMs: 13_000, maxTimeoutMs: 23_000 }),
    readiness: Object.freeze({ initialTimeoutMs: 3_000, retryAfterActivationMs: 15_000 }),
    captureReuse: Object.freeze({ readyAdaptiveRedirect: true }),
    captureRecovery: Object.freeze({
      managedLoad: "recreate_managed_once",
      hiddenFeed: "move_isolated_once",
      hiddenFeedReplacement: false,
    }),
  }),
  Object.freeze({
    id: "facebook",
    displayName: "Facebook",
    adapterVersion: "facebook-dom-v19",
    adapterScript: "adapters/facebook-adapter.js",
    supportScripts: Object.freeze([]),
    ...feedRoutes.facebook,
    matchPatterns: Object.freeze(["https://www.facebook.com/*", "https://facebook.com/*"]),
    nativePostPath: /\/(?:posts\/|permalink\/|story\.php|photo|videos\/|reel\/)/,
    mediaEvidenceAdapterVersion: "facebook-structured-video-v1",
    structuredMediaCollector: "facebook_structured",
    structuredMediaPayloadField: "facebookStructuredMediaEvidence",
    hydration: Object.freeze({ defaultTimeoutMs: 25_000, minTimeoutMs: 20_000, maxTimeoutMs: 30_000 }),
    readiness: Object.freeze({ initialTimeoutMs: 25_000 }),
    captureRecovery: Object.freeze({
      emptyObservation: "reload_managed_once_if_unready",
      managedLoad: "recreate_managed_once",
    }),
  }),
  Object.freeze({
    id: "instagram",
    displayName: "Instagram",
    adapterVersion: "instagram-dom-v9",
    adapterScript: "adapters/instagram-adapter.js",
    supportScripts: Object.freeze([INSTAGRAM_NOTIFICATION_SCRIPT, ...INSTAGRAM_DOM_SHADOW_SCRIPTS]),
    ...feedRoutes.instagram,
    matchPatterns: Object.freeze(["https://www.instagram.com/*", "https://instagram.com/*"]),
    nativePostPath: /^\/(?:p|reel|tv)\/[A-Za-z0-9_-]+\/?$/,
    navigation: Object.freeze({ readinessMode: "tab_complete_or_source_ready" }),
    mediaEvidenceAdapterVersion: "instagram-structured-carousel-v2",
    structuredMediaCollector: "instagram_structured",
    structuredMediaPayloadField: "instagramStructuredMediaEvidence",
    hydration: Object.freeze({ defaultTimeoutMs: 15_000, minTimeoutMs: 10_000, maxTimeoutMs: 20_000 }),
    readiness: Object.freeze({ initialTimeoutMs: 15_000, activateWhenBackground: true }),
    captureReuse: Object.freeze({ readyInactiveCanonicalTab: true }),
    captureFallback: Object.freeze({ emptyShell: "instagram_structured_feed_v1", emptyVideoTarget: true }),
    captureRecovery: Object.freeze({
      hiddenFeed: "move_isolated_once",
      hiddenShellMs: 1_500,
      hiddenAfterMoveMs: 7_000,
      managedLoad: "recreate_managed_once",
      managedReadiness: "adapter_directed",
    }),
  }),
]);

export function sourceDefinitions() {
  return [...SOURCE_DEFINITIONS];
}

export function sourceDefinition(source) {
  return SOURCE_DEFINITIONS.find((definition) => definition.id === source) ?? null;
}

export function sourceIds() {
  return SOURCE_DEFINITIONS.map((definition) => definition.id);
}

export function sourceAdapterVersions() {
  return Object.fromEntries(SOURCE_DEFINITIONS.map((definition) => [definition.id, definition.adapterVersion]));
}

export function mediaEvidenceAdapterVersions() {
  return Object.fromEntries(SOURCE_DEFINITIONS.flatMap((definition) =>
    definition.mediaEvidenceAdapterVersion
      ? [[definition.id, definition.mediaEvidenceAdapterVersion]]
      : [],
  ));
}

export function sourceAdapterScripts() {
  return SOURCE_DEFINITIONS.map((definition) => definition.adapterScript);
}

export function sourceRuntimeScripts() {
  return [...new Set(["capture-primitives.js", ...DIAGNOSTIC_SCRIPTS, ...SOURCE_DEFINITIONS.flatMap((definition) => [
    ...(definition.supportScripts ?? []),
    definition.adapterScript,
  ])])];
}

export function sourceRequiresVisualHydration(source) {
  return sourceDefinition(source)?.requiresVisualHydration === true;
}

export function sourceHydrationTimeout(source, requestedTimeoutMs) {
  const policy = sourceDefinition(source)?.hydration;
  if (!policy) return 12_000;
  const requested = Number(requestedTimeoutMs);
  if (!Number.isFinite(requested)) return policy.defaultTimeoutMs;
  const rounded = Math.round(requested / 1_000) * 1_000;
  return Math.min(policy.maxTimeoutMs, Math.max(policy.minTimeoutMs, rounded));
}

export function sourceMatchPatterns() {
  return [...new Set(SOURCE_DEFINITIONS.flatMap((definition) => definition.matchPatterns))];
}

export function matchPatternsFor(source) {
  return [...(sourceDefinition(source)?.matchPatterns ?? [])];
}

export function expectedFeedUrlFor(source) {
  return sourceDefinition(source)?.feedUrl ?? null;
}

export function sourceForUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return null;
    return SOURCE_DEFINITIONS.find((definition) => definition.hostnames.includes(url.hostname))?.id ?? null;
  } catch {
    return null;
  }
}

export function isCanonicalFeed(rawUrl, source) {
  const definition = sourceDefinition(source);
  if (!definition || !rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:" &&
      definition.hostnames.includes(url.hostname) &&
      definition.canonicalFeedPath.test(url.pathname);
  } catch {
    return false;
  }
}

export function isManagedFeedNavigation(rawUrl, source) {
  if (isCanonicalFeed(rawUrl, source)) return true;
  const definition = sourceDefinition(source);
  if (!definition?.managedFeedRedirectPath || !rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:" &&
      definition.hostnames.includes(url.hostname) &&
      definition.managedFeedRedirectPath.test(url.pathname);
  } catch {
    return false;
  }
}

export function isNativePostUrl(rawUrl, source) {
  const definition = sourceDefinition(source);
  if (!definition || !rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:" &&
      definition.hostnames.includes(url.hostname) &&
      definition.nativePostPath.test(url.pathname);
  } catch {
    return false;
  }
}
