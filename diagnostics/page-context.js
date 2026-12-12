(() => {
  if (globalThis.AkuPageDiagnostics) return;

  function route(source, url) {
    const policy = globalThis.AkuSourceFeedRoutes.routes[source];
    if (!policy?.hostnames.includes(url.hostname)) return "other_host";
    if (policy.preloadPath?.test(url.pathname)) return "preload";
    if (policy.canonicalFeedPath.test(url.pathname)) return "feed";
    if (policy.managedFeedRedirectPath?.test(url.pathname)) return "feed_variant";
    if (/^\/(?:404|not-found|page-not-found)\/?$/i.test(url.pathname)) return "not_found";
    if (/^\/(?:login|uas\/login|authwall|accounts\/login|i\/flow\/login)(?:\/|$)/i.test(url.pathname)) return "login";
    if (/^\/(?:checkpoint|challenge)(?:\/|$)/i.test(url.pathname)) return "checkpoint";
    return "other";
  }

  // Navigation Timing describes the document, even after a client-side route change.
  function navigation(view, source) {
    try {
      const entries = view.performance.getEntriesByType("navigation");
      if (entries.length !== 1) return null;
      const entry = entries[0];
      const initial = new URL(entry.name);
      const current = view.location;
      if (initial.origin !== current.origin) return null;
      const status = entry.responseStatus;
      return {
        route: route(source, initial),
        matchesCurrent: initial.pathname === current.pathname && initial.search === current.search,
        httpStatus: Number.isInteger(status) && status >= 200 && status <= 599 ? status : null,
      };
    } catch {
      return null;
    }
  }

  function noticeFor(text) {
    if (/^(?:404|page (?:was )?not found|this page (?:doesn.t exist|isn.t available)|halaman (?:ini )?tidak ditemukan)\b/i.test(text)) return "not_found";
    if (/^(?:something went wrong|an error occurred|terjadi kesalahan|ada yang salah|we.re having trouble)\b/i.test(text)) return "error";
    if (/^(?:sign in|log in|masuk)(?: to .+)?$/i.test(text)) return "login";
    if (/^(?:security verification|verify (?:your identity|you are human)|verifikasi keamanan)\b/i.test(text)) return "verification";
    if (/^(?:loading|memuat)[.… ]*$/i.test(text)) return "loading";
    return null;
  }

  // Bound traversal even when an inactive feed contains thousands of descendants.
  function inspectViewport(doc, visible) {
    const walker = doc.createTreeWalker(doc.body, 1);
    const counts = { text: 0, links: 0, buttons: 0, media: 0, frames: 0, progress: 0 };
    let notice = null;
    let checked = 0;
    let node = walker.nextNode();
    while (node && checked < 240) {
      checked++;
      if (visible(node)) {
        if (node.matches("iframe")) counts.frames++;
        if (node.matches("img,svg,video,canvas")) counts.media++;
        if (node.matches('a[href],[role="link"]')) counts.links++;
        if (node.matches('button,[role="button"]')) counts.buttons++;
        if (node.matches('progress,[role="progressbar"]')) counts.progress++;
        if (node.matches('input[type="password"]')) notice = "login";
        for (let i = 0; i < Math.min(4, node.childNodes.length); i++) {
          const child = node.childNodes[i];
          if (child.nodeType !== 3) continue;
          const text = child.data.slice(0, 180).trim();
          if (!text) continue;
          counts.text++;
          if (!notice && !node.closest('article,[role="article"],[role="feed"],nav,button,a')) {
            notice = noticeFor(text);
          }
        }
      }
      if (doc.defaultView.getComputedStyle(node).display === "none") {
        while (!walker.nextSibling() && walker.parentNode()) {
          if (walker.currentNode === doc.body) break;
        }
        node = walker.currentNode === doc.body ? null : walker.currentNode;
      } else {
        node = walker.nextNode();
      }
    }
    return { notice, counts, checked, truncated: Boolean(node) };
  }

  function surface(node) {
    if (!node) return "unknown";
    if (node.closest('dialog,[role="dialog"],[aria-modal="true"]')) return "dialog";
    if (node.matches("iframe")) return "frame";
    if (node.closest('[role="alert"]')) return "alert";
    if (node.closest('article,[role="article"],[role="feed"]')) return "feed_region";
    if (node.closest('main,[role="main"]')) return "main";
    if (node.matches("body,html")) return "background";
    if (node.closest('button,[role="button"],a[href]')) return "control";
    if (node.matches("img,svg,video,canvas")) return "media";
    if (node.shadowRoot) return "shadow_host";
    if (["div", "section", "span", "p"].includes(node.localName)) return node.localName;
    return "other";
  }

  function sample(view, source, visible, visibleCandidates) {
    try {
      if (view.top !== view) return null;
      const recorder = globalThis.AkuDiagnosticRecorder.create("page_context");
      recorder.advance("sample");
      const doc = view.document;
      const centerColumn = [0.25, 0.5, 0.75].map(y =>
        surface(doc.elementFromPoint(view.innerWidth / 2, view.innerHeight * y)));
      const { notice, ...viewport } = inspectViewport(doc, visible);
      const documentNavigation = navigation(view, source);
      if (!documentNavigation || documentNavigation.httpStatus == null) recorder.incomplete();
      const current = route(source, view.location);
      recorder.completed("sample");
      const snapshot = recorder.snapshot();
      return {
        schemaVersion: 1, ...snapshot.location, complete: snapshot.complete,
        route: current, documentNavigation, centerColumn, notice, viewport,
        visibleCandidates: Number.isSafeInteger(visibleCandidates) ? visibleCandidates : null,
      };
    } catch {
      // Diagnostic availability must not affect page admission or capture.
      return null;
    }
  }
  globalThis.AkuPageDiagnostics = Object.freeze({ sample, route });
})();
