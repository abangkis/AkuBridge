(() => {
  if (globalThis.AkuExpansionDiagnostics) return;
  const length = text => Array.from(text ?? "").length;

  // Estimate visible non-whitespace glyphs by range centers. Keep viewport
  // clipping separate from layout clipping. Never retain text or rectangles.
  function geometry(root, excluded) {
    const doc = root.ownerDocument;
    const view = doc.defaultView;
    const walker = doc.createTreeWalker(root, 4); // SHOW_TEXT
    const range = doc.createRange();
    const counts = { checked: 0, unclipped: 0, inViewport: 0, truncated: false };
    let nodes = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++nodes > 128) { counts.truncated = true; break; }
      if (excluded.some(button => button.contains(node))) continue;
      let left = -Infinity, right = Infinity, top = -Infinity, bottom = Infinity;
      let hidden = false;
      let depth = 0;
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (++depth > 64) { counts.truncated = true; return counts; }
        const style = view.getComputedStyle(parent);
        if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") {
          hidden = true;
          break;
        }
        if (parent === doc.body || parent === doc.documentElement) break;
        const clipX = style.overflowX !== "visible";
        const clipY = style.overflowY !== "visible" || Number(style.webkitLineClamp) > 0;
        if (!clipX && !clipY) continue;
        const box = parent.getBoundingClientRect();
        if (clipX) { left = Math.max(left, box.left); right = Math.min(right, box.right); }
        if (clipY) { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
      }
      let offset = 0;
      for (const char of node.data) {
        const start = offset;
        offset += char.length;
        if (counts.checked >= 4096 || offset > 16384) { counts.truncated = true; return counts; }
        if (/\s/u.test(char)) continue;
        counts.checked++;
        if (hidden) continue;
        range.setStart(node, start);
        range.setEnd(node, offset);
        const rect = range.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        if (x < left || x >= right || y < top || y >= bottom) continue;
        counts.unclipped++;
        if (x >= 0 && x < view.innerWidth && y >= 0 && y < view.innerHeight) counts.inViewport++;
      }
    }
    return counts;
  }

  function create(card, adapter, readText, clock = () => performance.now()) {
    const recorder = globalThis.AkuDiagnosticRecorder.create("text_expansion");
    const primitives = globalThis.AkuCapturePrimitives;
    const started = clock();
    const samples = [];
    let original, baseline;
    function sample(phase) {
      if (samples.length >= 4) return;
      const ms = Math.round(clock() - started);
      recorder.advance(phase, { known: true, value: ms });
      try {
        if (!card.isConnected) throw new Error("Card detached");
        const root = primitives.findContentRoot(card, adapter);
        const more = primitives.findExpansionButton(card, adapter, "more");
        const less = primitives.findExpansionButton(card, adapter, "less");
        const selector = adapter.contentExpansion?.buttonSelector;
        const controls = selector ? [...card.querySelectorAll(selector)] : [more, less].filter(Boolean);
        const button = more ?? less ?? controls[0];
        const aria = button?.getAttribute("aria-expanded");
        const text = readText(root);
        if (phase === "before") { original = root; baseline = text; }
        const entry = { phase, ms, connected: true, sameRoot: original ? original === root : null,
          cardFallback: root === card, dom: length(root.textContent), inner: length(root.innerText),
          adapter: length(text), sameText: baseline === undefined ? null : baseline === text,
          height: Math.round(root.getBoundingClientRect().height), scrollHeight: root.scrollHeight,
          cardHeight: Math.round(card.getBoundingClientRect().height),
          control: more ? "more" : less ? "less" : button ? "other" : "none",
          ariaExpanded: aria === "true" ? true : aria === "false" ? false : null,
          focused: root.ownerDocument.hasFocus(), geometry: null };
        try {
          entry.geometry = geometry(root, controls);
          if (entry.geometry.truncated) recorder.incomplete();
        } catch { recorder.incomplete(); }
        samples.push(entry);
        recorder.completed(phase);
      } catch {
        recorder.incomplete();
        samples.push({ phase, ms, connected: card.isConnected === true });
      }
    }
    return Object.freeze({
      sample,
      snapshot() {
        const state = recorder.snapshot();
        return { schemaVersion: 1, ...state.location, complete: state.complete, samples: samples.slice() };
      },
    });
  }
  globalThis.AkuExpansionDiagnostics = Object.freeze({ create });
})();
