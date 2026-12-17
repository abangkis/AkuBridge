// Executed in the isolated world of the pinned top document. A frame callback
// is evidence of scheduling, not proof of paint or readable content.
export function sampleReaderFrame(key, arm) {
  const slot = Symbol.for("aku.reader.frame");
  const prior = globalThis[slot];
  const frame = prior?.key !== key ? "unknown" : prior.tick ? "tick" : "pending";
  if (arm || prior?.key === key) {
    if (prior && !prior.tick) cancelAnimationFrame(prior.id);
    delete globalThis[slot];
    if (arm) {
      const next = { key, tick: false };
      next.id = requestAnimationFrame(() => { next.tick = true; });
      globalThis[slot] = next;
    }
  }
  return { visible: document.visibilityState === "visible", focused: document.hasFocus(), frame };
}

// Sample the same document at handoff, on the next poll and at the first
// visibility change (or after a second). Never change focus or tab selection.
export function createReuseProbe(api, binding, trace, current, clock) {
  if (binding.readerMode !== "reuse" || binding.observeReuse !== true || !trace) return null;
  const key = crypto.randomUUID();
  let count = 0, start, documentId, previous;
  return async (frame, reader, bounded, deadline) => {
    if (count >= 3 || !current() || !frame?.documentId || clock() >= deadline) return;
    documentId ??= frame.documentId;
    if (frame.documentId !== documentId) return;
    if (count === 2 && frame.result === previous && clock() - start < 1000) return;
    start ??= clock();
    previous = frame.result;
    const step = count++;
    try {
      const [snapshot] = await bounded(api.scripting.executeScript({
        target: { tabId: binding.tabId, documentIds: [documentId] }, injectImmediately: true,
        func: sampleReaderFrame, args: [key, step < 2 && frame.result !== "ready"],
      }), 200);
      if (!current() || clock() >= deadline) return;
      const value = snapshot?.result;
      if (snapshot?.documentId !== documentId || typeof value?.focused !== "boolean" ||
          typeof value.visible !== "boolean") throw new Error("Invalid reader sample");
      const windowFocus = reader.focused === true ? "yes" : reader.focused === false ? "no" : "unknown";
      trace.mark("focus_window_" + windowFocus + "_document_" + (value.focused ? "yes" : "no"));
      trace.mark(value.visible ? "document_visible" : "document_hidden");
      if (step) trace.mark(value.frame === "tick" ? "frame_tick" :
        value.frame === "pending" ? "frame_pending" : "frame_unknown");
    } catch {
      trace.mark("reuse_probe_failed");
    }
  };
}
