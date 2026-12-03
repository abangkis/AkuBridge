import { AKU_BROWSER_TAB_BRIDGE_FILES } from "../extension-install-recovery-policy.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  bridgeCapabilitiesForProtocol,
  createBridgeCapabilities,
} from "../bridge-capabilities.js";
import {
  registeredScriptsForSources,
} from "../source-access-policy.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("AkuBridge has a narrow read-only permission contract", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(projectRoot, "manifest.json"), "utf8"),
  );
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"),
  );
  assert.equal(manifest.version_name, packageJson.version);
  assert.equal(manifest.version, "0.9.22.0");
  assert.equal(manifest.version_name, "0.9.22");
  assert.equal(manifest.name, "AkuBrowser");
  const publicKey = Buffer.from(manifest.key, "base64");
  assert.equal(publicKey.toString("base64"), manifest.key);
  assert.equal(publicKey.length, 294);
  const digest = createHash("sha256").update(publicKey).digest();
  const extensionId = [...digest.subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)))
    .join("");
  assert.equal(extensionId, "mfeebfabkhmoaepbcdbbeefpobkedfmp");
  assert.deepEqual(manifest.permissions.sort(), [
    "alarms",
    "nativeMessaging",
    "scripting",
    "storage",
  ]);
  assert.deepEqual(manifest.host_permissions.sort(), [
    "http://127.0.0.1:11122/*",
    "http://localhost:11122/*",
  ]);
  assert.deepEqual(manifest.optional_host_permissions.sort(), [
    "https://facebook.com/*",
    "https://instagram.com/*",
    "https://www.facebook.com/*",
    "https://www.instagram.com/*",
    "https://www.linkedin.com/*",
    "https://x.com/*",
  ]);
  const browserRelay = manifest.content_scripts.find((entry) =>
    entry.js?.includes("aku-browser-tab-bridge.js"),
  );
  assert.deepEqual(browserRelay?.matches?.sort(), [
    "http://127.0.0.1:11122/*",
    "http://localhost:11122/*",
  ]);
  assert.deepEqual(browserRelay.js, AKU_BROWSER_TAB_BRIDGE_FILES);
  assert.equal(browserRelay.run_at, "document_start");
  assert.equal(manifest.content_scripts.length, 1);
  assert.equal(manifest.action.default_popup, "popup.html");
  assert.equal(manifest.options_page, undefined);
  const popupHtml = fs.readFileSync(path.join(projectRoot, "popup.html"), "utf8");
  const popupScript = fs.readFileSync(path.join(projectRoot, "popup.js"), "utf8");
  assert.match(popupHtml, /id="open-akubrowser"/);
  assert.doesNotMatch(popupHtml, /id="open-setup"/);
  assert.doesNotMatch(popupHtml, /Setup &amp; source access|Setup & source access/);
  assert.doesNotMatch(popupScript, /chrome\.runtime\.getURL\("setup\.html"\)/);
  assert.match(popupScript, /AKU_BROWSER_LOOPBACK_ORIGIN/);
  assert.match(popupScript, /openTab\(`\$\{AKU_BROWSER_LOOPBACK_ORIGIN\}\/`\)/);

  const source = [
    "capture-primitives.js",
    "service-worker.js",
    "capture-surface-reporting.js",
    "content-script.js",
    "linkedin-promotion-policy.js",
    "linkedin-permalink-policy.js",
    "linkedin-timestamp-policy.js",
    "source-adapter-runtime.js",
    "adapters/x-adapter.js",
    "adapters/linkedin-adapter.js",
    "adapters/facebook-adapter.js",
    "adapters/instagram-adapter.js",
    "split-capture-host.js",
    "aku-browser-tab-bridge.js",
    "x-media-evidence-runtime.js",
    "x-media-evidence-store.js",
    "x-avatar-evidence-store.js",
    "x-response-evidence-adapter.js",
    "x-main-world-media-resolver.js",
  ]
    .map((file) => fs.readFileSync(path.join(projectRoot, file), "utf8"))
    .join("\n");
  for (const forbidden of [
    "chrome.cookies",
    "chrome.history",
    "chrome.debugger",
    "chrome.webRequest",
    "data-testid=\"like\"",
  ]) {
    assert.equal(source.includes(forbidden), false, `${forbidden} must remain absent`);
  }
  assert.equal(source.includes("SIGNAL" + "_GATEWAY"), false);
  assert.equal(source.includes("X-" + "Signal-Bridge"), false);
  assert.doesNotMatch(source, /setup\.html|AKU_BROWSER_OPEN_BRIDGE_SETUP|AKU_BRIDGE_OPEN_SETUP/);
  assert.match(source, /const AKU_BROWSER_ORIGINS = new Set\(/);
  assert.match(source, /new URL\(value\)\.origin/);
  assert.match(source, /const allowedOrigin = window\.location\.origin/);
});

