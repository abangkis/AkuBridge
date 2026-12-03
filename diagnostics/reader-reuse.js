import "./state-core.js";
import "./recorder.js";

// One trace per explicit reuse. Chrome events record when the worker receives
// the notification. Screen paint is measured separately by the desktop probe.
export function createReaderReuseTrace() {
  let recorder;
  const samples = [];
  const unsubscribe = [];
  let start;
  let startedAtMs;
  function mark(phase) {
    if (start === undefined || samples.length >= 24) return;
    try {
      recorder.advance(phase, { known: true, value: Math.round(performance.now() - start) });
      const state = recorder.snapshot();
      samples.push({ phase: state.location.phase, offsetMs: state.elapsed.value });
    } catch { /* Observation must not interrupt tab selection or cleanup. */ }
  }
  function listen(event, listener) {
    try {
      event.addListener(listener);
      unsubscribe.push(() => event.removeListener(listener));
    } catch { /* Browser notifications may be unavailable. */ }
  }
  return {
    bind(chrome, windowId, tabId) {
      try { recorder = globalThis.AkuDiagnosticRecorder.create("reader_reuse"); }
      catch { return; }
      start = performance.now();
      startedAtMs = Date.now();
      mark("marker_create_started");
      listen(chrome.tabs.onActivated, info => {
        if (info.windowId === windowId && info.tabId === tabId) mark("post_activated_event");
      });
      listen(chrome.windows.onFocusChanged, id => {
        if (id === windowId) mark("reader_focused_event");
      });
    },
    mark,
    finish() {
      for (const remove of unsubscribe) {
        try { remove(); } catch { /* The extension context may be closing. */ }
      }
      if (samples.length) return { startedAtMs, samples };
    },
  };
}
