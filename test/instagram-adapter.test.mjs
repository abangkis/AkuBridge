import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  isCanonicalFeed,
  isNativePostUrl,
  sourceDefinition,
  sourceForUrl,
} from "../source-catalog.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Instagram is an independently permissioned source with bounded native URLs", () => {
  const definition = sourceDefinition("instagram");
  assert.equal(definition.adapterVersion, "instagram-dom-v9");
  assert.equal(sourceForUrl("https://www.instagram.com/"), "instagram");
  assert.equal(isCanonicalFeed("https://www.instagram.com/", "instagram"), true);
  assert.equal(isNativePostUrl("https://www.instagram.com/p/ABC_123/", "instagram"), true);
  assert.equal(isNativePostUrl("https://www.instagram.com/reel/Reel-123/", "instagram"), true);
  assert.equal(isNativePostUrl("https://www.instagram.com/explore/", "instagram"), false);
  assert.equal(isNativePostUrl("https://evil.example/p/ABC_123/", "instagram"), false);
});

test("Instagram adapter captures a live-shaped Home Feed article without admitting ads", () => {
  const candidate = instagramCandidate();
  const ad = instagramCandidate({ permalink: null, author: "sponsored.account" });
  const document = {
    body: {},
    querySelector(selector) {
      if (selector === "main") return {};
      if (selector.includes('input[name="username"]')) return null;
      return null;
    },
    querySelectorAll(selector) {
      return selector === "main article" ? [candidate, ad] : [];
    },
  };
  const window = {
    document,
    location: {
      hostname: "www.instagram.com",
      pathname: "/",
      href: "https://www.instagram.com/",
    },
  };
  const context = vm.createContext({ document, window, URL });
  context.globalThis = context;
  run(context, "bounded-capture-policy.js");
  run(context, "media-post-processor.js");
  run(context, "source-adapter-runtime.js");
  run(context, "adapters/instagram-adapter.js");

  const adapter = context.AkuSourceAdapters.get("instagram");
  const late = instagramCandidate({ permalink: "/p/Late123/" });
  late.getBoundingClientRect = () => ({ top: 810, width: 400, height: 340 });
  window.innerHeight = 800;
  const next = seen => adapter.hasUnseenNextCandidate({ root: window, candidates: [late], seen });
  assert.equal(next(() => false), true);
  assert.equal(next(() => true), false);
  const helpers = {
    compactText,
    normalizeHttpUrl: (value) => /^https?:\/\//.test(value ?? "") ? value : null,
  };
  const discovery = adapter.discoverCandidates({ uniqueElements: (items) => [...new Set(items)] });

  assert.equal(adapter.version, "instagram-dom-v9");
  assert.equal(adapter.matchesPage(), true);
  assert.equal(adapter.loginRequired(), false);
  assert.equal(adapter.feedRootPresent(), true);
  assert.equal(discovery.strategy, "main_article_native_permalink");
  assert.equal(discovery.readinessCandidates.length, 2);
  assert.equal(discovery.candidates.length, 1);
  assert.equal(adapter.findAuthor(candidate, helpers), "aku.example");
  assert.equal(adapter.findAvatar(candidate, helpers), "https://instagram.fcgk4-2.fna.fbcdn.net/avatar.jpg");
  assert.equal(adapter.extractText(candidate, helpers), "A bounded Instagram caption with useful source evidence.");
  assert.equal(adapter.extractText(instagramCandidate({ captionText: "I want more" }), helpers), "I want more");
  assert.equal(adapter.platformIdFromCandidates(["/p/Aaa/?ref=1", "/p/Aaa/?ref=2"]), "instagram:p:Aaa");
  assert.equal(adapter.platformIdFromCandidates(["/p/Aaa/", "/p/Bbb/"]), null);
  assert.equal(
    adapter.extractText(instagramCandidate({
      captionText: "",
      interfaceLabels: ["SUGGESTED FOR YOU", "Disarankan untuk Anda", "Ｓｅｅ ｔｒａｎｓｌａｔｉｏｎ"],
    }), helpers),
    "",
  );
  assert.equal(
    adapter.extractText(instagramCandidate({
      captionText: "今日もありがとう。",
      interfaceLabels: [
        "Suggested for you",
        "See translation",
        "Liked by kiyoisaki_official and 2,345 others",
        "View all 125 comments",
      ],
    }), helpers),
    "今日もありがとう。",
  );
  assert.equal(
    adapter.extractText(instagramCandidate({
      captionText: "The phrase ‘Suggested for you’ appeared under my post, but this is my caption.",
    }), helpers),
    "The phrase ‘Suggested for you’ appeared under my post, but this is my caption.",
  );
  assert.equal(
    adapter.extractText(instagramCandidate({
      captionText: "Suggested for you, this was the best part of my trip.",
      interfaceLabels: ["Suggested for you"],
    }), helpers),
    "Suggested for you, this was the best part of my trip.",
  );
  assert.deepEqual(JSON.parse(JSON.stringify(adapter.findPermalinkDetails(candidate, helpers))), {
    url: "https://www.instagram.com/p/ABC_123/",
    source: "native_post_anchor",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(adapter.extractSemantics(candidate, helpers))), {
    contentKind: "post",
    relationshipType: "original",
    parentPermalink: null,
    engagement: { like: "1.2K", comment: "34" },
  });
  assert.equal(
    adapter.platformIdFromCandidates(["https://www.instagram.com/p/ABC_123/"]),
    "instagram:p:ABC_123",
  );
  assert.equal(adapter.structuredMediaEvidence.payloadField, "instagramStructuredMediaEvidence");
  assert.equal(adapter.structuredMediaEvidence.runtime().ingestStructured({
    candidates: [{
      candidateId: "instagram:post:ABC_123",
      media: [{
        kind: "video",
        posterUrl: "https://instagram.example.fbcdn.net/v/poster.jpg?token=poster",
        playbackUrl: "https://instagram.example.fbcdn.net/o1/video.mp4?token=video",
        width: 720,
        height: 1280,
        provenance: "instagram_structured_json",
      }],
    }],
  }), 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(adapter.mediaAcquisition.extractStructuredCandidates(candidate))),
    [{
      kind: "video",
      url: "https://instagram.example.fbcdn.net/v/poster.jpg?token=poster",
      posterUrl: "https://instagram.example.fbcdn.net/v/poster.jpg?token=poster",
      playbackUrl: "https://instagram.example.fbcdn.net/o1/video.mp4?token=video",
      playbackMode: "inline",
      width: 720,
      height: 1280,
      provenance: "instagram_structured_json",
      trustedMediaRoot: true,
      urlSource: "instagram_structured_json",
    }],
  );
  assert.equal(adapter.structuredMediaEvidence.runtime().ingestStructured({
    candidates: [{
      candidateId: "instagram:post:ABC_123",
      media: Array.from({ length: 7 }, (_, index) => ({
        kind: "image",
        url: `https://instagram.example.fbcdn.net/v/carousel-${index + 1}.heic?token=${index + 1}`,
        width: 1080,
        height: 1350,
        provenance: "instagram_structured_json",
      })),
    }],
  }), 1);
  const carouselMedia = adapter.mediaAcquisition.extractStructuredCandidates(candidate);
  assert.equal(carouselMedia.length, 7);
  assert.equal(carouselMedia[4].kind, "image");
  assert.equal(carouselMedia[4].url, "https://instagram.example.fbcdn.net/v/carousel-5.heic?token=5");
  const readiness = adapter.assessReadiness({
    state: "feed_not_visible",
    feedRootPresent: true,
    documentReadyState: "complete",
    selectorCandidateCount: 1,
    visibleSelectorCandidateCount: 0,
    structuralCandidateCount: 2,
  });
  assert.equal(readiness.recovery.inPageAction, "align_first_candidate");
  assert.deepEqual(
    JSON.parse(JSON.stringify(adapter.recoverReadiness(readiness.recovery
      ? { recoveryHint: readiness.recovery }
      : {}))),
    { attempted: true, outcome: "candidate_aligned" },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(candidate.lastScrollOptions)), {
    block: "start",
    inline: "nearest",
    behavior: "instant",
  });
});

