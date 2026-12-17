import { createReuseProbe } from "./reader-reuse-probe.js";

// Runs in the isolated world of the top document. Return only a classification.
// A retry is pinned to the same Chrome document, never just the current tab ID.
export function inspectReaderDocument(expected, source, retryUntil) {
  if (document.visibilityState !== "visible") return "hidden";
  const target = new URL(expected);
  const here = new URL(location.href);
  const path = url => decodeURIComponent(url.pathname).replace(/\/$/, "");
  if (here.origin !== target.origin || path(here) !== path(target) ||
      (source === "facebook" && here.search !== target.search)) return "other";
  if (!document.body) return "loading";

  const visible = node => {
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight &&
      box.right > 0 && box.left < innerWidth &&
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const has = (root, selectors) => [...root.querySelectorAll(selectors)].some(visible);
  if (has(document, 'input[type="password"], [role="dialog"] form, iframe[src*="captcha"]')) return "restricted";
  const selectors = {
    x: 'article[data-testid="tweet"]',
    linkedin: '[data-view-name="feed-full-update"], .feed-shared-update-v2, main article',
    facebook: '[role="article"], article, [role="main"] [data-ad-preview="message"]',
    instagram: 'article, main [role="presentation"] video, main video',
  };
  const postKey = url => source === "instagram"
    ? url.pathname.match(/^\/(?:p|reel|tv)\/([^/]+)/)?.[1]
    : url.searchParams.get("story_fbid") || url.searchParams.get("fbid") ||
      url.pathname.match(/\/(?:posts|videos|reel|permalink)\/([^/]+)/)?.[1];
  let matched = false;
  for (const card of document.querySelectorAll(selectors[source])) {
    if (!visible(card)) continue;
    if (source === "x") {
      const id = target.pathname.match(/\/status\/(\d+)/)?.[1];
      const link = card.querySelector("time")?.closest("a[href]");
      if (!id || !link || new URL(link.href).pathname.match(/\/status\/(\d+)/)?.[1] !== id) continue;
    }
    if (source === "linkedin") {
      const id = decodeURIComponent(target.pathname).match(/activity[:-](\d+)/)?.[1];
      const actual = (card.dataset.urn || card.dataset.id || "").match(/activity:(\d+)/)?.[1];
      if (id && actual && id !== actual) continue;
    }
    if (source === "instagram" || source === "facebook") {
      // A nested video or message can also be a standalone selector match.
      // Check its owning article's timestamp before accepting either form.
      const article = card.closest("article, [role='article']") ?? card;
      const link = article.querySelector("time")?.closest("a[href]");
      const id = postKey(target);
      const actual = link?.href && postKey(new URL(link.href, here));
      if (id && actual && id !== actual) continue;
    }
    matched = true;
    const text = {
      x: '[data-testid="tweetText"]',
      linkedin: '.update-components-text, .feed-shared-update-v2__description, [data-testid="expandable-text-box"]',
      facebook: '[data-ad-preview="message"], [data-ad-comet-preview="message"]',
      instagram: "h1, [data-testid='post-caption']",
    };
    const owned = node => !node.closest("header, nav, [role='banner'], [data-testid='UserAvatar-Container'], [data-comment-id], [data-commentid]") &&
      (node === card || node.closest(selectors[source]) === card);
    const readable = node => owned(node) && visible(node) && node.innerText?.trim() &&
      (source !== "instagram" || !node.closest("a, time, button, [role='button']"));
    const media = node => owned(node) && visible(node) && (node.videoWidth > 0 ||
      (node.naturalWidth > 80 && node.getBoundingClientRect().width >= 100));
    if ((card.matches(text[source]) && readable(card)) || [...card.querySelectorAll(text[source])].some(readable) ||
        media(card) || [...card.querySelectorAll('video, img:not([role="presentation"])')].some(media)) return "ready";
  }

  // Leave slow, interactive, signed-out and nonempty pages alone.
  if (document.readyState === "loading" || document.querySelector('[role="progressbar"], [aria-busy="true"]')) return "loading";
  if (matched) return "card_only";
  if (document.body.innerText.trim()) return "unmatched_text";
  if (document.readyState !== "complete" || here.href !== target.href || !document.hasFocus() ||
      document.querySelector(
        'input, textarea, [contenteditable], form, iframe, button, a[href], img, video, svg, canvas, [role="progressbar"], [aria-busy="true"]'
      )) return "loading";
  if (retryUntil && Date.now() < retryUntil) {
    location.reload();
    return "retrying";
  }
  return "blank";
}

export async function waitForReaderContent(api, binding, expected, source, {
  clock = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), current = () => true, reuseTrace,
} = {}) {
  const start = clock();
  const prefix = new URL(expected).origin + "/";
  let unavailable = 0;
  const deadline = start + 10_000;
  const { tabId, windowId, readerMode } = binding;
  // Only Sidecar's verified lease-release acknowledgement enables extended
  // reuse observation. Older hosts and ordinary opens keep the short path.
  const observing = readerMode === "reuse" && binding.observeReuse === true;
  const timed = observing || (binding.observeFirst === true && (readerMode === "window" || readerMode === "tab"));
  const sampleReuse = createReuseProbe(api, binding, reuseTrace, current, clock);
  let observedDocument, firstVisibleMs = -1, firstReadyMs = -1;
  // A new document can briefly lag window activation. Observe it without
  // restoring the window, stealing focus or extending the original deadline.
  let hiddenSince, hiddenDocument, firstHiddenMs, hiddenSamples = 0, recovered = false;
  let blankSince = 0, blankDocument, retry = "none", last = "loading";
  const finish = (state, reason = state, stop = state) => ({
    state, readerMode, reason, retry, attempted: retry === "issued", waitMs: Math.max(0, clock() - start),
    ...(timed ? { timing: { firstVisibleMs, firstReadyMs, stop } } : {}),
    ...(hiddenSamples ? { visibility: { firstHiddenMs, hiddenSamples, recovered } } : {}),
  });
  // A renderer can hang even when tabs.update returned. Bound each API wait too.
  async function bounded(promise, limit = 1000) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Reader probe timed out")), Math.max(1, Math.min(limit, deadline - clock())));
      })]);
    } finally { clearTimeout(timer); }
  }
  async function hiddenResult() {
    if (!api.windows?.get || clock() >= deadline) return finish("hidden");
    try {
      const [current, tab] = await bounded(Promise.all([api.windows.get(windowId), api.tabs.get(tabId)]), 200);
      if (tab.windowId !== windowId || !tab.active || (tab.pendingUrl && tab.pendingUrl !== expected) ||
          (tab.url && tab.url !== expected)) return finish("left");
      if (current?.id === windowId && current.state === "minimized") return finish("hidden", "minimized", "minimized");
    } catch { /* Missing evidence cannot establish minimization. */ }
    return finish("hidden");
  }
  while (clock() < deadline) {
    if (!current()) return finish("left", "left", "superseded");
    let tab, reader;
    try {
      [tab, reader] = await bounded(Promise.all([
        api.tabs.get(tabId), observing ? api.windows.get(windowId) : null,
      ]));
    } catch { return finish("unverified", "tab_unavailable"); }
    if (!current()) return finish("left", "left", "superseded");
    if (tab.windowId !== windowId || !tab.active) return finish("left");
    if (tab.pendingUrl && tab.pendingUrl !== expected) return finish("left");
    if (observing) {
      if (reader?.id !== windowId || tab.url !== expected || tab.pendingUrl) return finish("left");
      if (reader.state === "minimized") return finish("hidden", "minimized", "minimized");
      if (clock() >= deadline) break;
    }
    // A cold window may still expose the local marker before the post commits.
    if (clock() - start >= 900 && tab.status === "complete" && !tab.pendingUrl) {
      if (!tab.url) return finish("unverified", "url_unavailable");
      if (!tab.url.startsWith(prefix)) return finish("left");
    }
    if (tab.url?.startsWith(prefix) && !tab.pendingUrl) {
      try {
        const [frame] = await bounded(api.scripting.executeScript({
          target: { tabId }, injectImmediately: true, func: inspectReaderDocument, args: [expected, source, 0],
        }));
        // A newer click can reuse the exact tab and document during this probe.
        if (!current()) return finish("left", "left", "superseded");
        if (observing) {
          if (!frame?.documentId) return finish("unverified", "probe_failed");
          observedDocument ??= frame.documentId;
          if (frame.documentId !== observedDocument) return finish("left", "left", "document_changed");
          if (sampleReuse) await sampleReuse(frame, reader, bounded, deadline);
          if (!current()) return finish("left", "left", "superseded");
          if (clock() >= deadline) break;
        }
        unavailable = 0;
        last = frame?.result ?? "probe_failed";
        if (retry === "none" && last === "blank" && frame.documentId && tab.url === expected &&
            tab.status === "complete" && (readerMode === "window" || readerMode === "tab")) {
          if (blankDocument !== frame.documentId) {
            blankDocument = frame.documentId;
            blankSince = clock();
          } else if (clock() - blankSince >= 4000 && deadline - clock() > 2000) {
            // An interrupted injection may have reloaded. Never retry it again.
            retry = "unknown";
            const [check] = await bounded(api.scripting.executeScript({
              target: { tabId, documentIds: [blankDocument] }, injectImmediately: true,
              func: inspectReaderDocument, args: [expected, source, clock() + 500],
            }));
            if (check?.result === "retrying") retry = "issued";
            else if (check?.result) {
              retry = "skipped";
              last = check.result;
            }
          }
        } else blankDocument = undefined;
        if (last === "hidden") {
          if (hiddenSince === undefined || hiddenDocument !== frame.documentId) {
            hiddenDocument = frame.documentId;
            hiddenSince = clock();
          }
          firstHiddenMs ??= hiddenSince - start;
          hiddenSamples++;
          if (!observing && clock() - hiddenSince >= 900) return hiddenResult();
        } else {
          if (timed && ["ready", "loading", "blank", "card_only", "unmatched_text", "restricted"].includes(last)) {
            const elapsed = Math.max(0, clock() - start);
            if (firstVisibleMs < 0) firstVisibleMs = elapsed;
            if (last === "ready") firstReadyMs = elapsed;
          }
          if (hiddenSamples && ["ready", "loading", "blank", "card_only", "unmatched_text"].includes(last)) recovered = true;
          hiddenSince = undefined;
          if (["ready", "other", "restricted"].includes(last)) return finish(last);
        }
      } catch {
        hiddenSince = undefined;
        // A document can disappear during a navigation, including our one retry.
        blankDocument = undefined;
        if (++unavailable >= 3 && tab.status === "complete") return finish("unverified", "probe_failed");
        last = "probe_failed";
      }
    } else {
      last = "navigation";
      hiddenSince = undefined;
      blankDocument = undefined;
    }
    await sleep(Math.min(300, Math.max(0, deadline - clock())));
  }
  if (last === "hidden") return finish("hidden", last, "deadline");
  return finish(last === "blank" ? "blank" : "unverified", last, "deadline");
}