test("AkuBridge checks the bounded native runtime lifecycle without gating capture", () => {
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const nativeClient = fs.readFileSync(
    path.join(projectRoot, "native-runtime-client.js"),
    "utf8",
  );

  assert.match(worker, /chrome\.runtime\.onInstalled\.addListener/);
  assert.match(worker, /chrome\.runtime\.onStartup\.addListener/);
  assert.match(worker, /nativeRuntimeClient\.ensureRuntime/);
  assert.match(worker, /nativeRuntimeClient\.reconcileRuntime/);
  assert.match(worker, /nativeRuntimeClient\.status/);
  assert.match(worker, /scheduleNext:\s*details\.reason !== "install"/);
  assert.match(worker, /checkNow\(plan\.trigger\)/);
  assert.match(worker, /nativeRuntimeScheduler\.scheduleInitial\(\)/);
  assert.doesNotMatch(worker, /chrome\.runtime\.getURL\("setup\.html"\)/);
  assert.doesNotMatch(worker, /AKU_BRIDGE_OPEN_SETUP/);
  assert.doesNotMatch(worker, /chrome\.action\.onClicked/);
  assert.match(nativeClient, /com\.akubrowser\.runtime/);
  assert.match(nativeClient, /runtime\.sendNativeMessage/);
  assert.doesNotMatch(nativeClient, /runtime\.connectNative/);
  assert.doesNotMatch(nativeClient, /(?:command|executablePath|downloadUrl):/);
});

test("legacy setup artifacts are deleted while the source-permission broker remains", () => {
  for (const file of [
    "setup.html",
    "setup.css",
    "setup.js",
    "setup-platform.js",
    "setup-runtime-view.js",
    "setup-runtime-installer.js",
    "setup-runtime-simulation.js",
    "setup-codex-view.js",
    path.join("icons", "setup-favicon.svg"),
    path.join("test", "setup-platform.test.mjs"),
    path.join("test", "setup-runtime-view.test.mjs"),
    path.join("test", "setup-runtime-installer.test.mjs"),
    path.join("test", "setup-runtime-simulation.test.mjs"),
    path.join("test", "setup-codex-view.test.mjs"),
  ]) {
    assert.equal(fs.existsSync(path.join(projectRoot, file)), false, `${file} must be retired`);
  }
  assert.equal(fs.existsSync(path.join(projectRoot, "source-permission.html")), true);
  const verifier = fs.readFileSync(
    path.join(projectRoot, "scripts", "verify-extension-package.mjs"),
    "utf8",
  );
  assert.doesNotMatch(verifier, /options_page|setup\.html|setup-runtime/);
});