test("Instagram adapter can anchor a candidate to a native permalink without an article tag", () => {
  const permalink = { href: "https://www.instagram.com/p/ABC_123/" };
  const card = {
    tagName: "div",
    parentElement: null,
    innerText: "aku.example 2h A bounded caption with enough visible evidence.",
    textContent: "aku.example 2h A bounded caption with enough visible evidence.",
    getAttribute() { return null; },
    querySelector(selector) {
      if (selector === "time") return { textContent: "2h" };
      if (selector === "img, video") return { currentSrc: "https://instagram.example/image.jpg" };
      if (selector === 'span[dir="auto"]') return { textContent: "A bounded caption" };
      return null;
    },
    querySelectorAll(selector) {
      return selector === "a[href]" ? [permalink] : [];
    },
  };
  permalink.parentElement = card;
  const main = {
    querySelectorAll(selector) {
      return selector === "a[href]" ? [permalink] : [];
    },
  };
  const document = {
    querySelector(selector) {
      return selector === "main" ? main : null;
    },
    querySelectorAll() { return []; },
  };
  const window = {
    document,
    location: {
      hostname: "www.instagram.com",
      pathname: "/",
      href: "https://www.instagram.com/",
    },
  };
  const context = vm.createContext({ document, window, URL });
  context.globalThis = context;
  run(context, "source-adapter-runtime.js");
  run(context, "adapters/instagram-adapter.js");

  const adapter = context.AkuSourceAdapters.get("instagram");
  const discovery = adapter.discoverCandidates({ uniqueElements: (items) => [...new Set(items)] });

  assert.equal(discovery.strategy, "native_permalink_ancestor");
  assert.equal(discovery.readinessCandidates.length, 1);
  assert.equal(discovery.candidates.length, 1);
  assert.equal(discovery.selectorCounts.native_permalink_ancestor, 1);
  assert.equal(discovery.selectorCounts.native_permalink_links, 1);
  assert.equal(discovery.selectorCounts.main_article, 0);

  // Verify the content-script handoff without loading a browser or a signed-in page.
  run(context, "capture-primitives.js");
  Object.assign(document, { readyState: "complete", visibilityState: "hidden", hasFocus: () => false });
  Object.assign(context, {
    sourceAdapters: context.AkuSourceAdapters, capturePrimitives: context.AkuCapturePrimitives,
    runtimeRevision: "fixture", sourceMatchesPage: () => true, discoverSourceCandidates: () => discovery,
    getScrollContext: () => window, describeScrollContext: () => "window",
    candidateVisible: () => false, summarizeVisualHydration: () => ({}),
  });
  const script = fs.readFileSync(path.join(root, "content-script.js"), "utf8");
  vm.runInContext(script.slice(script.indexOf("function probeSourceReadiness("),
    script.indexOf("async function collectBoundedObservation(")), context);
  const sample = context.probeSourceReadiness("instagram", true);
  assert.deepEqual({ ...sample.instagramDOM }, {
    articles: 0, permalinkLinks: 1, visibility: "hidden", focused: false,
  });
  assert.equal(context.probeSourceReadiness("instagram", false).instagramDOM, undefined);
  run(context, "source-feed-routes.js");
  window.top = window;
  Object.assign(context, { chrome: { runtime: { id: "bridge" } }, location: window.location });
  const start = script.indexOf('if (message?.type === "AKU_BROWSER_INSTAGRAM_PAINT_SAMPLE")');
  const end = script.indexOf('if (message?.type === "AKU_BROWSER_PROBE_SOURCE_READY")', start);
  const handle = vm.runInContext("(message, _sender, sendResponse) => {" + script.slice(start, end) + "}", context);
  const probe = (deadline = Date.now() + 1000, sender = { id: "bridge" }) => {
    let result;
    handle({ type: "AKU_BROWSER_INSTAGRAM_PAINT_SAMPLE", deadline }, sender, data => { result = data; });
    return result;
  };
  const paint = probe();
  assert.equal(paint.ok, true);
  assert.equal(paint.readiness.instagramDOM.permalinkLinks, 1);
  assert.equal(paint.readiness.structuralCandidateCount, 1);
  assert.doesNotMatch(JSON.stringify(paint), /https?:\/\/|caption|author|pageSample/);
  assert.equal(probe(0).ok, false);
  assert.equal(probe(undefined, { id: "bridge", tab: {} }).ok, false);
  window.location.href = "https://www.instagram.com/accounts/login/";
  assert.equal(probe().ok, false);
});

