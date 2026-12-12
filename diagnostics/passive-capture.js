import "./state-core.js";
import "./recorder.js";
import "./page-context.js";
import { isManagedFeedNavigation, sourceDefinition } from "../source-catalog.js";
import { inspectCaptureSurface } from "../capture-surface-telemetry.js";

// Reserved opt-in for the local development Open Source diagnostic runner.
export function isPassiveCaptureRequest(action, deployment) {
  return deployment.mode === "development" && action.type === "open_source" &&
    /^passive_capture_[a-f0-9]{32}$/.test(action.requestId ?? "");
}

// A passive caller cannot opt in to an interactive stage through clock options.
export function observePassiveCapture(browser, tab, source, clock) {
  return observeCapture(browser, tab, source, null, clock);
}

export async function observeCapture(browser, tab, source, stage, {
  now = () => performance.now(), delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const recorder = globalThis.AkuDiagnosticRecorder.create(stage ? "stage_capture" : "passive_capture");
  let execution = null;
  const started = now();
  const elapsed = () => Math.round(now() - started);
  const samples = [];
  const routes = [];
  const definition = sourceDefinition(source);
  let enteredFeed = false;
  let exited = false;
  const recordRoute = raw => {
    if (isManagedFeedNavigation(raw, source)) enteredFeed = true;
    else if (enteredFeed && !exited) {
      exited = true;
      recorder.fail("observe", "feed_exited");
    }
    let route = "unknown";
    try {
      route = globalThis.AkuPageDiagnostics.route(source, new URL(raw));
    } catch { /* A tab can have no committed URL during startup. */ }
    if (routes.at(-1)?.route === route) return;
    if (routes.length < 32) routes.push({ ms: elapsed(), route });
    else recorder.incomplete();
  };
  const updated = (id, change) => {
    if (id === tab.id && change.url) recordRoute(change.url);
  };
  browser.tabs.onUpdated.addListener(updated);
  try {
    recorder.advance("observe");
    while (elapsed() < 35000 && samples.length < 70) {
      const current = await browser.tabs.get(tab.id).catch(() => null);
      if (!current || current.windowId !== tab.windowId) {
        recorder.fail("observe", "tab_lost");
        break;
      }
      recordRoute(current.url);
      const onFeed = isManagedFeedNavigation(current.url, source);
      if (!exited && onFeed && current.status === "complete") {
        const surface = await inspectCaptureSurface(browser, tab.id);
        if (exited) continue;
        const response = await browser.tabs.sendMessage(tab.id, {
          type: "AKU_BROWSER_PASSIVE_SAMPLE", source,
        }, { frameId: 0 }).catch(() => null);
        const sample = response?.ok && response.adapterVersion === definition.adapterVersion
          ? response.sample : null;
        samples.push({ ms: elapsed(), focused: surface.windowFocused, active: surface.tabActive,
          windowState: surface.windowState, sample });
        if (!sample) recorder.incomplete();
        if (stage && !execution && !exited && elapsed() < 25000 && surface.windowFocused &&
            surface.tabActive && sample?.visible && sample.documentFocused && sample.state === "feed_ready") {
          execution = await stage(elapsed, () => exited);
          if (execution.outcome === "interrupted") recorder.fail("observe", "stage_interrupted");
        }
        if (["login_required", "challenge_required", "source_unavailable"].includes(sample?.state)) {
          recorder.fail("observe", sample.state);
          break;
        }
      }
      await delay(500);
    }
    if (!samples.some(entry => entry.sample)) recorder.fail("observe", "no_samples");
    if (stage && !execution) recorder.fail("observe", "foreground_feed_not_ready");
    if (!recorder.snapshot().cause) recorder.completed("observe");
  } finally {
    browser.tabs.onUpdated.removeListener(updated);
  }
  const snapshot = recorder.snapshot();
  return { schemaVersion: 1, ...snapshot.location, complete: snapshot.complete,
    failure: snapshot.cause?.condition ?? null, elapsedMs: elapsed(), routes, samples,
    ...(stage ? { execution } : {}) };
}
