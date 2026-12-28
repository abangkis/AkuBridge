(() => {
  // Observation only. Never retain DOM nodes, text, CSS strings or animation
  // names in the trace. A path must end at the original modal.
  const maxDepth = 16;
  const maxProbes = 8;

  function inspect(text, dialog) {
    const path = [];
    let blocker;
    const opacity = [];
    for (let el = text.parentElement; el && path.length < maxDepth; el = el.parentElement) {
      const depth = path.length;
      const style = getComputedStyle(el);
      const alpha = Number(style.opacity);
      if (!Number.isFinite(alpha)) return null;
      opacity.push(alpha);
      // Visibility can be overridden on a descendant. Opacity cannot.
      if (style.display === "none") blocker ??= { reason: "display_none", depth };
      else if (style.contentVisibility === "hidden" && style.display !== "contents") {
        blocker ??= { reason: "content_hidden", depth };
      } else if (alpha === 0) blocker ??= { reason: "transparent", depth };
      else if (!depth && style.visibility !== "visible") blocker ??= { reason: "visibility_hidden", depth };
      path.push(el);
      if (el === dialog) return { path, blocker, opacity };
    }
    return null;
  }

  function obstruction(text, dialog) {
    try {
      const result = inspect(text, dialog);
      if (!result) return { reason: "path_incomplete" };
      return result.blocker ?? { reason: "unexplained" };
    } catch {
      return { reason: "unavailable" };
    }
  }

  // Compare only the same animation on the same wrapper, never a spinner
  // elsewhere in the modal. A moving clock does not prove an opacity change.
  function animationSample(path, previous) {
    const clocks = new WeakMap();
    let state = "none", progress = false, comparable = false;
    for (const [depth, el] of path.entries()) {
      const animations = el.getAnimations?.();
      if (!animations || animations.length > 8) return { state: "unavailable" };
      for (const animation of animations) {
        if (animation.effect?.target !== el || animation.effect.pseudoElement) continue;
        const time = animation.currentTime;
        if (Number.isFinite(time)) {
          clocks.set(animation, { depth, time });
          const prior = previous?.get(animation);
          if (prior?.depth === depth) {
            comparable = true;
            progress ||= prior.time !== time;
          }
        }
        const next = animation.pending ? "pending" : animation.playState === "running" ? "running" :
          animation.playState === "paused" ? "paused" : "other";
        state = state === "none" || state === next ? next : "mixed";
      }
    }
    return { clocks, state, progress, comparable };
  }

  function createSampler(locate, visibilityFailure) {
    let active;
    function sample(run) {
      const match = locate();
      if (!match) {
        if (run.count) run.interrupted = true;
        return;
      }
      const { text, dialog } = match;
      const layout = inspect(text, dialog);
      if (!layout) { run.incomplete = true; return; }
      const { path, opacity, blocker } = layout;
      if (run.identity && (!run.identity.has(text) || run.length !== path.length ||
          path.some((el, depth) => run.identity.get(el) !== depth))) {
        run.interrupted = true;
        return;
      }
      if (!run.identity) {
        run.identity = new WeakMap([[text, -1]]);
        path.forEach((el, depth) => run.identity.set(el, depth));
        run.length = path.length;
      }
      const time = performance.now();
      let motion;
      try { motion = animationSample(path, run.clocks); }
      catch { motion = { state: "unavailable" }; }
      run.clocks = motion.clocks;
      run.progress ||= motion.progress;
      run.comparable ||= motion.comparable;
      run.animation = motion.state;
      const state = blocker?.reason ?? (visibilityFailure(text, dialog, {}) ? "unverified" : "rendered");
      if (run.count) {
        run.increased ||= opacity.some((value, i) => value > run.opacity[i]);
        run.decreased ||= opacity.some((value, i) => value < run.opacity[i]);
        run.changed ||= run.last !== state;
      } else {
        run.first = state;
        run.firstAnimation = motion.state;
        run.since = time;
      }
      run.opacity = opacity;
      run.last = state;
      run.spanMs = Math.round(time - run.since);
      run.count++;
    }

    function observe({ start, index }) {
      if (!Number.isSafeInteger(start) || start <= 0) return;
      if (index === 1) active = { start, probes: 0, count: 0 };
      if (!active || start !== active.start) return;
      if (index !== active.probes + 1 || index > maxProbes) { active.incomplete = true; return; }
      active.probes++;
      try { sample(active); } catch { active.incomplete = true; }
    }

    function finish(start, probes, notification) {
      if (!active || active.start !== start) return;
      const run = active;
      active = undefined;
      if (!notification && !run.count) return;
      if (notification) {
        try { sample(run); } catch { run.incomplete = true; }
      } else run.interrupted = true;
      const summary = { version: 1, probes: run.probes, samples: run.count };
      if (run.incomplete || run.probes !== probes) return { ...summary, comparison: "incomplete" };
      if (run.interrupted) return { ...summary, comparison: "interrupted" };
      if (run.count < 2) return { ...summary, comparison: "insufficient" };
      return {
        ...summary, spanMs: run.spanMs, first: run.first, last: run.last,
        comparison: run.changed || run.increased || run.decreased ? "changed" : "unchanged",
        opacity: run.increased && run.decreased ? "varied" : run.increased ? "increased" :
          run.decreased ? "decreased" : "unchanged",
        firstAnimation: run.firstAnimation, lastAnimation: run.animation,
        clock: run.progress ? "moved" : run.comparable ? "unchanged" : "unknown",
      };
    }
    return Object.freeze({ observe, finish });
  }
  globalThis.AkuInstagramNotification = Object.freeze({ obstruction, createSampler });
})();