function instagramCandidate({
  permalink = "https://www.instagram.com/p/ABC_123/",
  author = "aku.example",
  captionText = "A bounded Instagram caption with useful source evidence.",
  interfaceLabels = [],
} = {}) {
  const avatar = {
    currentSrc: "https://instagram.fcgk4-2.fna.fbcdn.net/avatar.jpg",
    src: "https://instagram.fcgk4-2.fna.fbcdn.net/avatar.jpg",
    getAttribute(name) {
      if (name === "src") return this.src;
      if (name === "alt") return `${author}'s profile picture`;
      return null;
    },
  };
  const profile = {
    href: `https://www.instagram.com/${author}/`,
    innerText: author,
    textContent: author,
    querySelector(selector) {
      return selector.includes("profile picture") || selector === "img" ? avatar : null;
    },
  };
  const nativeLink = permalink ? { href: permalink } : null;
  const time = { textContent: "2h" };
  const authorSpan = {
    innerText: author,
    textContent: author,
    closest: () => null,
  };
  const caption = {
    innerText: captionText,
    textContent: captionText,
    closest: () => null,
  };
  const labels = interfaceLabels.map((text) => ({
    innerText: text,
    textContent: text,
    closest: () => null,
  }));
  const action = (label, text = "") => ({
    innerText: text,
    getAttribute: () => null,
    querySelector(selector) {
      return selector === "svg[aria-label]" && label
        ? { getAttribute: (name) => name === "aria-label" ? label : null }
        : null;
    },
  });
  const controls = [
    action("Like"),
    action(null, "1.2K"),
    action("Comment"),
    action(null, "34"),
    action("Share"),
  ];
  return {
    innerText: `${author}\n2h\n1.2K\n34\n${author}\n${caption.innerText}`,
    lastScrollOptions: null,
    getBoundingClientRect() {
      return { width: 470, height: 700 };
    },
    scrollIntoView(options) {
      this.lastScrollOptions = options;
    },
    querySelector(selector) {
      if (selector === "video") return null;
      if (selector === "time") return time;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "a[href]") return [profile, nativeLink].filter(Boolean);
      if (selector === 'a[href^="/"]') return [profile];
      if (selector === 'span[dir="auto"]') return [authorSpan, caption, ...labels];
      if (selector === '[role="button"], button') return controls;
      if (selector === "video" || selector.includes("img:not")) return [];
      return [];
    },
  };
}

