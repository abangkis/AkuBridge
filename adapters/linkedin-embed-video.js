// Only a user-requested, single-cover recapture can reach this public document.
// The original UGC post and returned activity remain distinct identities.
(() => {
  const policy = "linkedin-embed-video-v1";
  const site = "https://www.linkedin.com";
  const maxBytes = 2_000_000;
  const clean = text => text.replace(/[\u200b\ufeff]/gu, "").normalize("NFC").replace(/\s+/gu, " ").trim();
  const excluded = 'script, style, template, svg, button, video, aside, footer, nav, [hidden], [aria-hidden="true"], [class*="comment__"], [class*="reactions"], [class*="social-action"], [class*="description__see-more"]';
  const bodySelector = 'p, [itemprop="articleBody"], [class*="__text"], [class*="description"], [class*="commentary"], [class*="share-content"]';

  function scopedRequest(payload) {
    const target = payload?.videoTarget;
    const url = payload?.targetUrl;
    const id = typeof url === "string" && url.match(/^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:ugcPost:([1-9]\d{4,29})\/$/);
    if (!id || payload.source !== "linkedin" || payload.mode !== "recapture_media" || payload.reason !== "unresolved_video" ||
        payload.foregroundAuthorized !== false || payload.scrolls !== 0 || payload.acquisitionRound !== 1 ||
        payload.maxAcquisitionRounds !== 1 || payload.redelivery || !/^recapture_[a-f0-9]{32}$/.test(payload.captureLeaseId) ||
        payload.captureCollector?.version !== 1 ||
        payload.captureCollector.backend !== "bridge" || payload.tabAcquisition?.ownership !== "managed" ||
        payload.tabAcquisition.recoveryCount !== 0 || payload.tabAcquisition.opened !== true ||
        target?.generation !== 1 || target.candidateRef || typeof target.assetRef !== "string" || !/^va1_[a-f0-9]{32}$/.test(target.assetRef) ||
        typeof payload.linkedInCoverFingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(payload.linkedInCoverFingerprint)) return null;
    const request = {
      owner: "linkedin:ugcpost:" + id[1],
      url: site + "/embed/feed/update/urn:li:ugcPost:" + id[1],
      prefix: [policy, target.assetRef, String(target.generation), "linkedin:ugcpost:" + id[1]],
      fingerprint: payload.linkedInCoverFingerprint,
    };
    let attempted = false;
    return Object.freeze({
      owner: request.owner,
      async recover(io, deadline) {
        if (attempted) return null;
        attempted = true;
        return recover(request, io, deadline, payload.signal);
      },
    });
  }

  async function publicDocument(url, signal) {
    const response = await fetch(url, {
      method: "GET", mode: "same-origin", credentials: "omit", referrerPolicy: "no-referrer",
      cache: "no-store", redirect: "error", signal,
    });
    if (response.status !== 200 || response.redirected || response.url !== url ||
        !/^text\/html(?:\s*;|$)/i.test(response.headers.get("Content-Type") ?? "") ||
        Number(response.headers.get("Content-Length")) > maxBytes || !response.body) return null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let html = "", bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes || signal.aborted) return null;
        html += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    // The template belongs to a detached document. Never adopt, render, navigate
    // or execute any node from this response, including images and subframes.
    const inert = document.implementation.createHTMLDocument("");
    const template = inert.createElement("template");
    template.innerHTML = html + decoder.decode();
    const root = template.content;
    if (root.querySelectorAll("*").length > 5000 ||
        root.querySelector('input[type="password"], form[action*="login"], form[action*="checkpoint"], [class*="authwall"], iframe[src*="captcha"], meta[http-equiv="refresh" i]')) return null;
    return root;
  }

  function postID(raw) {
    if (!raw || raw.length > 1800) return null;
    try {
      const url = new URL(raw, site);
      if (url.origin !== site || url.username || url.password) return null;
      const match = decodeURIComponent(url.pathname).match(/^\/(?:embed\/)?feed\/update\/urn:li:(activity|ugcPost|share):([1-9]\d{4,29})\/?$/i);
      return match ? "linkedin:" + match[1].toLowerCase() + ":" + match[2] : null;
    } catch { return null; }
  }

  function activityProof(root, video) {
    const one = values => {
      const ids = new Set(values.filter(Boolean));
      return ids.size === 1 ? [...ids][0] : null;
    };
    const meta = one([...root.querySelectorAll('link[rel="canonical"], meta[property="og:url"], meta[name="twitter:url"]')]
      .map(node => postID(node.getAttribute("href") || node.getAttribute("content"))));
    if (!meta?.startsWith("linkedin:activity:")) return null;
    const owners = [];
    for (let node = video; node; node = node.parentElement) {
      for (const attr of node.attributes) {
        if (!/^data-(?:[a-z0-9]+-)*(?:id|urn)$/.test(attr.name)) continue;
        if (/^urn:li:(?:activity|ugcPost|share):\d+$/i.test(attr.value)) owners.push(postID("/feed/update/" + attr.value));
      }
    }
    const link = one([...root.querySelectorAll("a[href]")].filter(a => !a.closest(excluded + ", " + bodySelector + ', .comment, .comments, [class*="reshare"]'))
      .map(a => postID(a.getAttribute("href"))));
    return owners.length && owners.every(id => id === meta) && link === meta ? { meta, article: meta, link } : null;
  }

  function mediaForPlayer(video, io) {
    const element = video.closest("[data-sources]");
    const raw = element?.getAttribute("data-sources");
    if (!raw || raw.length > 64_000 || video.querySelector("source[src]")) return null;
    const posters = new Set();
    for (const node of new Set([video, element, video.closest("[data-poster-url]")].filter(Boolean))) {
      if (["src", "data-src", "data-video-src"].some(name => node.getAttribute(name))) return null;
      for (const name of ["poster", "data-poster", "data-poster-url", "data-thumbnail-url", "data-delayed-poster"]) {
        const value = node.getAttribute(name);
        if (value) posters.add(value);
      }
    }
    if (posters.size !== 1) return null;
    const [poster] = posters;
    const posterUrl = io.safe(poster, "poster");
    if (!posterUrl || posterUrl !== poster || poster.length > 8192) return null;
    const key = io.asset(posterUrl);
    if (!key || !/^[A-Za-z0-9_-]{1,192}$/.test(key) ||
        !/\/(?:thumbnail|videocover)(?:-|\/)/.test(new URL(posterUrl).pathname)) return null;
    const values = JSON.parse(raw);
    if (!Array.isArray(values) || values.length < 1 || values.length > 2) return null;
    const choices = [];
    for (const rendition of values) {
      const rawURL = rendition?.src ?? rendition?.url;
      const mime = rendition?.type ?? rendition?.mimeType;
      const src = io.safe(rawURL, "video");
      if (typeof mime !== "string" || !/^video\/mp4(?:\s*;|$)/i.test(mime) ||
          rendition.mimeType != null && rendition.mimeType !== mime ||
          rendition.url != null && rendition.url !== rawURL ||
          !src || src !== rawURL || src.length > 8192 || io.asset(src) !== key) return null;
      const path = new URL(src).pathname;
      const match = path.match(/^\/playlist\/vid\/v\d+\/[a-zA-Z0-9_-]+\/mp4-([1-9]\d{1,3})p(?:-[a-zA-Z0-9_-]+)?\/[^/]+\/.+$/);
      const height = Number(match?.[1]);
      if (!height || height < 90 || height > 4320 || choices.some(item => item.height === height)) return null;
      choices.push({ src, height });
    }
    choices.sort((a, b) => b.height - a.height);
    const media = io.normalize({ kind: "video", posterUrl, playbackUrl: choices[0].src, provenance: policy });
    return media ? { media, key } : null;
  }

  function textOf(element) {
    const copy = element.cloneNode(true);
    for (const node of copy.querySelectorAll(excluded)) node.remove();
    for (const node of copy.querySelectorAll("img")) node.replaceWith(node.getAttribute("alt") || "");
    for (const node of copy.querySelectorAll("br")) node.replaceWith(" ");
    for (const node of copy.querySelectorAll("p,div,li")) node.append(" ");
    return clean(copy.textContent);
  }

  // A public Embed can omit the actor wrapper. Read the link as evidence
  // only, never navigate it or treat it as the post's identity.
  function profileByline(node, message) {
    // Require visible name text, not the alt text on a linked avatar.
    // DOCUMENT_POSITION_FOLLOWING (4) excludes ancestors and detached nodes.
    if (node.tagName !== "A" || node.compareDocumentPosition(message) !== 4 || !clean(node.textContent)) return false;
    const href = node.getAttribute("href");
    if (!href || href.length > 1800 || /[\s\\#]/u.test(href)) return false;
    const profile = href.match(/^(?:https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com)?\/(?:in|company|school|showcase)\/([^/?]+)\/?(?:\?.*)?$/i);
    try {
      return !!profile && /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_.-]*$/u.test(decodeURIComponent(profile[1]));
    } catch { return false; }
  }

  async function matchText(article, video, request, key, current, ownerName) {
    const names = [...article.querySelectorAll('h1, h2, h3, h4, strong, a[href], .author, .actor, [itemprop="name"], [class*="__name"], [class*="__title"], [class*="actor-name"], [class*="author-name"]')];
    const bodies = [...article.querySelectorAll("section, " + bodySelector)];
    if (names.length > 48 || bodies.length > 16) return null;
    // Compare a whole authored region. A nested paragraph can still match
    // the old post after a second paragraph has been added.
    const eligible = bodies.filter(node => !node.closest(excluded + ", header") && !node.contains(video));
    const marked = eligible.filter(node => node.matches('[itemprop="articleBody"], [class*="commentary"], [class*="description"], [class*="share-content"]'));
    const regions = marked.length ? marked : eligible;
    const top = regions.filter(node => !regions.some(parent => parent !== node && parent.contains(node)));
    if (top.length !== 1) return null;
    const message = top[0];
    const text = textOf(message);
    if (text.length < 80 || text.length > 8000 || /(?:…|\.{3})$/.test(text) || text.includes("\0")) return null;
    const candidates = names.filter(name => !name.contains(message) && !message.contains(name) &&
      !name.closest(excluded + ", " + bodySelector + ', .comment, .comments, [class*="comment-"], [class*="comment_"], [class*="comments"], [class*="reshare"], [class*="repost"], [class*="reply"], [class*="quote"]'));
    const markedNames = candidates.filter(name =>
      name.closest('header, h1, h2, h3, h4, .author, .actor, [itemprop="name"], [class*="actor"], [class*="author"], [class*="__name"], [class*="__title"]'));
    if (!markedNames.length) {
      if (!ownerName) return null;
      const profiles = candidates.filter(name => profileByline(name, message) && textOf(name));
      if (profiles.length !== 1 || textOf(profiles[0]) !== clean(ownerName)) return null;
      markedNames.push(profiles[0]);
    }
    const checked = new Set();
    for (const name of markedNames) {
      if (!current()) return null;
      const author = textOf(name);
      if (!author || author.length > 600 || author.includes("\0") || checked.has(author)) continue;
      checked.add(author);
      const fields = [...request.prefix, key, author, text].join("\0");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fields));
      const actual = Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, "0")).join("");
      if (actual === request.fingerprint) return { author, text };
    }
    return null;
  }

  async function recover(request, io, deadline, signal) {
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const end = Math.min(deadline, Date.now() + 4500);
    const current = () => !abort.signal.aborted && !signal?.aborted && Date.now() < end && io.current();
    if (!Number.isFinite(end) || !current()) return null;
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, end - Date.now());
    try {
      io.check?.("response");
      const root = await publicDocument(request.url, abort.signal);
      if (!root || !current()) return null;
      io.check?.("structure");
      const articles = root.querySelectorAll("article");
      const videos = root.querySelectorAll("video");
      if (articles.length !== 1 || videos.length !== 1 || root.querySelectorAll("[data-sources]").length !== 1 ||
          !articles[0].contains(videos[0]) || !articles[0].contains(videos[0].closest("[data-sources]")) ||
          articles[0].querySelector('blockquote, [class*="reshared-post"], [class*="reposted-content"], [class*="reshare-content"], [class*="reshare-card"], [class*="quoted-post"], [data-reshare-urn]')) return null;
      io.check?.("activity");
      const proof = activityProof(root, videos[0]);
      if (!proof) return null;
      io.check?.("player");
      const player = mediaForPlayer(videos[0], io);
      if (!player) return null;
      io.check?.("content");
      const content = await matchText(articles[0], videos[0], request, player.key, current, io.ownerName);
      if (!content || !current()) return null;
      return {
        ...content, platformId: proof.article, permalink: site + "/feed/update/urn:li:activity:" + proof.article.split(":")[2] + "/",
        contentKind: "video", relationshipType: "original", media: [player.media],
        mediaRecovery: {
          outcome: "recovered", method: policy, attempts: 1, recoveredCount: 1, expectedKinds: ["video"],
          linkedInEmbedVideo: { ...proof, policy, requestedPost: request.owner },
        },
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      cancel();
    }
  }

  globalThis.AkuLinkedInEmbedVideo = Object.freeze({ scopedRequest });
})();
