// Top-level Instagram Home, isolated world, document_start only. At this point
// ownership is unknown. Observe structure only. Never read page text, layout or
// style, wake the worker, or retain a list of mutations. The idle adapter must
// later identify the exact dialog and prompt in a verified managed capture.
(() => {
  "use strict";
  const home = "https://www.instagram.com/";
  if (self !== top || location.href !== home || globalThis.AkuInstagramNotificationStart) return;

  const limitMs = 15_000;
  const started = Date.now();
  const mark = () => ({ at: Date.now(), hidden: document.hidden });
  const selector = '[role="dialog"][aria-modal="true"]';
  let observer, expiry, reason, modal, first, attempt, timing;
  let changes = new WeakMap();
  let batches = 0, recordsLeft = 4096, elementsLeft = 16_384;
  const gap = status => ({ version: 1, status });

  function stop(status) {
    if (reason) return;
    reason = status;
    observer?.disconnect();
    clearTimeout(expiry);
    removeEventListener("pagehide", leave);
    removeEventListener("popstate", leave);
    removeEventListener("hashchange", leave);
    removeEventListener("focus", leave);
    modal = changes = timing = observer = null;
  }
  function leave() { stop("context_changed"); }

  // Inspect only inserted elements and relevant attribute changes. A full
  // document query on every mutation would slow down the hydration we measure.
  function candidate(node, stamp) {
    if (--elementsLeft < 0) return stop("limit");
    if (!node.matches(selector) || node === modal) return;
    if (modal) return stop("ambiguous");
    modal = node;
    first = stamp;
    observer.observe(modal, { subtree: true, characterData: true });
  }

  function observe(records) {
    try {
      if (reason || !records.length) return;
      if (location.href !== home || document.hasFocus()) return leave();
      if (Date.now() - started > limitMs) return stop("expired");
      if (++batches > 256 || (recordsLeft -= records.length) < 0) return stop("limit");
      if (!document.body) return;
      if (modal && !modal.isConnected) return stop("dialog_changed");
      const stamp = mark();
      const previous = modal;
      // The parser can report a parent and each nested insertion in the
      // same delivery. Their subtrees already reflect the final DOM.
      const scanned = records.length > 1 ? new WeakSet() : null;
      for (const record of records) {
        if (record.type === "characterData") {
          // An edited label cannot establish when the original wording appeared.
          changes.set(record.target, null);
        } else if (record.type === "attributes") {
          if (record.target === previous) return stop("dialog_changed");
          if (record.target.isConnected) candidate(record.target, stamp);
        } else {
          if ((recordsLeft -= record.addedNodes.length + record.removedNodes.length) < 0) return stop("limit");
          if (previous) {
            for (const node of record.removedNodes) {
              if (node.contains(previous)) return stop("dialog_changed");
            }
          }
          for (const node of record.addedNodes) {
            if (!node.isConnected) continue;
            if (previous?.contains(record.target) && changes.get(node) !== null) changes.set(node, stamp);
            if (node.nodeType !== 1 || scanned?.has(node)) continue;
            scanned?.add(node);
            candidate(node, stamp);
            if (reason) return;
            if (!node.firstElementChild) continue;
            const walk = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
            for (let child; (child = walk.nextNode());) {
              scanned?.add(child);
              candidate(child, stamp);
              if (reason) return;
            }
          }
        }
        if (reason) return;
      }
    } catch { stop("unavailable"); }
  }

  function phase(value, from, to) {
    return value < from ? "before" : value > to ? "after" : "during";
  }

  // Compare millisecond wall clocks, not performance.now() values from two
  // different realms. Elapsed times are relative to the window creation call.
  function compareWindow(window, origin, now, prompt) {
    const { requestAt, confirmedAt, initialState, foundMinimizedAt, paintStart, paintEnd } = window;
    const valid = at => Number.isSafeInteger(at) && origin <= at && at <= now;
    const result = {};
    if (valid(paintStart) && valid(paintEnd) && paintStart < paintEnd) {
      result.paint = phase(prompt, paintStart, paintEnd);
    }
    if (requestAt == null) {
      result.phase = initialState === "minimized" || valid(foundMinimizedAt) ? "already_minimized" : "not_requested";
      if (valid(foundMinimizedAt)) result.seenMinimizedMs = foundMinimizedAt - origin;
    } else if (!valid(requestAt) || !valid(confirmedAt) || confirmedAt < requestAt) {
      result.phase = "unverified";
    } else {
      result.phase = phase(prompt, requestAt, confirmedAt);
      result.requestMs = requestAt - origin;
      result.confirmedMs = confirmedAt - origin;
      result.fromRequestMs = prompt - requestAt;
      result.fromConfirmationMs = prompt - confirmedAt;
    }
    return result;
  }

  function measure(locate) {
    if (!reason) observe(observer.takeRecords());
    if (reason) return gap(reason);
    if (location.href !== home || document.hasFocus()) return gap("context_changed");
    const now = Date.now();
    const origin = timing.startedAt;
    if (now - started > limitMs) return gap("expired");
    const elapsed = performance.now();
    if (!Number.isSafeInteger(origin) || started < origin || now < started || now - origin > 60_000 ||
        !Number.isFinite(performance.timeOrigin) || performance.timeOrigin + 1 < origin ||
        !Number.isFinite(elapsed) || Math.abs(now - performance.timeOrigin - elapsed) > 50) return gap("clock_unverified");
    // A new Home document can have the very same URL as the leased one.
    if (!Number.isSafeInteger(timing.boundAt) || started > timing.boundAt || timing.boundAt > now) {
      return gap("document_unverified");
    }
    if (!modal) return gap("not_observed");
    const match = locate();
    if (!match || match.dialog !== modal || !modal.isConnected || !modal.contains(match.text)) {
      return gap("unconfirmed");
    }
    // The most recent insertion along this exact path is when the later
    // recognized text first existed inside this modal. Never backdate lazy text.
    let stamp = first, node = match.text;
    for (let depth = 0; node && node !== modal && depth < 160; depth++, node = node.parentNode) {
      if (!changes.has(node)) continue;
      const update = changes.get(node);
      if (!update) return gap("text_changed");
      if (update.at > stamp.at) stamp = update;
    }
    if (node !== modal || first.at < started || stamp.at > now) return gap("unconfirmed");
    return {
      version: 1, status: "observed",
      startMs: started - origin, dialogMs: first.at - origin, promptMs: stamp.at - origin,
      documentHidden: stamp.hidden,
      first: compareWindow(timing.first, origin, now, stamp.at),
      ...(timing.moved && { moved: compareWindow(timing.moved, origin, now, stamp.at) }),
    };
  }

  // The same isolated world must receive the original attempt and its result.
  // Only the bounded summary can leave this world. A retry cannot reuse it.
  globalThis.AkuInstagramNotificationStart = Object.freeze({
    bind(id, marks) {
      if (attempt || !id || !marks?.first) return false;
      attempt = id;
      if (!reason) timing = marks;
      return true;
    },
    take(id, locate) {
      if (!id || id !== attempt) return gap("document_unverified");
      try {
        return measure(locate);
      } catch {
        return gap("unavailable");
      } finally {
        stop("consumed");
      }
    },
  });

  try {
    if (document.readyState !== "loading" || document.body) return stop("late_start");
    if (document.hasFocus() || document.prerendering ||
        performance.getEntriesByType("navigation")[0]?.type !== "navigate") return leave();
    observer = new MutationObserver(observe);
    observer.observe(document, {
      subtree: true, childList: true, attributes: true, attributeFilter: ["role", "aria-modal"],
    });
    addEventListener("pagehide", leave);
    addEventListener("popstate", leave);
    addEventListener("hashchange", leave);
    addEventListener("focus", leave);
    expiry = setTimeout(() => stop("expired"), limitMs);
  } catch { stop("unavailable"); }
})();
