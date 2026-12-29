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

  // Only classify an explicit opacity change on the transparent element.
  // Keep keyframe values local to this call. Do not request a rendering frame:
  // a pending callback can itself affect the clock of a hidden document.
  function opacitySample(animations, element, timeline) {
    if (!animations) return { state: "unavailable" };
    let candidate;
    for (const animation of animations) {
      const effect = animation.effect;
      if (effect?.target !== element || effect.pseudoElement) continue;
      const frames = effect.getKeyframes();
      if (frames.length > 64) return { state: "unavailable" };
      const alpha = frames.filter(frame => Object.hasOwn(frame, "opacity"));
      if (!alpha.length) continue;
      if (candidate) return { state: "multiple" };
      candidate = { animation, effect, frames, varying: alpha.some(frame => frame.opacity !== alpha[0].opacity) };
    }
    if (!candidate) return { state: "none" };
    if (!candidate.varying) return { state: "indeterminate" };
    const { animation, effect } = candidate;
    if (!timeline) return { state: "unavailable" };
    if (animation.timeline !== timeline) return { state: "other_timeline" };
    if (animation.pending) return { state: "pending" };
    if (animation.playState !== "running") {
      return { state: animation.playState === "paused" ? "paused" : "inactive" };
    }
    const { playbackRate, currentTime } = animation;
    if (!Number.isFinite(playbackRate) || !Number.isFinite(currentTime)) return { state: "unavailable" };
    if (playbackRate === 0) return { state: "zero_rate" };
    return { state: "running", animation, effect, time: currentTime, playbackRate, frames: candidate.frames };
  }

  // Compare against the isolated IG7 reveal. These are structural categories,
  // never a prediction of the next frame or permission to act on the dialog.
  const frameFields = new Set(["offset", "computedOffset", "easing", "composite", "opacity"]);
  function effectKind(animation) {
    if (typeof CSSAnimation === "function" && animation instanceof CSSAnimation) return "css_animation";
    if (typeof CSSTransition === "function" && animation instanceof CSSTransition) return "css_transition";
    if (typeof Animation === "function" && animation instanceof Animation &&
        typeof CSSAnimation === "function" && typeof CSSTransition === "function") return "other_animation";
    return "unknown";
  }

  function opacityPath(frames) {
    if (frames.length > 8) return "over_limit";
    if (frames.length < 2 || frames.some(f => !Object.hasOwn(f, "opacity")) ||
        frames[0].computedOffset !== 0 || frames.at(-1).computedOffset !== 1) return "implicit";
    const values = frames.map(f => typeof f.opacity === "string" && f.opacity.trim() ? Number(f.opacity) : NaN);
    if (!values.every(Number.isFinite)) return "unknown";
    if (values[0] !== 0 || values.at(-1) !== 1) return "other_endpoints";
    return values.some((v, i) => i && v < values[i - 1]) ? "non_monotonic" : "rise";
  }

  function effectProfile({ animation, effect, frames, playbackRate }, count) {
    const kind = effectKind(animation);
    const properties = frames.every(f => Object.keys(f).every(k => frameFields.has(k))) ? "opacity_only" : "mixed";
    const path = opacityPath(frames);
    let timing;
    try { timing = effect.getComputedTiming(); } catch { /* Preserve the clock evidence. */ }
    const { duration, delay, endDelay, direction, fill, iterations, iterationStart } = timing ?? {};
    const profile = {
      kind, properties, path,
      effects: count === 1 ? "single" : "multiple",
      duration: !Number.isFinite(duration) || duration < 0 ? "unknown" :
        duration === 0 ? "zero" : duration <= 500 ? "up_to_500ms" : "longer",
      delay: !Number.isFinite(delay) || !Number.isFinite(endDelay) ? "unknown" :
        delay === 0 && endDelay === 0 ? "none" : "present",
      direction: ["normal", "reverse", "alternate", "alternate-reverse"].includes(direction) ? direction : "unknown",
      fill: ["none", "both", "forwards", "backwards", "auto"].includes(fill) ? fill : "unknown",
      iterations: iterations === Infinity ? "infinite" :
        !Number.isFinite(iterations) || !Number.isFinite(iterationStart) ? "unknown" :
        iterations === 1 && iterationStart === 0 ? "single" : "other",
      rate: playbackRate === 1 ? "unit" : playbackRate < 0 ? "reverse" : "other",
    };
    const matches = kind === "css_animation" && count === 1 && properties === "opacity_only" &&
      path === "rise" && profile.duration === "up_to_500ms" && profile.delay === "none" &&
      direction === "normal" && fill === "both" && profile.iterations === "single" && playbackRate === 1;
    profile.shape = Object.values(profile).includes("unknown") ? "unknown" : matches ? "match" : "different";
    return profile;
  }

  function observeControls(record, element, controls) {
    if (!controls) return "unknown";
    if (controls.length !== 2 || controls.some(b => b.localName !== "button")) return "not_native_pair";
    if (!record.buttons) record.buttons = new WeakMap(controls.map((b, i) => [b, i]));
    if (controls.some((b, i) => record.buttons.get(b) !== i)) return "changed";
    return controls.every(b => element.contains(b)) ? "inside" : "outside";
  }

  function observeProfile(record, sample, animations, element, controls) {
    // Keep only fixed categories and weak identities across the existing probes.
    // A later return to the original shape or pair cannot erase a change.
    if (record.profile?.shape !== "changed") {
      let next;
      try { next = effectProfile(sample, animations.length); }
      catch { next = { shape: "unknown" }; }
      const previous = record.profile;
      const changed = previous && (Object.keys(previous).length !== Object.keys(next).length ||
        Object.keys(previous).some(k => previous[k] !== next[k]));
      record.profile = changed ? { shape: "changed" } : next;
    }
    if (record.controls !== "changed") {
      let state;
      try { state = observeControls(record, element, controls); }
      catch { state = "unknown"; }
      record.controls = record.controls && record.controls !== state ? "changed" : state;
    }
  }

  // Narrower than the path-wide clock. Require the same obstruction for
  // the full series and never infer a stall across an observation gap.
  function observeRendering(run, blocker, element, animations, controls) {
    if (!run.count && blocker?.reason === "transparent") {
      run.rendering = { depth: blocker.depth };
    }
    const record = run.rendering;
    if (!record) return;
    if (blocker?.reason !== "transparent" || blocker.depth !== record.depth) {
      run.rendering = undefined;
      return;
    }
    let timeline, time;
    try {
      timeline = document.timeline;
      time = timeline.currentTime;
    } catch { /* Missing document time is not evidence of a stopped clock. */ }
    if (!Number.isFinite(time)) record.documentClock = "unknown";
    else if (!run.count) record.documentClock = "unchanged";
    else if (record.documentClock === "unchanged" && record.time !== time) record.documentClock = "moved";
    record.time = time;

    let sample;
    try { sample = opacitySample(animations, element, timeline); }
    catch { sample = { state: "unavailable" }; }
    if (!run.count) {
      record.state = sample.state;
      if (sample.state === "running") {
        record.identity = new WeakSet([sample.animation, sample.effect]);
        record.animationTime = sample.time;
        record.animationClock = "unchanged";
      }
    } else if (record.state !== sample.state || (record.state === "running" &&
        (!record.identity.has(sample.animation) || !record.identity.has(sample.effect)))) {
      record.state = "changed";
    } else if (record.state === "running" && record.animationTime !== sample.time) {
      record.animationClock = "moved";
    }
    if (record.state === "running" && record.documentClock === "unchanged" && record.animationClock === "unchanged") {
      observeProfile(record, sample, animations, element, controls);
    } else {
      record.profile = undefined;
    }
  }

  // Compare only the same animation on the same wrapper, never a spinner
  // elsewhere in the modal. A moving clock does not prove an opacity change.
  function animationSample(path, previous, blocker) {
    const clocks = new WeakMap();
    let blockerAnimations;
    let state = "none", progress = false, comparable = false;
    for (const [depth, el] of path.entries()) {
      const animations = el.getAnimations?.();
      if (!animations || animations.length > 8) return { state: "unavailable" };
      if (depth === blocker?.depth) blockerAnimations = animations;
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
    return { clocks, state, progress, comparable, blockerAnimations };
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
      try { motion = animationSample(path, run.clocks, blocker); }
      catch { motion = { state: "unavailable" }; }
      observeRendering(run, blocker, path[blocker?.depth], motion.blockerAnimations, match.controls);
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

    function finish(start, probes, notification, pilot) {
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
      const recording = run.rendering;
      if (recording) {
        summary.rendering = {
          depth: recording.depth, documentClock: recording.documentClock, opacityAnimation: recording.state,
          animationClock: recording.state === "running" ? recording.animationClock : "unknown",
        };
        if (recording.profile) {
          summary.rendering.profile = { ...recording.profile, controls: recording.controls };
          if (pilot && notification && recording.controls === "inside") {
            try { bindRenderProbe(run, recording, locate, pilot); }
            catch { /* A missing probe never authorizes a move. */ }
          }
        }
      }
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

  // Keep identities in this isolated document for one short-lived readback.
  // Neither the capture nor the service worker receives any page data here.
  function bindRenderProbe(run, record, locate, { attempt, initialFeed, deadline, verify, pair }) {
    const until = Math.min(deadline, Date.now() + 5_000);
    if (!attempt || !initialFeed?.main || !Number.isFinite(until) || Date.now() >= until) return;
    const { dialog, text, controls } = locate();
    const original = text.data;
    const language = /^(turn|get)\s/i.test(original.trim()) ? "en" : "id";
    const labels = controls.map(b => b.textContent);
    const box = inspect(text, dialog).path[record.depth];
    const [animation] = box.getAnimations();
    if (!record.identity?.has(animation) || !record.identity.has(animation.effect)) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let started = false, cancelled = false, ended = false, finished = false, resolved = false;
    let frames = false, scheduled = false, frame;
    const timer = setTimeout(cleanup, until - Date.now());
    function cleanup() {
      clearTimeout(timer);
      controller.abort();
      if (frame != null) cancelAnimationFrame(frame);
      if (globalThis.AkuInstagramRenderProbe === probe) delete globalThis.AkuInstagramRenderProbe;
    }
    function check() {
      if (scheduled || controller.signal.aborted || !ended || !finished || !resolved) return;
      scheduled = true;
      frame = requestAnimationFrame(first => {
        frame = requestAnimationFrame(second => { frames = second > first; });
      });
    }
    const cancel = () => { cancelled = true; };
    window.addEventListener("focus", cancel, options);
    window.addEventListener("pagehide", cancel, options);
    animation.addEventListener("cancel", cancel, options);
    box.addEventListener("animationend", e => {
      if (started && e.isTrusted && e.target === box && e.animationName === animation.animationName) {
        ended = true;
        check();
      }
    }, options);
    animation.addEventListener("finish", e => {
      if (started && e.isTrusted && e.target === animation) {
        finished = true;
        check();
      }
    }, options);
    animation.finished.then(() => { resolved = true; check(); }, cancel);

    function probe(id, stage) {
      if (id !== attempt) return "unverified";
      let retain = false;
      try {
        const match = locate();
        if (cancelled || Date.now() >= until || match?.dialog !== dialog || match.text !== text ||
            original !== text.data || !run.identity.has(text) || !dialog.contains(document.activeElement) ||
            initialFeed.doc !== document.scrollingElement || initialFeed.main !== document.querySelector("main") ||
            !initialFeed.main.isConnected || match.controls.length !== 2 ||
            match.controls.some((b, i) => record.buttons.get(b) !== i || labels[i] !== b.textContent ||
              !box.contains(b))) return "unverified";
        const layout = inspect(text, dialog);
        if (!layout || layout.path.length !== run.length ||
            layout.path.some((el, depth) => run.identity.get(el) !== depth)) return "unverified";
        if (stage === "before" && !started) {
          const list = box.getAnimations();
          const sample = opacitySample(list, box, document.timeline);
          const trace = {};
          if (list.length !== 1 || sample.state !== "running" || sample.animation !== animation ||
              !record.identity.has(sample.effect) || sample.time !== record.animationTime ||
              document.timeline.currentTime !== record.time || layout.blocker?.depth !== record.depth ||
              layout.blocker.reason !== "transparent" || verify(dialog, trace) ||
              trace.phase !== "prompt" || trace.reason !== "not_rendered" || !pair(dialog, language, {}, false)) {
            return "unverified";
          }
          retain = started = true;
          return "ready";
        }
        if (!started || stage !== "after") return "unverified";
        if (layout.blocker) return "still_hidden";
        if (!frames || document.timeline.currentTime <= record.time || layout.opacity[record.depth] !== 1 ||
            box.getAnimations().length) return "unverified";
        return verify(dialog, {}) && controls.every(button => {
          const r = button.getBoundingClientRect();
          return r.width > 0 && r.height > 0 &&
            button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        }) ? "eligible" : "rendered_ineligible";
      } catch { return "unverified"; }
      finally { if (!retain) cleanup(); }
    }
    globalThis.AkuInstagramRenderProbe = probe;
  }
  globalThis.AkuInstagramNotification = Object.freeze({ obstruction, createSampler });
})();