test("unlinked Instagram articles require a unique owner and matching post media in DOM order", () => {
  const home = "https://www.instagram.com/";
  const url = id => "https://instagram.example.fbcdn.net/post-" + id + ".jpg";
  const post = (id, author = "aku.example") => ({
    candidateId: "instagram:post:ABC_" + id, platformId: "instagram:p:ABC_" + id,
    permalink: home + "p/ABC_" + id + "/", routeSource: "product_type",
    author, media: [{ kind: "image", url: url(id) + "?token=provider" }],
  });
  function article(id, overrides = {}) {
    const card = instagramCandidate({ permalink: null, ...overrides });
    card.closest = () => null;
    card.checkVisibility = () => true;
    card.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 400 });
    const owned = { closest: selector => selector.startsWith("article") ? card : null, checkVisibility: () => true };
    const image = { ...owned, currentSrc: url(id) + "?token=dom",
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 400, width: 400, height: 400 }) };
    const all = card.querySelectorAll;
    Object.assign(all('a[href^="/"]')[0], owned);
    card.querySelectorAll = selector => selector.includes("img:not") ? [image] : all(selector);
    return card;
  }
  let cards = [article(2), article(1)];
  const document = { visibilityState: "hidden", readyState: "complete", hasFocus: () => false,
    querySelector: selector => selector === "main" ? {} : null,
    querySelectorAll: selector => selector === "main article" ? cards : [] };
  const window = { document, location: new URL(home), innerHeight: 800, innerWidth: 900 };
  const context = vm.createContext({ document, window, URL });
  run(context, "source-adapter-runtime.js");
  run(context, "adapters/instagram-adapter.js");
  const adapter = context.AkuSourceAdapters.get("instagram");
  const match = candidates => Array.from(adapter.matchUnlinkedArticles(candidates, cards.length));
  assert.deepEqual(match([post(1), post(3), post(2)]), [2, 0]);
  assert.deepEqual(match([post(1, "other"), post(4)]), []);
  assert.deepEqual(match([post(1), { ...post(3), media: post(1).media }]), []);
  assert.deepEqual(match([{ ...post(1), platformId: post(2).platformId }]), []);
  assert.deepEqual(match([{ ...post(1), author: undefined }]), []);
  assert.deepEqual(match([{ ...post(1), permalink: post(2).permalink }]), []);
  assert.deepEqual(match([{ ...post(1), routeSource: "default_p" }]), []);
  assert.deepEqual(match([{ ...post(1), media: [{ url: "https://other.example/post-1.jpg" }] }]), []);
  for (const selector of ['a[href^="/"]', 'img:not([alt*="profile picture" i])']) {
    cards = [article(1)];
    const child = cards[0].querySelectorAll(selector)[0];
    child.checkVisibility = () => false;
    assert.deepEqual(match([post(1)]), [], "hidden evidence");
    child.checkVisibility = () => true;
    child.closest = s => s.startsWith("article") ? article(2) : null;
    assert.deepEqual(match([post(1)]), [], "nested post");
    child.closest = s => s.startsWith("article") ? cards[0] : {};
    assert.deepEqual(match([post(1)]), [], "excluded subtree");
  }
  cards = [article(1)];
  const stale = cards[0].querySelectorAll('img:not([alt*="profile picture" i])')[0];
  stale.naturalWidth = 1080;
  stale.naturalHeight = 1350;
  for (const rect of [
    { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 },
    { top: 420, left: 0, bottom: 750, right: 400, width: 400, height: 330 },
    { top: 0, left: -410, bottom: 400, right: -10, width: 400, height: 400 },
  ]) {
    stale.getBoundingClientRect = () => rect;
    assert.deepEqual(match([post(1)]), [], "zero layout or outside the visible article");
  }
  cards = [article(1)];
  const hidden = { ...stale, checkVisibility: () => false };
  const active = article(2).querySelectorAll('img:not([alt*="profile picture" i])')[0];
  active.closest = selector => selector.startsWith("article") ? cards[0] : null;
  const original = cards[0].querySelectorAll;
  cards[0].querySelectorAll = selector => selector.includes("img:not") ? [hidden, active] : original(selector);
  assert.deepEqual(match([post(1), post(2)]), [1]);
  cards = [article(1), article(1)];
  assert.deepEqual(match([post(1)]), []);
  cards = [article(1)];
  cards[0].checkVisibility = () => false;
  assert.deepEqual(match([post(1)]), []);
  cards = [article(1)];
  cards[0].getBoundingClientRect = () => ({ top: 900, bottom: 1200, left: 10, right: 400 });
  assert.deepEqual(match([post(1)]), []);
  cards = [article(1)];
  cards[0].closest = () => ({});
  assert.deepEqual(match([post(1)]), []);
  cards = [article(1)];
  cards[0].innerText += "\nBersponsor";
  assert.deepEqual(match([post(1)]), []);
  cards = [article(1, { permalink: home + "p/Other/" })];
  assert.deepEqual(match([post(1)]), []);
  cards = [article(1)];
  document.hasFocus = () => true;
  assert.deepEqual(match([post(1)]), []);
  document.hasFocus = () => false;
  window.location = new URL(home + "explore/");
  assert.deepEqual(match([post(1)]), []);
});

function compactText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function run(context, file) {
  vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
}
