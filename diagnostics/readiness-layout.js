(() => {
  if (globalThis.AkuReadinessLayout) return;

  const sampleLimit = 6;
  const tags = new Set(["article", "section", "li", "div", "a", "main"]);
  const roles = new Set(["article", "listitem", "link", "region", "progressbar", "status"]);
  const missingFields = ["missingAuthor", "missingText", "missingPermalink", "missingMediaOrQuote"];
  const pixel = value => Number.isFinite(value) ? Math.round(value) : null;
  function bounds(rect) {
    return { left: pixel(rect.left), top: pixel(rect.top), right: pixel(rect.right), bottom: pixel(rect.bottom) };
  }

  // Sample the exact nodes and visibility decisions from the adapter's probe.
  // Coordinates are CSS pixels relative to the document viewport, including for nested scrollers.
  function sample({ view, scrollContext, candidates, visible, rejections }) {
    try {
      const recorder = globalThis.AkuDiagnosticRecorder.create("readiness_layout");
      recorder.advance("sample");
      const records = [];
      const sampled = new Set();
      function take(element, isVisible) {
        if (sampled.has(element)) return;
        sampled.add(element);
        const tag = element.tagName?.toLowerCase();
        const role = element.getAttribute("role");
        const reasons = rejections.get(element);
        records.push({
          tag: tags.has(tag) ? tag : "other",
          role: role == null ? null : roles.has(role) ? role : "other",
          visible: isVisible,
          bounds: bounds(element.getBoundingClientRect()),
          childElementCount: Number.isSafeInteger(element.childElementCount) ? element.childElementCount : null,
          busy: Boolean(element.closest?.('[aria-busy="true"]') ||
            element.matches?.('[role="progressbar"]') || element.querySelector('[role="progressbar"], [aria-busy="true"]')),
          hasLink: Boolean(element.matches?.("a[href]") || element.querySelector("a[href]")),
          hasTime: Boolean(element.querySelector("time")),
          hasMedia: Boolean(element.querySelector("img, video, picture")),
          missing: missingFields.filter(key => reasons?.[key] === true),
        });
      }
      for (const element of visible) {
        if (records.length >= sampleLimit) break;
        take(element, true);
      }
      for (const element of candidates) {
        if (records.length >= sampleLimit) break;
        take(element, false);
      }
      const nested = scrollContext !== view;
      const scroll = nested
        ? { kind: "element", x: pixel(scrollContext.scrollLeft), y: pixel(scrollContext.scrollTop),
            bounds: bounds(scrollContext.getBoundingClientRect()) }
        : { kind: "window", x: pixel(view.scrollX), y: pixel(view.scrollY) };
      if (records.length < candidates.length) recorder.incomplete();
      recorder.completed("sample");
      const snapshot = recorder.snapshot();
      return { schemaVersion: 1, ...snapshot.location, complete: snapshot.complete,
        viewport: { width: pixel(view.innerWidth), height: pixel(view.innerHeight),
          scrollX: pixel(view.scrollX), scrollY: pixel(view.scrollY) },
        scroll, candidateCount: candidates.length, samples: records };
    } catch {
      // A disappearing document or unavailable recorder must never change capture admission.
      return null;
    }
  }
  globalThis.AkuReadinessLayout = Object.freeze({ sample });
})();
