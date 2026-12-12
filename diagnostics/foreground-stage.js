import { recoverSourceFreshness } from "../source-freshness-recovery.js";
import { inspectCaptureSurface } from "../capture-surface-telemetry.js";
import { sourceDefinition } from "../source-catalog.js";

// One explicit experiment per newly tracked development window, without retries.
export function requestedStage(action, deployment) {
  if (deployment.mode !== "development" || action.type !== "open_source") return null;
  return /^(freshness|permalinks|combined|expansion)_capture_[a-f0-9]{32}$/.exec(action.requestId ?? "")?.[1] ?? null;
}

export async function runForegroundStage(browser, tab, source, name, elapsed, exited) {
  if (name !== "combined") return runStep(browser, tab, source, name, elapsed, exited);
  const batch = crypto.randomUUID();
  const result = { name, startedMs: elapsed(), stages: [], outcome: "interrupted" };
  for (const step of ["freshness", "permalinks", "expand"]) {
    if (exited()) break;
    const stage = await runStep(browser, tab, source, step, elapsed, exited, batch);
    result.stages.push(stage);
    if (stage.outcome === "interrupted" || exited()) break;
    if (step === "expand") result.outcome = "completed";
  }
  result.finishedMs = elapsed();
  return result;
}

async function runStep(browser, tab, source, name, elapsed, exited, batch) {
  const result = { name, startedMs: elapsed(), clicks: [], probes: 0, revealRequested: false };
  const report = (message, sender) => {
    if (message?.type !== "AKU_BROWSER_STAGE_CLICK" || sender.id !== browser.runtime.id ||
        sender.frameId !== 0 || sender.tab?.id !== tab.id || result.clicks.length >= 32 ||
        !["button", "menu", "embed", "close", "expand", "restore", "other"].includes(message.kind)) return;
    result.clicks.push({ ms: elapsed(), kind: message.kind, focused: message.focused === true });
  };
  const send = async step => {
    const surface = await inspectCaptureSurface(browser, tab.id);
    if (exited() || !surface.windowFocused || !surface.tabActive) throw new Error("Inactive feed");
    const response = await browser.tabs.sendMessage(tab.id, {
      type: "AKU_BROWSER_DIAGNOSTIC_STEP", step, source, batch, adapterVersion: sourceDefinition(source).adapterVersion,
    }, { frameId: 0 });
    if (!response?.ok) throw new Error("Stage interrupted");
    return response.value;
  };
  browser.runtime.onMessage.addListener(report);
  try {
    if (name === "freshness") {
      const state = await recoverSourceFreshness({
        source, opened: true, pendingContentPolicy: "reveal_if_present", sameTabMutationAllowed: true,
        // The foreground gate already verified the window. Do not change focus.
        activate: async () => true,
        probe: async () => {
          const probe = await send("probe");
          result.probes++;
          result.pending = probe.pendingContentDetected === true;
          return probe;
        },
        reveal: () => {
          result.revealRequested = true;
          return send("reveal");
        },
      });
      result.outcome = state.outcome;
      result.feedChanged = state.feedChanged;
    } else if (name === "permalinks") {
      const { candidates, direct, attempted, recovered, blocked } = await send("permalinks");
      result.counts = { candidates, direct, attempted, recovered, blocked };
      result.outcome = "completed";
    } else if (name === "expansion" || (name === "expand" && batch)) {
      const { cards, controlWait } = await send(name);
      if (controlWait) result.controlWait = controlWait;
      result.cards = cards;
      result.outcome = "completed";
    } else throw new Error("Unsupported stage");
  } catch {
    result.outcome = "interrupted";
  } finally {
    browser.runtime.onMessage.removeListener(report);
    result.finishedMs = elapsed();
  }
  return result;
}
