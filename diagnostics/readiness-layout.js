(() => {
  if (globalThis.AkuReadinessLayout) return;

  const sampleLimit = 6;
  const childLimit = 8;
  const displayValues = new Set(["none", "contents", "block", "inline", "inline-block", "flex", "inline-flex",
    "grid", "inline-grid", "list-item", "table", "flow-root"]);
  const tags = new Set(["article", "section", "li", "div", "a", "main"]);
  const roles = new Set(["article", "listitem", "link", "region", "progressbar", "status"]);
  const missingFields = ["missingAuthor", "missingText", "missingPermalink", "missingMediaOrQuote"];
  const pixel = value => Number.isFinite(value) ? Math.round(value) : null;
  function bounds(rect) {
    return { left: pixel(rect.left), top: pixel(rect.top), right: pixel(rect.right), bottom: pixel(rect.bottom) };
  }

  // A zero box alone cannot distinguish a collapsed child from a suppressed subtree.
  function inspectLayoutAncestors(element, view) {
    if (!view.getComputedStyle) return null;
    let parent = element.parentElement;
    const result = { checked: 0, firstBox: null, firstZeroBox: null, visuallyHidden: null, suppressed: null };
    while (parent && result.checked < 32) {
      const depth = ++result.checked;
      const style = view.getComputedStyle(parent);
      const rect = parent.getBoundingClientRect();
      const tag = parent.tagName?.toLowerCase();
      const location = { depth, tag: tags.has(tag) || tag === "body" || tag === "html" ? tag : "other" };
      if (rect.width > 0 && rect.height > 0) result.firstBox ??= location;
      else result.firstZeroBox ??= location;
      if (style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") {
        result.visuallyHidden ??= { ...location, reason: style.opacity === "0" ? "transparent" : "visibility_hidden" };
      }
      if (style.display === "none" || style.contentVisibility === "hidden") {
        result.suppressed = { ...location, reason: style.display === "none" ? "display_none" : "content_visibility_hidden" };
        return { ...result, stop: "suppressed" };
      }
      parent = parent.parentElement;
    }
    return { ...result, stop: parent ? "depth_limit" : "root" };
  }

  // Sample the exact nodes and visibility decisions from the adapter's probe.
  // Coordinates are CSS pixels relative to the document viewport, including for nested scrollers.
  function sample({ view, scrollContext, candidates, visible, rejections, childVisible, inspectPermalinkWrapper, inspectArticleLinks }) {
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
        const display = view.getComputedStyle?.(element)?.display;
        const children = element.children;
        const checked = Math.min(children?.length ?? 0, childLimit);
        let visibleChildren = 0;
        for (let i = 0; i < checked; i++) {
          if (childVisible(children[i])) visibleChildren++;
        }
        const wrapper = inspectPermalinkWrapper?.(element);
        const rect = element.getBoundingClientRect();
        const ancestors = !isVisible && (rect.width === 0 || rect.height === 0) ? inspectLayoutAncestors(element, view) : null;
        const articleLinks = inspectArticleLinks?.(element);
        records.push({
          tag: tags.has(tag) ? tag : "other",
          role: role == null ? null : roles.has(role) ? role : "other",
          visible: isVisible,
          display: display == null ? null : displayValues.has(display) ? display : "other",
          childrenInViewport: children ? { checked, visible: visibleChildren, complete: checked === children.length } : null,
          ...(wrapper ? { permalinkWrapper: wrapper } : {}),
          ...(ancestors ? { layoutAncestors: ancestors } : {}),
          ...(articleLinks ? { articleLinks } : {}),
          bounds: bounds(rect),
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