test("AkuBridge recognizes the current LinkedIn feed container", () => {
  const contentScript = fs.readFileSync(
    path.join(projectRoot, "content-script.js"),
    "utf8",
  );
  const linkedInAdapter = fs.readFileSync(
    path.join(projectRoot, "adapters", "linkedin-adapter.js"),
    "utf8",
  );
  const xAdapter = fs.readFileSync(
    path.join(projectRoot, "adapters", "x-adapter.js"),
    "utf8",
  );
  const capturePrimitives = fs.readFileSync(path.join(projectRoot, "capture-primitives.js"), "utf8");
  const serviceWorker = fs.readFileSync(
    path.join(projectRoot, "service-worker.js"),
    "utf8",
  );

  assert.match(
    linkedInAdapter,
    /\[data-testid="mainFeed"\] \[role="listitem"\]/,
  );
  assert.match(linkedInAdapter, /linkedin-dom-v24/);
  assert.match(contentScript, /platformId/);
  assert.match(contentScript, /findMedia/);
  assert.match(xAdapter, /tweetPhoto/);
  assert.match(xAdapter, /previewInterstitial/);
  assert.match(contentScript, /source-adapters-v149/);
  assert.match(contentScript, /AKU_BROWSER_RECOVER_SOURCE_READINESS/);
  assert.match(serviceWorker, /recoverSourceReadiness/);
  assert.match(contentScript, /candidateDiagnostics: normalizeCandidateDiagnostics/);
  assert.match(contentScript, /function normalizeCandidateDiagnostics/);
  assert.match(contentScript, /plan\.scrollFraction \* scrollStepMultiplier/);
  assert.match(contentScript, /scrollNextEligibleCandidateIntoView/);
  assert.match(contentScript, /scrollStrategy === "next_candidate"/);
  assert.match(contentScript, /captureQuality\.verdict === "invalid"/);
  assert.match(contentScript, /relative_text_estimate/);
  assert.match(contentScript, /not_exposed_promoted/);
  assert.match(linkedInAdapter, /recoverLinkedInPermalinks/);
  assert.match(contentScript, /CAPTURE_DEADLINE_RESERVE_MS = 2_000/);
  assert.match(linkedInAdapter, /maxBlocksPerSnapshot: 8/);
  assert.match(contentScript, /adapter\.maxBlocksPerSnapshot \?\? payload\.maxBlocksPerSnapshot/);
  assert.match(contentScript, /plan\.captureTimeoutMs - CAPTURE_DEADLINE_RESERVE_MS/);
  assert.match(linkedInAdapter, /const snapshotDeadlineAtMs = Math\.min\(/);
  assert.match(linkedInAdapter, /const candidateDeadline = Math\.min\(snapshotDeadlineAtMs, Date\.now\(\) \+ 1_200\)/);
  assert.match(linkedInAdapter, /LinkedIn permalink recovery budget was exhausted for this snapshot/);
  assert.match(contentScript, /adapterRuntimeRevision/);
  assert.match(contentScript, /adapterVersion: sourceAdapters\.get\(source\)\.version/);
  assert.match(contentScript, /AKU_BROWSER_CAPTURE_DIAGNOSTICS/);
  assert.match(contentScript, /AKU_BROWSER_CAPTURE_DELAY/);
  assert.match(contentScript, /reportProgress\("scroll_settling"/);
  assert.match(contentScript, /reportProgress\("extracting_block"/);
  assert.match(contentScript, /const deadlineAtMs = Date\.now\(\) \+ attempts \* intervalMs/);
  assert.match(contentScript, /await delay\(Math\.min\(intervalMs, remainingMs\)\)/);
  assert.match(contentScript, /return read\(\) \|\| null/);
  assert.match(xAdapter, /img\[src\*="\/card_img\/"\]/);
  assert.match(xAdapter, /style\*="\/card_img\/"/);
  assert.match(xAdapter, /tweetPhoto.*background-image/);
  assert.match(xAdapter, /UserAvatar-Container-/);
  assert.match(contentScript, /renderedBackgroundUrl\(avatarRoot\)/);
  assert.match(xAdapter, /tweet-text-show-more-link/);
  assert.match(capturePrimitives, /expanded_no_restore_control/);
  assert.match(contentScript, /capturePrimitives\.expandContent/);
  assert.match(linkedInAdapter, /expandable-text-button/);
  assert.match(contentScript, /contentExpansion/);
  assert.match(linkedInAdapter, /contentRootSelector/);
  assert.match(contentScript, /removeListener/);
  assert.match(contentScript, /querySelectorAll\("video"\)/);
  assert.match(contentScript, /renderedBackgroundUrl/);
  assert.match(xAdapter, /videoPlayer/);
  assert.match(contentScript, /structuredText/);
  assert.match(contentScript, /summarizeVisualHydration/);
  assert.match(contentScript, /hydratedPrimaryAvatarCount/);
  assert.match(xAdapter, /\[aria-label\*="Video" i\]/);
  assert.match(contentScript, /excludeRoot/);
  assert.match(xAdapter, /findQuotedRoot: findQuotedPostContainer/);
  assert.doesNotMatch(contentScript, /container\.querySelectorAll\("img"\).*profile_images/s);
  assert.match(contentScript, /media\.some\(\(entry\) => entry\.kind === "video"\)/);
  assert.match(xAdapter, /videoComponent.*img/);
  assert.match(xAdapter, /a\[href\*="\/status\/"\]\[href\*="\/photo\/"\]/);
  assert.match(contentScript, /sourceAdapters\.get\(source\)\.qualitySelectors\?\.media/);
  assert.match(contentScript, /mediaSelector \? container\.querySelector\(mediaSelector\) : null/);
  assert.match(contentScript, /mediaUrlFromCssBackground/);
  assert.match(linkedInAdapter, /\[data-view-name="feed-full-update"\]/);
  assert.match(linkedInAdapter, /\.feed-shared-update-v2/);
  assert.doesNotMatch(
    contentScript,
    /normalizeHttpUrl\(match\?\.href\) \|\| window\.location\.href/,
  );
});

test("AkuBridge uses LinkedIn's scroll root and one allowlisted fresh-content activation", () => {
  const contentScript = fs.readFileSync(
    path.join(projectRoot, "content-script.js"),
    "utf8",
  );
  const linkedInAdapter = fs.readFileSync(
    path.join(projectRoot, "adapters", "linkedin-adapter.js"),
    "utf8",
  );
  const xAdapter = fs.readFileSync(
    path.join(projectRoot, "adapters", "x-adapter.js"),
    "utf8",
  );
  const freshnessRuntime = fs.readFileSync(
    path.join(projectRoot, "source-freshness-runtime.js"),
    "utf8",
  );
  const mediaAcquisitionEngine = fs.readFileSync(
    path.join(projectRoot, "media-acquisition-engine.js"),
    "utf8",
  );
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");

  assert.match(linkedInAdapter, /"#workspace"/);
  assert.match(contentScript, /isScrollableElement/);
  assert.match(contentScript, /nearestScrollableAncestor/);
  assert.match(contentScript, /scrollContext\.scrollTop \+= top/);
  assert.match(contentScript, /window\.scrollTo\(window\.scrollX, window\.scrollY \+ top\)/);
  assert.match(contentScript, /attempt < 3/);
  assert.doesNotMatch(contentScript, /behavior: "instant"/);
  assert.match(contentScript, /windowVisibleSelectorCandidateCount/);
  assert.match(linkedInAdapter, /actionAnchoredCandidates/);
  assert.match(linkedInAdapter, /actionKinds\.size >= 2/);
  assert.match(contentScript, /pendingNewContent/);
  assert.match(contentScript, /Pending new content signal detected/);
  assert.match(contentScript, /plan\.pendingContentPolicy === "reveal_if_present"/);
  assert.match(freshnessRuntime, /signal\.element\.click\(\)/);
  assert.match(freshnessRuntime, /evidence: "feed_fingerprint_changed"/);
  assert.doesNotMatch(freshnessRuntime, /evidence: "signal_removed"/);
  assert.match(freshnessRuntime, /candidate\.contains\(element\)/);
  assert.match(freshnessRuntime, /adapter\.freshness\.revealObservationMs/);
  assert.match(linkedInAdapter, /revealObservationMs: 12_000/);
  assert.match(linkedInAdapter, /rejectInsideFeedCandidate: true/);
  assert.match(mediaAcquisitionEngine, /media-acquisition-engine-v5/);
  assert.match(mediaAcquisitionEngine, /structured_state/);
  assert.match(mediaAcquisitionEngine, /primary_hydration/);
  assert.match(mediaAcquisitionEngine, /alternate_dom/);
  assert.match(mediaAcquisitionEngine, /quiet_recovery_unsupported/);
  assert.doesNotMatch(mediaAcquisitionEngine, /source\s*===\s*["'](?:x|linkedin)["']/);
  assert.match(xAdapter, /x-media-acquisition-v2/);
  assert.match(linkedInAdapter, /linkedin-media-acquisition-v3/);
  assert.match(linkedInAdapter, /AKU_LINKEDIN_COLLECT_STRUCTURED_MEDIA/);
  assert.match(mediaAcquisitionEngine, /await structuredLookup\(\)/);
  assert.match(worker, /AKU_LINKEDIN_COLLECT_STRUCTURED_MEDIA/);
  assert.match(contentScript, /mediaAcquisitionEngine\.acquire/);
  assert.match(contentScript, /const captureVisibilityMode =\s*payload\.tabAcquisition\?\.captureVisibilityMode \?\? "same_window"/);
  assert.match(
    contentScript,
    /operationDeadlineAtMs,\s*captureVisibilityMode,\s*structuredMediaRuntime,\s*reportProgress,\s*index,\s*diagnosticMenuTracker,\s*\);/,
  );
  assert.doesNotMatch(contentScript, /captureVisibilityMode: payload\.tabAcquisition/);
  assert.match(contentScript, /fallbackUsed: mediaAcquisition\.outcomes\.recovered > 0/);
  assert.match(contentScript, /restorationScope: feedMutation \? "post_reveal_start"/);
  const windowedReveal = freshnessRuntime.slice(freshnessRuntime.indexOf("async function reveal("),
    freshnessRuntime.indexOf("function activatePending("));
  const headlessActivation = freshnessRuntime.slice(freshnessRuntime.indexOf("function activatePending("),
    freshnessRuntime.indexOf("function detectPendingControl("));
  assert.equal(windowedReveal.match(/signal\.element\.click\(\)/g)?.length, 1);
  assert.equal(headlessActivation.match(/signal\.element\.click\(\)/g)?.length, 1);
  assert.equal(freshnessRuntime.match(/signal\.element\.click\(\)/g)?.length, 2);
  assert.equal(linkedInAdapter.match(/owner\.button\.click\(\)/g)?.length, 2);
  assert.doesNotMatch(contentScript, /(?:like|comment|repost|send)Button\.click\(\)/i);
});

test("LinkedIn capture composes readiness with generic freshness recovery", () => {
  const contentScript = fs.readFileSync(path.join(projectRoot, "content-script.js"), "utf8");
  const capturePrimitives = fs.readFileSync(path.join(projectRoot, "capture-primitives.js"), "utf8");
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const recovery = fs.readFileSync(path.join(projectRoot, "source-freshness-recovery.js"), "utf8");
  const captureWindowRuntime = fs.readFileSync(path.join(projectRoot, "capture-window-runtime.js"), "utf8");
  const captureReporting = fs.readFileSync(path.join(projectRoot, "capture-surface-reporting.js"), "utf8");

  assert.match(contentScript, /AKU_BROWSER_PROBE_SOURCE_READY/);
  assert.match(contentScript, /selector_mismatch/);
  assert.match(contentScript, /feed_empty/);
  assert.match(worker, /readiness\.state === "feed_empty"/);
  assert.match(contentScript, /const loginRequired = adapter\.loginRequired\?\.\(\) === true/);
  assert.match(contentScript, /capturePrimitives\.sourceReadinessState\(\{\s*availability, loginRequired,/);
  assert.match(capturePrimitives, /return availability\?\.state \?\? \(loginRequired \? "login_required"/);
  assert.match(contentScript, /detectXAccessChallenge\(document, window\.location\)/);
  assert.match(contentScript, /function assertNoXAccessChallenge\(source\)/);
  assert.match(contentScript, /function challengeResponse\(error\)[\s\S]*?code: "challenge_required"[\s\S]*?challengeCategory:/);
  assert.match(worker, /readiness\.state === "challenge_required"/);
  assert.match(worker, /response\?\.code === "challenge_required"/);
  assert.match(worker, /accessChallengeMessage\(challengeCategory\)/);
  const readinessLoopStart = worker.indexOf("async function waitForSourceReady(");
  const readinessLoopEnd = worker.indexOf("async function recoverSourceReadiness(", readinessLoopStart);
  const readinessLoop = worker.slice(readinessLoopStart, readinessLoopEnd);
  assert.match(readinessLoop, /"challenge_required"/);
  assert.ok(readinessLoop.indexOf('"challenge_required"') < readinessLoop.indexOf("recoverSourceReadiness("));
  assert.match(worker, /retryAfterActivationMs && readiness\.state !== "feed_ready" &&\s+readiness\.state !== "challenge_required"/);
  const freshnessProbeStart = worker.indexOf("async function probeSourceFreshness(");
  const freshnessRevealStart = worker.indexOf("async function revealPendingSourceContent(", freshnessProbeStart);
  const focusRestoreStart = worker.indexOf("async function restoreTabFocus(", freshnessRevealStart);
  const freshnessProbe = worker.slice(freshnessProbeStart, freshnessRevealStart);
  const freshnessReveal = worker.slice(freshnessRevealStart, focusRestoreStart);
  assert.match(freshnessProbe, /throwAccessChallenge\(response, source, "freshness"\)/);
  assert.ok(freshnessProbe.indexOf('"freshness"') < freshnessProbe.indexOf("chrome.scripting.executeScript"));
  assert.match(freshnessReveal, /throwAccessChallenge\(response, payload\.source, "freshness_reveal"\)/);
  assert.match(contentScript, /adapter\.availability/);
  assert.match(capturePrimitives, /availability\?\.state/);
  assert.match(worker, /waitForSourceReady/);
  assert.match(worker, /collectFromTabWithDeadline/);
  assert.match(worker, /bounded response deadline/);
  assert.match(worker, /recoverSourceFreshness/);
  assert.match(worker, /probeSourceFreshness/);
  assert.match(recovery, /source-freshness-recovery-v1/);
  assert.doesNotMatch(worker, /sourceReadinessRetryCount: 1/);
  assert.doesNotMatch(worker, /pendingContentPolicy: "detect_only"/);
  assert.match(worker, /restoreTabFocus/);
  assert.match(
    worker,
    /managedCaptureWindow\.releaseSource\(\s*source,\s*captureLeaseId,\s*\{ retainWindow: false \},\s*\)/,
  );
  assert.match(worker, /BACKGROUND_RELEASE_PUMP_MS = 55_000/);
  assert.match(worker, /from "\.\/capture-surface-reporting\.js"/);
  assert.match(captureReporting, /\/api\/bridge\/capture-surfaces\/events/);
  assert.match(worker, /captureSurfaceEvent\("release_requested"/);
  assert.match(captureWindowRuntime, /lifecycleEvent\(opened \? "created" : "reused", source/);
  assert.match(worker, /captureSurfaceEvent\("reused", source/);
  assert.match(worker, /readiness\.state === "source_unavailable"/);
  assert.match(worker, /new AkuBridgeError\(\s*"source_unavailable"/);
  assert.match(worker, /\["visible_recovery_required", "source_unavailable", "login_required", "challenge_required"\]\.includes\(error\?\.code\)/);
  assert.match(worker, /workingTabPreserved = prepared\.workingTabPreserved === true/);
  assert.doesNotMatch(worker, /workingTabPreserved = focusOutcome\.preserved/);
});

test("initial background X capture retains hydration while continuation uses feed readiness", () => {
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const contentScript = fs.readFileSync(path.join(projectRoot, "content-script.js"), "utf8");
  const findSourceTabStart = worker.indexOf("async function findOrOpenSourceTab(");
  const prepareSourceTabStart = worker.indexOf("async function prepareSourceTab(", findSourceTabStart);
  const findSourceTabBody = worker.slice(findSourceTabStart, prepareSourceTabStart);
  const surfaceTelemetry = fs.readFileSync(
    path.join(projectRoot, "capture-surface-telemetry.js"),
    "utf8",
  );
  assert.match(worker, /readinessPolicy\.activateWhenBackground === true && backgroundAtDispatch/);
  assert.match(
    worker,
    /if \(readinessPolicy\.activateWhenBackground === true && backgroundAtDispatch\) \{[\s\S]*?await activate\(\);[\s\S]*?waitForSourceReady\([\s\S]*?\{ requireVisualHydration \}/,
  );
  assert.match(worker, /const requireVisualHydration = options\.requireVisualHydration \?\? sourceRequiresVisualHydration\(source\)/);
  assert.match(worker, /const requireVisualHydration = captureRequiresVisualHydration\(\{/);
  assert.match(worker, /command\.payload\.sourceHydrationTimeoutMs,\s*command\.payload\.acquisitionRound,/);
  assert.match(findSourceTabBody, /if \(!targetUrl\) \{[\s\S]*?requireVisualHydration,/);
  assert.doesNotMatch(findSourceTabBody, /command\.payload/);
  assert.match(
    worker,
    /function isSourceCaptureReady\(readiness\) \{\s*return readiness\.state === "feed_ready" \|\| readiness\.state === "feed_empty";/,
  );
  assert.match(worker, /restoreTabFocus/);
  assert.doesNotMatch(worker, /X_BACKGROUND_PROBE_TIMEOUT_MS/);
  assert.doesNotMatch(worker, /isTerminalReadiness/);
  assert.match(worker, /inspectCaptureSurface/);
  assert.match(contentScript, /captureWindowState/);
  assert.match(contentScript, /captureTabActive/);
  assert.match(surfaceTelemetry, /windowFocused/);
});

test("X media enrichment stays passive, bounded, and media-only", () => {
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const contentScript = fs.readFileSync(path.join(projectRoot, "content-script.js"), "utf8");
  const tabBridge = fs.readFileSync(path.join(projectRoot, "aku-browser-tab-bridge.js"), "utf8");
  const evidenceRuntime = fs.readFileSync(path.join(projectRoot, "x-media-evidence-runtime.js"), "utf8");
  const responseAdapter = fs.readFileSync(path.join(projectRoot, "x-response-evidence-adapter.js"), "utf8");
  const registeredScripts = registeredScriptsForSources(["x"]);
  const responseEntry = registeredScripts.find((entry) =>
    entry.runAt === "document_start" && entry.js?.includes("x-response-evidence-adapter.js"),
  );
  const earlyEntry = registeredScripts.find((entry) =>
    entry.runAt === "document_start" && entry.js?.includes("x-media-evidence-runtime.js"),
  );
  assert.deepEqual(earlyEntry?.matches, ["https://x.com/home*", "https://x.com/*/status/*"]);
  assert.deepEqual(responseEntry?.matches, ["https://x.com/home*", "https://x.com/*/status/*"]);
  assert.equal(responseEntry?.world, "MAIN");
  assert.match(worker, /world: "MAIN"/);
  assert.match(worker, /createXMediaEvidenceStore/);
  assert.match(worker, /AKU_X_MEDIA_EVIDENCE_OBSERVED/);
  assert.match(worker, /AKU_X_AVATAR_EVIDENCE_OBSERVED/);
  assert.match(worker, /AKU_X_AVATAR_EVIDENCE_LOOKUP/);
  assert.match(contentScript, /hydratePersistentAvatarEvidence/);
  assert.match(
    contentScript,
    /hydratePersistentAvatarEvidence\(\s*boundedContainers,\s*operationDeadlineAtMs,\s*structuredMediaRuntime,/,
  );
  assert.match(tabBridge, /AKU_BROWSER_X_MEDIA_EVIDENCE_LOOKUP/);
  assert.match(evidenceRuntime, /maxCandidates: 128/);
  assert.match(evidenceRuntime, /ttlMs: 30 \* 60 \* 1_000/);
  assert.match(responseAdapter, /x-response-evidence-v2/);
  assert.match(responseAdapter, /HomeTimeline\|HomeLatestTimeline\|TweetDetail/);
  assert.match(responseAdapter, /maxBodyBytes/);
  assert.match(responseAdapter, /x_response_graphql/);
  assert.match(responseAdapter, /profile_images/);
  assert.match(evidenceRuntime, /createAvatarCache/);
  assert.match(evidenceRuntime, /lookupAvatarContainer/);
  assert.doesNotMatch(responseAdapter, /chrome\.(?:tabs|windows|debugger|webRequest)/);
  assert.doesNotMatch(evidenceRuntime, /rawGraphQlResponse|full_text/);
  const lookupHandler = worker.slice(
    worker.indexOf('message?.type === "AKU_BROWSER_X_MEDIA_EVIDENCE_LOOKUP"'),
    worker.indexOf('message?.type === "AKU_BRIDGE_GET_CAPABILITIES"'),
  );
  assert.doesNotMatch(lookupHandler, /chrome\.tabs\.(?:create|update)/);
});

test("native post reading uses an allowlisted reader window isolated from capture", () => {
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const tabBridge = fs.readFileSync(path.join(projectRoot, "aku-browser-tab-bridge.js"), "utf8");
  const readerRuntime = fs.readFileSync(path.join(projectRoot, "reader-window-runtime.js"), "utf8");

  assert.match(tabBridge, /AKU_BROWSER_OPEN_NATIVE_POST/);
  assert.match(tabBridge, /AKU_BROWSER_NATIVE_POST_OPENED/);
  assert.match(tabBridge, /AKU_BROWSER_NATIVE_POST_OPEN_FAILED/);
  assert.match(worker, /message\?\.type === "AKU_BRIDGE_OPEN_NATIVE_POST"/);
  assert.match(worker, /isAkuBrowserOrigin\(sender\.url\)/);
  assert.match(worker, /sourceForUrl\(url\.href\) !== source \|\| !isNativePostUrl/);
  assert.match(worker, /excludedWindowIds: await managedCaptureWindow\.windowIds\(\)/);
  assert.match(worker, /\.filter\(\(candidate\) => candidate\.windowId !== readerWindowId\)/);
  assert.match(worker, /captureVisibilityMode: "managed_window_adaptive"/);
  assert.match(readerRuntime, /chromeApi\.tabs\.create\(\{\s*windowId,/);
  assert.match(readerRuntime, /chromeApi\.windows\.create/);
});

test("extension packaging derives dynamic source files from the permission registry", () => {
  const verifier = fs.readFileSync(
    path.join(projectRoot, "scripts", "verify-extension-package.mjs"),
    "utf8",
  );
  assert.match(verifier, /sourceAccessDefinitions\(\)\.map/);
  assert.doesNotMatch(verifier, /options_page/);
  assert.doesNotMatch(verifier, /registeredScriptsForSources\(\["x", "linkedin", "facebook"\]\)/);
});

test("structured media collection runs parallel with a hard failure-soft budget", () => {
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const contentScript = fs.readFileSync(path.join(projectRoot, "content-script.js"), "utf8");
  const processor = fs.readFileSync(path.join(projectRoot, "media-post-processor.js"), "utf8");
  const runtime = fs.readFileSync(
    path.join(projectRoot, "structured-media-collection-runtime.js"),
    "utf8",
  );

  assert.match(worker, /STRUCTURED_MEDIA_COLLECTION_BUDGET_MS = 250/);
  assert.match(worker, /captureWithParallelStructuredMedia/);
  assert.match(worker, /AKU_BROWSER_STRUCTURED_MEDIA_READY/);
  assert.match(contentScript, /deferredMediaInbox\.wait/);
  assert.match(contentScript, /processSnapshots/);
  assert.match(processor, /media-post-processor-v3/);
  assert.match(runtime, /mode: "parallel_deferred"/);
});

test("initial stale-tab recovery is bounded and follow-up remains anchored", () => {
  const contentScript = fs.readFileSync(path.join(projectRoot, "content-script.js"), "utf8");
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");

  assert.match(worker, /captureWithSourceTabRecovery/);
  assert.match(worker, /acquisitionRound: command\.payload\.acquisitionRound/);
  assert.match(contentScript, /sourceTabRecoveryCount/);
  assert.match(contentScript, /discarded one stale initial tab reference/);
});

test("first installed-app recovery installs the relay before sending a protocol-v2 ping", () => {
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const recovery = worker.slice(
    worker.indexOf("async function recoverPendingInstalledAkuBrowserTabs"),
    worker.indexOf("async function expireInstalledAkuBrowserTabRecovery"),
  );

  assert.match(recovery, /chrome\.scripting\.executeScript/);
  assert.match(recovery, /files: AKU_BROWSER_TAB_BRIDGE_FILES/);
  assert.match(recovery, /world: "ISOLATED"/);
  assert.match(recovery, /func: postAkuBrowserBridgePing/);
  assert.match(recovery, /AKU_BROWSER_BRIDGE_PING/);
  assert.match(recovery, /protocolMajor: 2/);
  assert.doesNotMatch(recovery, /chrome\.tabs\.reload/);
  assert.match(worker, /AKU_BROWSER_INSTALL_RECOVERY_MAX_TABS/);
  assert.match(worker, /AKU_BROWSER_LOOPBACK_URL_PATTERNS/);
});

test("AkuBridge exposes additive read-only capabilities and structured failures", () => {
  const tabBridge = fs.readFileSync(path.join(projectRoot, "aku-browser-tab-bridge.js"), "utf8");
  const worker = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
  const runtimePolicy = fs.readFileSync(path.join(projectRoot, "bridge-runtime-policy.js"), "utf8");

  assert.match(tabBridge, /AKU_BRIDGE_GET_CAPABILITIES/);
  assert.doesNotMatch(tabBridge, /AKU_BROWSER_OPEN_BRIDGE_SETUP/);
  assert.doesNotMatch(worker, /AKU_BRIDGE_OPEN_SETUP/);
  assert.doesNotMatch(worker, /chrome\.runtime\.getURL\("setup\.html"\)/);
  assert.match(tabBridge, /AKU_BROWSER_BRIDGE_RELOAD_SELF/);
  assert.match(tabBridge, /AKU_BROWSER_MEDIA_RECAPTURE/);
  assert.match(tabBridge, /capabilitiesForSidecar/);
  assert.match(tabBridge, /response\.capabilities/);
  assert.match(tabBridge, /if \(protocolMajor === 2\) return capabilities/);
  assert.match(tabBridge, /updateCapabilities: _updateCapabilities/);
  assert.match(tabBridge, /protocolMajor: sidecarProtocolMajor/);
  const capabilities = createBridgeCapabilities({ version: "0.9.22.0", version_name: "0.9.22", manifest_version: 3 });
  assert.equal(capabilities.extensionVersion, "0.9.22");
  assert.equal(capabilities.runtimeRevision, "source-adapters-v149");
  assert.equal(capabilities.buildId, "aku-bridge-0.9.22-source-adapters-v149");
  assert.equal(capabilities.focusPolicyRevision, "quiet-containment-only-v2");
  assert.equal(capabilities.contractVersion, "aku-browser.bridge.v2");
  assert.equal(capabilities.protocolMajor, 2);
  assert.equal(capabilities.protocolMinor, 0);
  assert.deepEqual(capabilities.updateCapabilities, [
    "background_check",
    "staged_apply",
    "idle_deferral",
    "rollback_status",
  ]);
  const contentScript = fs.readFileSync(path.join(projectRoot, "content-script.js"), "utf8");
  assert.match(contentScript, /globalThis\.AkuCapturePrimitives/);
  assert.match(contentScript, /presentation\.textCompleteness/);
  assert.match(contentScript, /presentation\.identityComparison/);
  assert.match(contentScript, /textCompleteness: block\.presentation\?\.textCompleteness/);
  assert.match(contentScript, /identityComparison: block\.presentation\?\.identityComparison/);
  assert.equal(bridgeCapabilitiesForProtocol(capabilities, 2), capabilities);
  const legacyCapabilities = bridgeCapabilitiesForProtocol(capabilities, 0);
  assert.equal("protocolMajor" in legacyCapabilities, false);
  assert.equal("protocolMinor" in legacyCapabilities, false);
  assert.equal("updateCapabilities" in legacyCapabilities, false);
  assert.equal("focusPolicyRevision" in legacyCapabilities, false);
  assert.equal(legacyCapabilities.contractVersion, "aku-browser.bridge.v2");
  assert.deepEqual(capabilities.adapterVersions, { x: "x-dom-v25", linkedin: "linkedin-dom-v24", facebook: "facebook-dom-v19", instagram: "instagram-dom-v8" });
  assert.deepEqual(capabilities.mediaEvidenceAdapterVersions, {
    x: "x-response-evidence-v2",
    linkedin: "linkedin-main-world-video-v1",
    facebook: "facebook-structured-video-v1",
    instagram: "instagram-structured-carousel-v2",
  });
  assert.ok(capabilities.actions.includes("reload_self"));
  assert.ok(capabilities.actions.includes("report_capture_quality"));
  assert.ok(capabilities.actions.includes("recover_source_freshness"));
  assert.ok(capabilities.actions.includes("acquire_missing_media"));
  assert.ok(capabilities.actions.includes("recapture_missing_media"));
  assert.ok(capabilities.actions.includes("cache_passive_media_evidence"));
  assert.ok(capabilities.actions.includes("lookup_passive_media_evidence"));
  assert.ok(capabilities.actions.includes("observe_response_media_evidence"));
  assert.ok(capabilities.actions.includes("dispatch_background_commands"));
  assert.match(tabBridge, /AKU_BRIDGE_CONFIGURE_BACKGROUND_DISPATCH/);
  assert.match(worker, /pollBackgroundDispatch/);
  assert.match(worker, /reportWorkerIssue\("restore_dispatch", error\)/);
  assert.match(worker, /reportWorkerIssue\("startup_dispatch_poll", error\)/);
  assert.match(worker, /reportWorkerIssue\("background_command", error\)/);
  assert.match(worker, /backgroundDispatchStageError\("heartbeat_refresh"/);
  assert.match(worker, /backgroundDispatchStageError\("lease_reconciliation"/);
  assert.match(worker, /backgroundDispatchStageError\("pending_command_poll"/);
  assert.match(worker, /wrapped\.captureSurfaceLifecycle = lifecycleEvents/);
  assert.match(worker, /api\/bridge\/commands\/pending/);
  assert.match(worker, /rememberBackgroundLease/);
  assert.match(worker, /queueBackgroundSessionPump\(message\.endpoint, message\.token\)/);
  assert.match(worker, /createSingleFlightSessionPump\(pumpBackgroundSession\)/);
  assert.match(worker, /releaseTerminalBackgroundLease/);
  assert.match(worker, /refreshBackgroundHeartbeat/);
  assert.match(worker, /AKU_BROWSER_RECONCILE_SOURCE_ACCESS[\s\S]*reconcileSourceAccessAndRefreshHeartbeat\(\)/);
  assert.match(worker, /async function reconcileSourceAccessAndRefreshHeartbeat\(\)[\s\S]*return state;/);
  assert.match(worker, /bridgeCapabilitiesForProtocol/);
  assert.match(worker, /config\.sidecarProtocolMajor/);
  assert.match(worker, /bridgeCapabilitiesWithSourceAccess/);
  assert.match(worker, /grantedSources: sourcesForGrantedOrigins/);
  assert.match(worker, /activeLeaseId/);
  assert.match(worker, /captureRequiresVisualHydration/);
  assert.match(worker, /dispatchMediaRecapture/);
  assert.match(worker, /assertRecaptureTarget/);
  assert.match(worker, /managed\.openTargetTab/);
  assert.match(worker, /managed\.requireFocus\("target_loaded"\)/);
  assert.match(worker, /foregroundAuthorized/);
  assert.match(worker, /managed\.showForeground/);
  assert.match(worker, /managed_window_foreground/);
  assert.match(worker, /if \(managed\) await managed\.verifyFocus\(\)\.catch/);
  assert.ok(capabilities.actions.includes("manage_capture_window"));
  assert.ok(capabilities.actions.includes("open_native_reader_window"));
  assert.ok(capabilities.actions.includes("release_capture_surface"));
  assert.ok(capabilities.actions.includes("preserve_working_tab"));
  assert.match(tabBridge, /capability handshake returned no capabilities/);
  assert.match(worker, /chrome\.storage\.local\.set/);
  assert.match(worker, /resumePendingSelfReload/);
  assert.match(worker, /current\.runtimeRevision === expected\.runtimeRevision/);
  assert.match(worker, /current\.adapterVersion === expected\.adapterVersions\[source\]/);
  assert.match(worker, /Last content stage:/);
  assert.match(worker, /message\?\.type === "AKU_BROWSER_CAPTURE_DELAY"/);
  assert.match(worker, /isTrustedSourceContentSender/);
  assert.match(worker, /files: AKU_BROWSER_TAB_BRIDGE_FILES/);
  assert.match(worker, /func: postAkuBrowserBridgePing/);
  assert.doesNotMatch(worker, /chrome\.tabs\.reload\(pending\.tabId\)/);
  assert.doesNotMatch(tabBridge, /setTimeout[\s\S]*location\.reload/);
  assert.match(tabBridge, /AKU_BROWSER_BRIDGE_ERROR/);
  assert.match(tabBridge, /AKU_BROWSER_DISPATCH_FAILED/);
  assert.equal(capabilities.authority, "read_only_bounded");
  assert.deepEqual(capabilities.captureLimits, { maxScrolls: 6, maxSnapshots: 7, maxBlocksPerSnapshot: 20, maxMediaPerBlock: 20 });
  assert.match(worker, /assertTabLease\(prepared\.lease, "before_capture"\)/);
  assert.match(worker, /assertTabLease\(prepared\.lease, "after_capture"\)/);
  assert.match(worker, /chrome\.runtime\.reload\(\)/);
  assert.doesNotMatch(worker, /chrome\.(management|debugger)/);
  assert.match(runtimePolicy, /serializeBridgeError/);
});
