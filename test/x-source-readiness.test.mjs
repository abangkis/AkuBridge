import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { AkuBridgeError, createTabLease, serializeBridgeError } from "../bridge-runtime-policy.js";
import { emptyCaptureDiagnostics } from "../capture-observation-policy.js";
import { isNativePostUrl } from "../source-catalog.js";
import { captureWithParallelStructuredMedia, collectStructuredMediaWithinBudget } from "../structured-media-collection-runtime.js";
import { DIAGNOSTIC_SCRIPTS } from "../source-access-policy.js";

class Article {
  constructor({ primary = false, author = "", text = "", permalink = "", media = false, visible = true,
    wrapperHref = "", profileHref = "", quote = null } = {}) {
    Object.assign(this, { primary, author, text, permalink, media, visible, wrapperHref, profileHref, quote });
    this.tagName = "ARTICLE";
    if (wrapperHref) {
      this.parentElement = {
        matches: (selector) => selector === '[role="link"][data-href]',
        getAttribute: (name) => name === "data-href" ? wrapperHref : null,
        closest: (selector) => selector === "article" ? this.outerArticle ?? null : null,
      };
      this.authorAnchor = { innerText: author, href: profileHref };
      this.body = { innerText: text, querySelectorAll: () => [] };
    }
    if (quote) quote.outerArticle = this;
  }

  getBoundingClientRect() {
    const top = this.visible ? 10 : 700;
    return { top, bottom: top + 90, left: 10, right: 200, width: 190, height: 90 };
  }

  querySelectorAll(selector) {
    if (selector === "time" && this.permalink) return [{ closest: () => ({ href: this.permalink }) }];
    if (selector === "article") return this.quote ? [this.quote] : [];
    if (this.wrapperHref) {
      if (selector === '.x-middot-group a[href]') {
        return [this.authorAnchor, this.quote?.authorAnchor].filter(Boolean);
      }
      if (selector.includes('div[dir="auto"].whitespace-pre-wrap')) {
        return [this.body, this.quote?.body].filter((body) => body?.innerText);
      }
      return [];
    }
    if (selector === '[data-testid="User-Name"]' && this.author) return [{ innerText: this.author }];
    if (selector.includes('[data-testid="tweetText"]') && this.text) return [{ innerText: this.text, querySelectorAll: () => [] }];
    if (selector === '[data-testid="tweetPhoto"]' && this.media) return [{}];
    return [];
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getAttribute() { return null; }

  contains(element) {
    return element === this || element === this.body || element === this.authorAnchor ||
      Boolean(this.quote?.contains(element));
  }
}

const detailURL = "https://x.com/owner/status/12345";
const detailPath = new URL(detailURL).pathname;

class DetailArticle extends Article {
  constructor({ links = [[detailPath]], text = "Detail post body", wrapperHref = "", outerArticle = null } = {}) {
    super({ wrapperHref });
    this.parentElement ??= {
      matches: selector => selector === 'div[data-navigation-stop]:not([role="link"]):not([data-href])',
      closest: () => outerArticle,
    };
    this.body = { innerText: text, querySelectorAll: () => [] };
    this.authorAnchor = { innerText: "Owner name", href: "https://x.com/owner" };
    this.links = links.map(([href, scope]) => ({
      getAttribute: name => name === "href" ? href : null,
      textContent: "3:05 AM · Nov 9, 2026",
      childElementCount: 0,
      closest: () => scope === "body" ? this.body : scope === "quote" ? this.quote : this,
    }));
    if (links.some(([, scope]) => scope === "quote")) {
      this.quote = { contains: node => this.links.some(link => link === node && link.closest() === this.quote) };
    }
  }

  querySelectorAll(selector) {
    if (selector === 'a[href*="/status/"]') return this.links;
    if (selector === ".x-middot-group a[href]" || selector === "a[href]") return [this.authorAnchor];
    if (selector === 'div[dir="auto"].whitespace-pre-wrap') return [this.body];
    if (selector === '[data-testid="quoteTweet"]') return this.quote ? [this.quote] : [];
    return super.querySelectorAll(selector);
  }
}

function createProbe(articles, { entries = [], url = "https://x.com/home", subframe = false, sharedDOM = false, homeRows = [] } = {}) {
  const document = {
    readyState: "complete",
    body: {},
    querySelector: (selector) => selector === "main" ? {} : null,
    querySelectorAll(selector) {
      if (selector === 'article[data-testid="tweet"]') return articles.filter((article) => article.primary);
      if (selector === 'main section[aria-labelledby] ul > li > div[role="link"]') return homeRows;
      return selector === "main article" ? articles : [];
    },
  };
  const window = { location: new URL(url), innerWidth: 800, innerHeight: 600 };
  window.top = subframe ? {} : window;
  let receive;
  const context = vm.createContext({
    URL,
    document,
    window,
    location: window.location,
    performance: { getEntriesByType: (type) => type === "navigation" ? entries : [] },
    navigator: {
      userAgent: "Private browser fields Chrome/157.0.0.0",
      userAgentData: { brands: [{ brand: "Chromium", version: "157" }] },
    },
    Element: Article,
    getComputedStyle: () => ({ opacity: "1", visibility: "visible", display: "block" }),
    chrome: { runtime: { id: "fixture", onMessage: { addListener: (listener) => { receive = listener; } } } },
    AkuCaptureQualityPolicy: {},
    AkuSourceFreshnessRuntime: {},
    AkuMediaAcquisitionEngine: {},
    AkuMediaPostProcessor: { createDeferredInbox: () => ({}) },
  });
  for (const file of ["capture-primitives.js", "source-adapter-runtime.js", "adapters/x-adapter.js",
    ...(sharedDOM ? ["shared-dom-engine/browser-runtime.js", "adapters/x-dom-shadow.js"] : []),
    "bounded-capture-policy.js", "source-freshness-runtime.js", ...DIAGNOSTIC_SCRIPTS, "content-script.js"]) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const fixtureSource = file === "content-script.js"
      ? source.replace(/\}\)\(\);\s*$/, "  globalThis.extractFixtureBlock = extractBlock;\n})();")
      : source;
    vm.runInContext(fixtureSource, context, { filename: file });
  }
  const probe = (captureLayout = false) => {
    let result;
    receive({ type: "AKU_BROWSER_PROBE_SOURCE_READY", source: "x", captureLayout }, null, (value) => { result = value; });
    assert.equal(result.ok, true);
    return result.readiness;
  };
  probe.extract = (article) => context.extractFixtureBlock(article, "x", 4_000, context.window);
  probe.view = window;
  probe.freshness = () => context.AkuSourceFreshnessRuntime.probe("x");
  probe.adapter = context.AkuSourceAdapters.get("x");
  probe.document = document;
  probe.reveal = (fields = {}, sender = { id: "fixture" }) => {
    let result;
    receive({ type: "AKU_BROWSER_REVEAL_READY_CANDIDATE", source: "x", feedUrl: "https://x.com/home",
      deadline: Date.now() + 5000, ...fields }, sender, value => { result = value; });
    return result;
  };
  probe.discover = () => context.AkuSourceAdapters.get("x").discoverCandidates({ uniqueElements: nodes => [...new Set(nodes)] });
  return probe;
}

test("Windowed X reports an allowlisted main-document response, including HTTP 403", () => {
  const url = "https://x.com/home?private=query";
  const entry = {
    name: url,
    responseStatus: 403,
    nextHopProtocol: "h2",
    type: "navigate",
    redirectCount: 0,
    workerStart: 0,
    headers: { Cookie: "private-cookie" },
  };
  const result = createProbe([], { url, entries: [entry] })();
  assert.deepEqual({ ...result.windowedNavigation }, {
    state: "matched",
    httpStatus: 403,
    httpStatusSource: "navigation_timing",
    protocol: "h2",
    navigationType: "navigate",
    redirectCount: 0,
    serviceWorkerInvolved: false,
    userAgentHeadless: false,
    clientHintsHeadless: false,
  });
  assert.doesNotMatch(JSON.stringify(result.windowedNavigation), /private|cookie|x\.com/i);
  assert.equal(result.state, createProbe([], { url })().state);
});

test("Windowed X does not infer a status or attribute a different navigation to /home", () => {
  const url = "https://x.com/home";
  const entry = {
    name: url,
    responseStatus: 0,
    nextHopProtocol: "arbitrary",
    redirectCount: 100,
    deliveryType: "cache",
  };
  const unknown = createProbe([], { entries: [entry] })().windowedNavigation;
  assert.deepEqual({ ...unknown }, {
    state: "matched",
    httpStatusSource: "not_observed",
    deliveryType: "cache",
    userAgentHeadless: false,
    clientHintsHeadless: false,
  });
  const otherDocument = createProbe([], {
    entries: [{ ...entry, name: "https://x.com/other", responseStatus: 200 }],
  })().windowedNavigation;
  assert.deepEqual({ ...otherDocument }, { state: "not_observed" });
  assert.equal(createProbe([], { entries: [entry], subframe: true })().windowedNavigation, undefined);
});

test("failed X capture observes the status wrapper distance without using its URL as post evidence", () => {
  const wrapper = (selector, parentElement, href) => ({
    parentElement, matches: value => value === selector, getAttribute: () => href,
  });
  const status = wrapper('[role="link"][data-href]', null, "/privatehandle/status/123456");
  const anchor = wrapper("a[href]", null, "https://x.com/privatehandle/status/123456");
  const boundary = wrapper('article, [data-testid="quoteTweet"]', status);
  for (const [parent, kind, depth] of [
    [status, "role_link", 1], [wrapper("div", status), "role_link", 2], [anchor, "anchor", 1],
    [boundary, "post_boundary", 1], [wrapper("a[href]", null, "/privatehandle"), "not_found", undefined],
  ]) {
    const article = new Article();
    article.parentElement = parent;
    const probe = createProbe([article]);
    const result = probe(true);
    assert.equal(result.state, probe().state);
    const relation = result.layout.samples[0].permalinkWrapper;
    assert.equal(relation.kind, kind);
    assert.equal(relation.depth, depth);
    assert.doesNotMatch(JSON.stringify(relation), /privatehandle|123456/);
  }
});

test("failed X article projects bounded descendant link categories without treating citations as identity", () => {
  const article = new Article();
  article.baseURI = "https://x.com/home";
  const quote = new Article();
  quote.contains = link => link?.region === "quote";
  const links = [
    ["/privatehandle/status/987654", "article"], ["/i/web/status/987654", "article"],
    ["/other/status/123456", "quote"], ["/body/status/456789", "body"],
    ["/nested/status/234567", "nested_article"], ["/privatehandle/status/987654/photo/1", "article"],
    ["https://private.example/path", "article"],
  ].map(([href, region]) => ({
    region, matches: () => true, getAttribute: () => href,
    querySelector: () => null,
    closest: selector => selector === "article" ? (region === "nested_article" ? {} : article)
      : region === "body" ? article : null,
  }));
  const lookup = article.querySelectorAll.bind(article);
  article.querySelectorAll = selector => selector === 'a[href], [role="link"][data-href]' ? links
    : selector === '[data-testid="quoteTweet"]' ? [quote] : lookup(selector);
  const probe = createProbe([article]);
  const { articleLinks } = probe(true).layout.samples[0];
  assert.equal(articleLinks.complete, true);
  assert.equal(articleLinks.checked, 7);
  assert.equal(articleLinks.distinctArticleStatusIDs, 1);
  assert.deepEqual(Array.from(articleLinks.groups, group => group.kind + "/" + group.region), [
    "status/article", "internal_status/article", "status/quote", "status/body",
    "status/nested_article", "status_media/article", "external/article",
  ]);
  assert.doesNotMatch(JSON.stringify(articleLinks), /987654|private|https:/);
  links.push(...Array(24).fill(links[0]));
  assert.equal(probe(true).layout.samples[0].articleLinks.complete, false);
});

function homeArticle() {
  const owner = "https://x.com/fixture";
  const article = new Article({ wrapperHref: "/unused", author: "Fixture", profileHref: owner, text: "Owned text" });
  article.parentElement = { closest: () => null };
  article.closest = selector => selector === "main" ? {} : null;
  const header = { parentElement: article, querySelector: () => null,
    querySelectorAll: () => [article.authorAnchor] };
  article.authorAnchor.closest = selector => selector === "article" ? article : null;
  const link = (path, inBody = false) => ({ getAttribute: () => path, matches: () => true, parentElement: header,
    closest: selector => selector === "article" ? article : inBody && selector.includes("tweetText") ? article.body : null });
  const links = [link("/fixture/status/123456"), link("/quoted/status/456789", true)];
  const original = article.querySelectorAll.bind(article);
  article.querySelectorAll = selector => selector.includes('[data-href*="/status/"]') ? links : original(selector);
  return { article, owner, link, links };
}

test("Home article admits only a single primary status corroborated by its header profile", () => {
  const { article, owner, link, links } = homeArticle();
  const probe = createProbe([article], { sharedDOM: true });
  assert.equal(probe().state, "feed_ready");
  const block = probe.extract(article);
  assert.equal(block.permalink, owner + "/status/123456");
  assert.equal(block.presentation.permalinkSource, "home_header_anchor");
  assert.equal(block.author, "Fixture");
  links.push(link("/fixture/status/654321"));
  assert.equal(probe().state, "feed_hydrating");
  links.splice(0, links.length, link("/other/status/123456"));
  assert.equal(probe().state, "feed_hydrating");
  links.splice(0, links.length, link("/fixture/status/123456/photo/1"), link("/fixture/status/123456", true));
  assert.equal(probe().state, "feed_hydrating");
});

test("X2 rechecks the live Home header and refuses to skip an unresolved card", () => {
  const anchor = homeArticle(), farther = homeArticle();
  anchor.article.isConnected = farther.article.isConnected = true;
  farther.links[0] = farther.link("/fixture/status/234567");
  let top = 1300;
  farther.article.getBoundingClientRect = () => ({ top, bottom: top + 100, left: 5, right: 205, width: 200, height: 100 });
  const probe = createProbe([anchor.article, farther.article], { sharedDOM: true });
  probe.view.innerHeight = 800;
  const step = () => probe.adapter.firstWindowStep({
    payload: { mode: "catch_up", captureLeaseId: "fixture", adapterDelivery: { seq: 2, stream: true },
      tabAcquisition: { ownership: "managed", recoveryCount: 0, opened: false, captureSurface: {
        available: true, windowFocused: false, tabActive: true, tabDiscarded: false, tabStatus: "complete",
      } } },
    plan: { restoreScroll: true, scrollFraction: 0.5, continuation: { anchorKeys: ["x:status:123456"] } },
    snapshot: { blocks: [probe.extract(anchor.article)], newCandidateCount: 0 },
    freshness: {}, allowContinuation: true, anchorMatched: true, step: 400, height: 800,
    seen: key => key === "x:status:123456", discover: () => probe.discover().candidates,
  });
  assert.equal(step().step, 800);
  top = 1100;
  assert.equal(step().decision, "nearby");
  top = 1300;
  farther.links.push(farther.link("/fixture/status/987654"));
  assert.equal(step().decision, "unverified");
  assert.equal(step().step, 400);
});

test("X4 reads the primary Home header, ignoring a changed citation and changing engagement", () => {
  const { article, links, link } = homeArticle();
  article.isConnected = true;
  const probe = createProbe([article], { sharedDOM: true });
  assert.equal(probe.freshness().feedFingerprint, "123456");
  links[1] = link("/quoted/status/777777", true);
  article.innerText = "Owned text 4321 views";
  assert.equal(probe.freshness().feedFingerprint, "123456");
  links.push(link("/fixture/status/999999"));
  assert.equal(probe.freshness().feedFingerprint, "");
  links.shift();
  assert.equal(probe.freshness().feedFingerprint, "999999");
  const copy = homeArticle();
  copy.article.isConnected = true;
  const dup = homeArticle();
  dup.article.isConnected = true;
  assert.equal(createProbe([copy.article, dup.article], { sharedDOM: true }).freshness().feedFingerprint, "");
});

function offscreenFeed() {
  const tops = [178, 793, 1534, 1911, 2090, 2229, 2340, 2460];
  const cards = [[11, 22], [], [33, 44], [55], [66], [77], [], []].map(ids => {
    const card = homeArticle();
    card.links.splice(0, card.links.length, ...ids.map(id => card.link("/fixture/status/" + id)));
    const { article } = card;
    article.isConnected = true;
    article.matches = article.body.matches = article.parentElement.matches = () => false;
    return card;
  });
  const probe = createProbe(cards.map(c => c.article), { sharedDOM: true });
  const moves = [];
  Object.assign(probe.view, { innerHeight: 917, scrollX: 0, scrollY: 0,
    scrollTo(x, y) { moves.push(y); this.scrollY = y; } });
  probe.document.hasFocus = () => false;
  cards.forEach(({ article }, i) => {
    article.getBoundingClientRect = () => {
      const top = tops[i] - probe.view.scrollY;
      return { top, bottom: top + 96, left: 210, right: 776, height: 96, width: 566 };
    };
  });
  return { probe, moves, cards, tops };
}

test("managed readiness reveals the nearest eligible article without admitting ambiguous visible cards", () => {
  const { probe, moves } = offscreenFeed();
  const first = probe(true);
  assert.equal(first.state, "feed_hydrating");
  assert.equal(first.structuralCandidateCount, 8);
  assert.equal(first.selectorCandidateCount, 3);
  assert.equal(first.sharedDOMShadow.rejections.missing_identity, 2);
  assert.equal(first.visibleSelectorCandidateCount, 0);
  assert.deepEqual(moves, []);
  assert.equal(probe.reveal().moved, true);
  assert.deepEqual(moves, [1834]);
  const after = probe();
  assert.equal(after.state, "feed_ready");
  assert.equal(after.visibleSelectorCandidateCount, 3);
  assert.equal(probe.reveal().moved, false);
  assert.equal(moves.length, 1);
});

test("a reveal rechecks live identity, geometry, focus, route and sender before scrolling", () => {
  for (const change of [
    f => { f.probe.document.hasFocus = () => true; },
    f => { f.probe.view.top = {}; },
    f => { f.probe.view.location.pathname = "/search"; },
    f => { f.probe.document.readyState = "loading"; },
    f => { f.tops.fill(5000, 3); },
    f => { for (const { article } of f.cards.slice(3)) article.isConnected = false; },
    f => { for (const { article } of f.cards.slice(3)) article.checkVisibility = () => false; },
    f => { for (const { links, link } of f.cards.slice(3, 6)) links.push(link("/fixture/status/888")); },
  ]) {
    const f = offscreenFeed();
    assert.equal(f.probe().state, "feed_hydrating");
    change(f);
    assert.equal(f.probe.reveal().moved, false);
    assert.deepEqual(f.moves, []);
  }
  const { probe, moves } = offscreenFeed();
  assert.equal(probe.reveal({ deadline: 1 }).reason, "deadline");
  assert.equal(probe.reveal({}, { id: "fixture", tab: { id: 1 } }).moved, false);
  assert.equal(probe.reveal({}, { id: "other" }).moved, false);
  assert.deepEqual(moves, []);
});

test("visible X placeholders remain structural candidates and do not mark the feed ready", () => {
  const probe = createProbe([
    new Article(),
    new Article({ primary: true, author: "Author", permalink: "https://x.com/author/status/123" }),
    new Article({ text: "Post body without an author" }),
    new Article({ author: "Media author", media: true }),
    new Article({ visible: false }),
  ]);
  const readiness = probe();
  assert.equal(readiness.layout, undefined);
  const diagnostic = probe(true);
  assert.equal(diagnostic.state, readiness.state);
  assert.equal(diagnostic.layout.operation, "readiness_layout");
  assert.equal(diagnostic.layout.viewport.height, 600);
  assert.equal(diagnostic.layout.samples.filter(row => row.visible).length, 4);
  assert.ok(diagnostic.layout.samples.some(row => row.tag === "article" && row.missing.includes("missingPermalink")));
  assert.doesNotMatch(JSON.stringify(diagnostic.layout), /https:|Post body|Media author/);
  assert.equal(readiness.state, "feed_hydrating");
  assert.equal(readiness.diagnosis, "post_evidence_unhydrated");
  assert.equal(readiness.structuralCandidateCount, 5);
  assert.equal(readiness.visibleStructuralCandidateCount, 4);
  assert.equal(readiness.visibleSelectorCandidateCount, 0);
  assert.deepEqual({ ...readiness.candidateRejections }, {
    visibleRejected: 4, missingAuthor: 2, missingText: 3, missingMediaOrQuote: 2, missingPermalink: 2,
  });
});

test("a subsequent X readiness probe admits a post after its author and content hydrate", () => {
  const article = new Article({ primary: true });
  const probe = createProbe([article]);
  assert.equal(probe().state, "feed_hydrating");
  article.author = "Author";
  assert.equal(probe().state, "feed_hydrating");
  article.text = "Hydrated post body";
  assert.equal(probe().state, "feed_ready");
  assert.equal(probe().visibleSelectorCandidateCount, 1);
  assert.equal(probe().candidateRejections.visibleRejected, 0);
});

test("X readiness preserves real alternative markup and media-only posts", () => {
  const probe = createProbe([
    new Article({ author: "Text author", text: "Post body without the tweet article marker" }),
    new Article({ author: "Media author", permalink: "https://x.com/author/status/123", media: true }),
    new Article(),
  ]);
  const readiness = probe();
  assert.equal(readiness.state, "feed_ready");
  assert.equal(readiness.visibleStructuralCandidateCount, 3);
  assert.equal(readiness.visibleSelectorCandidateCount, 2);
  assert.deepEqual({ ...readiness.candidateRejections }, {
    visibleRejected: 1, missingAuthor: 1, missingText: 1, missingMediaOrQuote: 1, missingPermalink: 1,
  });
});

test("Home row and its wrapped primary article yield one readable post with its own author and quote", () => {
  const href = "https://x.com/owner/status/123";
  const quote = new Article({ wrapperHref: "/quoted/status/456", profileHref: "https://x.com/quoted",
    author: "Quoted name", text: "Quoted words" });
  const owner = new Article({ wrapperHref: href, profileHref: "https://x.com/owner",
    author: "Owner name", text: "Owner words", quote });
  const row = owner.parentElement;
  row.tagName = "DIV";
  row.matches = selector => selector === '[role="link"][data-href]' || selector === 'main section[aria-labelledby] ul > li > div[role="link"]';
  const link = { href, closest: () => row };
  row.querySelectorAll = selector => selector === ":scope > article" ? [owner] : selector === 'a[href*="/status/"]' ? [link] : [];
  owner.closest = () => row;
  const probe = createProbe([owner, quote], { homeRows: [row], sharedDOM: true });
  const discovery = probe.discover();
  assert.equal(discovery.candidates.length, 1);
  assert.equal(discovery.candidates[0], owner);
  assert.equal(probe().state, "feed_ready");
  const post = probe.extract(discovery.candidates[0]);
  assert.equal(post.author, "Owner name");
  assert.equal(post.text, "Owner words");
  assert.equal(post.quotedPost?.text, "Quoted words");
  link.href = "https://x.com/other/status/999";
  assert.equal(probe.discover().candidates[0], row);
});

test("Windowed X extracts a wrapped post and quote as separate identities and text", () => {
  const quote = new Article({ wrapperHref: "https://x.com/quoted/status/456", profileHref: "https://x.com/quoted",
    author: "Quoted author", text: "Quoted words" });
  const owner = new Article({ wrapperHref: "/owner/status/123", profileHref: "https://x.com/owner",
    author: "Owner name", text: "Owner words", quote });
  const probe = createProbe([owner, quote]);
  const readiness = probe();
  assert.equal(readiness.state, "feed_ready");
  assert.equal(readiness.structuralCandidateCount, 1);
  assert.equal(readiness.visibleSelectorCandidateCount, 1);
  const block = probe.extract(owner);
  assert.equal(block.author, "Owner name");
  assert.equal(block.text, "Owner words");
  assert.equal(block.permalink, "https://x.com/owner/status/123");
  assert.equal(block.platformId, "x:status:123");
  assert.equal(block.presentation.primaryIdentity.status, "identified");
  assert.equal(block.publishedAt, null);
  assert.equal(block.relationshipType, "quote");
  assert.equal(block.quotedPost.author, "Quoted author");
  assert.equal(block.quotedPost.text, "Quoted words");
  assert.equal(block.quotedPost.permalink, "https://x.com/quoted/status/456");
  assert.equal(block.directContext[0].target.id, "456");
});

test("Windowed X keeps quoted avatars out of image, lazy image and CSS fallbacks", () => {
  const quote = new Article({ wrapperHref: "/quoted/status/456", profileHref: "https://x.com/quoted",
    author: "Quoted author", text: "Quoted words" });
  const owner = new Article({ primary: true, author: "Owner name", text: "Owner words", permalink: detailURL, quote });
  const foreign = "https://pbs.twimg.com/profile_images/456/quote.jpg";
  const primary = "https://pbs.twimg.com/profile_images/123/owner.jpg";
  const background = url => ({ style: { backgroundImage: `url("${url}")` }, querySelectorAll: () => [] });
  const image = { src: foreign };
  const root = background(foreign);
  const images = [image];
  const roots = [root];
  quote.contains = node => node === image || node === root || Article.prototype.contains.call(quote, node);
  for (const article of [quote, owner]) {
    article.querySelectorAll = selector => {
      if (selector === '[data-testid^="UserAvatar-Container-"] img') return article === quote ? [image] : images;
      if (selector === '[data-testid="Tweet-User-Avatar"], [data-testid^="UserAvatar-Container-"]') return roots;
      return Article.prototype.querySelectorAll.call(article, selector);
    };
  }
  const probe = createProbe([owner], { sharedDOM: true });
  const post = probe.extract(owner);
  assert.equal(post.quotedPost.avatarUrl, foreign);
  assert.equal(post.avatarUrl, null);
  images.push({ src: primary });
  assert.equal(probe.extract(owner).avatarUrl, primary);
  images.splice(0, 2, { getAttribute: name => name === "data-src" ? primary : null });
  assert.equal(probe.extract(owner).avatarUrl, primary);
  images.length = 0;
  assert.equal(probe.extract(owner).avatarUrl, null);
  roots.push(background(primary));
  assert.equal(probe.extract(owner).avatarUrl, primary);
});

test("a wrapper URL alone cannot admit a placeholder or let a quote stand in for its author", () => {
  const quote = new Article({ wrapperHref: "/quoted/status/456", profileHref: "https://x.com/quoted",
    author: "Quoted author", text: "Quoted words" });
  const articles = [
    new Article({ wrapperHref: "/empty/status/111", profileHref: "https://x.com/empty", author: "Empty author" }),
    new Article({ wrapperHref: "/owner/status/123", quote }),
    quote,
    new Article({ wrapperHref: "https://x.com.evil.test/fake/status/789", profileHref: "https://x.com/fake",
      author: "Fake author", text: "Fake body" }),
  ];
  const readiness = createProbe(articles)();
  assert.equal(readiness.state, "feed_hydrating");
  assert.equal(readiness.visibleSelectorCandidateCount, 0);
  assert.equal(readiness.candidateRejections.visibleRejected, 3);
});

test("X readiness timeout sends numeric rejection counts in the Bridge failure", async () => {
  const privateURL = "https://private.example/post?token=private";
  const probe = createProbe([new Article({ author: "Private author", media: true, permalink: privateURL })], {
    entries: [{ name: "https://x.com/home", responseStatus: 403 }],
  });
  const service = fs.readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const preparation = service.slice(service.indexOf("async function prepareSourceTab("),
    service.indexOf("async function collectStructuredFeedFallback("));
  const readyCheck = service.slice(service.indexOf("function isSourceCaptureReady("),
    service.indexOf("async function assertTabLease("));
  const navigationProjection = service.slice(service.indexOf("function windowedNavigationForTab("),
    service.indexOf("async function capturePreparedSource("));
  const context = vm.createContext({
    AkuBridgeError, createTabLease,
    sourceDefinition: () => ({}),
    sourceRequiresVisualHydration: () => true,
    sourceHydrationTimeout: () => 12_000,
    waitForSourceReady: async () => probe(true),
    collectStructuredFeedFallback: async () => null,
    restoreTabFocus: async () => {},
    sourceLabel: () => "X",
  });
  vm.runInContext(navigationProjection + preparation + readyCheck, context);
  await assert.rejects(context.prepareSourceTab({ id: 1, windowId: 2, active: true, url: "https://x.com/home" }, "x", true), (error) => {
    const body = JSON.stringify(serializeBridgeError(error));
    const failure = JSON.parse(body);
    assert.equal(failure.code, "source_readiness_failed");
    assert.equal(failure.stage, "readiness");
    assert.equal(failure.details.readiness.layout.samples[0].tag, "article");
    assert.match(failure.message, /rejected=1, missing-author=0, missing-text=1, missing-media-or-quote=0, missing-permalink=1/);
    assert.deepEqual(failure.details.readiness.candidateRejections, {
      visibleRejected: 1, missingAuthor: 0, missingText: 1, missingMediaOrQuote: 0, missingPermalink: 1,
    });
    assert.equal(failure.details.windowedNavigation.httpStatus, 403);
    assert.equal(failure.details.windowedNavigation.tabOpenedForCapture, true);
    assert.doesNotMatch(body, /private/i);
    return true;
  });
});

test("Windowed X carries navigation diagnostics through the capture result and failure", async () => {
  const readiness = createProbe([], {
    entries: [{ name: "https://x.com/home", responseStatus: 200, nextHopProtocol: "h3" }],
  })();
  let captureError;
  const service = fs.readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const capture = service.slice(service.indexOf("async function captureWithSourceTabRecovery("),
    service.indexOf("async function capturePreparedSource("));
  const context = vm.createContext({
    chrome: {},
    sourceAccessGranted: async () => true,
    findOrOpenSourceTab: async () => ({ readiness, opened: false, restoreFocus: async () => ({}) }),
    capturePreparedSource: async () => {
      if (captureError) throw captureError;
      return { coverage: {} };
    },
    observationEvidenceBlockCount: () => 1,
    shouldCloseOpenedSourceTab: () => false,
    shouldRetrySourceTab: () => false,
    sourceDefinition: () => ({}),
  });
  vm.runInContext(capture, context);
  const command = { payload: { source: "x" } };
  const { coverage } = await context.captureWithSourceTabRecovery(command);
  assert.equal(coverage.windowedNavigation.httpStatus, 200);
  assert.equal(coverage.windowedNavigation.tabOpenedForCapture, false);
  const followUp = await context.captureWithSourceTabRecovery({ payload: { source: "x", acquisitionRound: 2 } });
  assert.equal(followUp.coverage.windowedNavigation, undefined);
  captureError = new AkuBridgeError("freshness_unavailable", "source_freshness", "Fixture error", { existing: true });
  await assert.rejects(context.captureWithSourceTabRecovery(command), (error) => {
    const failure = serializeBridgeError(error);
    assert.equal(failure.stage, "source_freshness");
    assert.equal(failure.details.existing, true);
    assert.equal(failure.details.windowedNavigation.httpStatus, 200);
    return true;
  });
});

test("Windowed X recapture records only the final tab route category before closing the tab", async () => {
  const service = fs.readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const capture = service.slice(service.indexOf("async function captureWithSourceTabRecovery("),
    service.indexOf("async function capturePreparedSource("));
  const targetUrl = "https://x.com/owner/status/12345";
  let tabUrl, closed, empty, selection;
  const context = vm.createContext({
    URL, AkuBridgeError,
    chrome: { tabs: {
      get: async () => {
        assert.equal(closed, false);
        if (!tabUrl) throw new Error("tab closed");
        return { url: tabUrl };
      },
      remove: async () => { closed = true; },
    } },
    sourceAccessGranted: async () => true,
    findOrOpenSourceTab: async () => ({ tab: { id: 17 }, opened: true, restoreFocus: async () => ({}) }),
    capturePreparedSource: async () => ({
      pageUrl: targetUrl + "?private_query=1",
      coverage: selection ? { xRecaptureSelection: selection } : {},
      snapshots: [],
    }),
    observationEvidenceBlockCount: () => empty ? 0 : 1,
    emptyCaptureDiagnostics,
    shouldCloseOpenedSourceTab: () => true,
    shouldRetrySourceTab: () => false,
    sourceDefinition: () => ({}),
  });
  vm.runInContext(capture, context);
  const command = { type: "recapture_media", payload: { source: "x", targetUrl } };
  for (const [url, expected, from = "tab"] of [
    ["https://x.com/i/web/status/12345?private_query=1#fragment", "target_status"],
    ["https://x.com/other/status/67890", "other_status"],
    ["https://x.com/home?private_query=1", "feed"],
    ["https://x.com/i/flow/login?private_query=1", "login"],
    ["https://x.com/account/access", "challenge"],
    ["https://x.com.evil.example/home", "outside_x"],
    [null, "target_status", "observation"],
  ]) {
    tabUrl = url;
    closed = false;
    const result = await context.captureWithSourceTabRecovery(command);
    assert.equal(JSON.stringify(result.coverage.xRecaptureRoute), JSON.stringify({ source: from, kind: expected }));
    assert.equal(closed, true);
  }
  tabUrl = "https://x.com/home";
  empty = true;
  closed = false;
  await assert.rejects(context.captureWithSourceTabRecovery(command), error => {
    assert.equal(error.code, "capture_empty");
    assert.equal(error.details.xRecaptureRoute.kind, "feed");
    return true;
  });
  selection = { outcome: "target_not_identified", targetMatchCount: 0 };
  await assert.rejects(context.captureWithSourceTabRecovery(command), error => {
    const failure = serializeBridgeError(error);
    assert.equal(failure.code, "recapture_target_not_observed");
    assert.deepEqual(failure.details.xRecaptureSelection, selection);
    assert.equal(failure.details.xRecaptureRoute.kind, "feed");
    return true;
  });
});

test("Windowed X recapture selects the exact article before the normal candidate cap", async () => {
  const target = new Article({ wrapperHref: "/owner/status/12345" });
  const replies = Array.from({ length: 6 }, (_, index) => new Article({
    primary: true, permalink: `https://x.com/reply/status/${67890 + index}`,
  }));
  const { observation, extracted, delays } = await captureXRecaptureFixture([...replies, target]);
  const [snapshot] = observation.snapshots;
  assert.deepEqual(extracted, [target]);
  assert.deepEqual(delays, []);
  assert.equal(snapshot.blocks[0].platformId, "x:status:12345");
  assert.equal(observation.coverage.xRecaptureSelection.outcome, "target_captured");
  assert.equal(observation.coverage.xRecaptureSelection.scannedCount, 7);
  assert.equal(Object.hasOwn(snapshot, "xRecaptureSelection"), false);
});

test("Windowed X single-post session uses the existing exact target selection", async () => {
  const target = new Article({ wrapperHref: "/owner/status/12345" });
  const replies = Array.from({ length: 6 }, (_, index) => new Article({
    primary: true, permalink: `https://x.com/reply/status/${67890 + index}`,
  }));
  const { observation, extracted, delays } = await captureXRecaptureFixture([...replies, target], { mode: "capture_single_post" });
  assert.deepEqual(extracted, [target]);
  assert.deepEqual(delays, []);
  assert.equal(observation.snapshots.length, 1);
  assert.equal(observation.snapshots[0].blocks[0].platformId, "x:status:12345");
});

test("Windowed X video recapture passes one validated status ID to the MAIN-world resolver", async () => {
  const service = fs.readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const resolverRequests = [];
  const context = vm.createContext({
    URL, isNativePostUrl, captureWithParallelStructuredMedia, collectStructuredMediaWithinBudget,
    chrome: { scripting: { executeScript: async request => {
      if (request.func) resolverRequests.push(request.args[0]);
      return [{ result: { candidates: [] } }];
    } } },
    assertTabLease: async () => {},
    inspectCaptureSurface: async () => ({}),
    normalizeSourceTabLifecycle: () => ({}),
    recoverSourceFreshness: async () => ({}),
    sourceDefinition: () => ({ structuredMediaCollector: "x_response" }),
    collectFromTabWithDeadline: async () => ({ ok: true, observation: {} }),
    deliverStructuredMediaEvidence: async () => true,
    resolveXStructuredMediaInMainWorld: () => {},
    STRUCTURED_MEDIA_COLLECTION_BUDGET_MS: 250,
    STRUCTURED_MEDIA_DELIVERY_WAIT_MS: 250,
  });
  for (const [start, end] of [
    ["function xStatusIdFromPath(", "async function claimCommand("],
    ["function assertRecaptureTarget(", "async function prepareSourceTab("],
  ]) {
    vm.runInContext(service.slice(service.indexOf(start), service.indexOf(end)), context);
  }
  context.structuredMediaCollectors = new Map([["x_response", context.collectXStructuredMediaEvidence]]);
  const capture = (type, targetUrl) => context.capturePreparedSource({
    id: "fixture", type, payload: { source: "x", targetUrl },
  }, { tab: { id: 7 } }, 0);
  await capture("recapture_media", detailURL);
  await capture("collect");
  await capture("recapture_media", "https://x.com/home");
  assert.equal(resolverRequests.length, 2);
  assert.deepEqual([...resolverRequests[0].candidateIds], ["x:status:12345"]);
  assert.equal(resolverRequests[0].maxTraversalNodes, 1_500);
  assert.equal(resolverRequests[0].maxDepth, 9);
  assert.equal(resolverRequests[0].maxMediaDepth, 16);
  assert.equal(resolverRequests[1].candidateIds, undefined);
  assert.equal(resolverRequests[1].maxDepth, 9);
  assert.equal(resolverRequests[1].maxMediaDepth, undefined);
});

test("Windowed X recognizes a detail article's direct date permalink without a time element", async () => {
  const detail = new DetailArticle({ links: [[detailPath], [`${detailPath}/analytics`]] });
  const probe = createProbe([detail], { url: detailURL, sharedDOM: true });
  assert.equal(probe().state, "feed_ready");
  const block = probe.extract(detail);
  assert.equal(block.platformId, "x:status:12345");
  assert.equal(block.presentation.permalinkSource, "detail_date_anchor");
  assert.equal(block.author, "Owner name");
  assert.equal(block.text, "Detail post body");
  assert.equal(block.publishedAt, null);
  const reply = new Article({ wrapperHref: "/reply/status/67890" });
  const { extracted, observation } = await captureXRecaptureFixture([reply, detail]);
  assert.deepEqual(extracted, [detail]);
  assert.equal(observation.coverage.xRecaptureSelection.targetMatchCount, 1);
  assert.equal(observation.coverage.xRecaptureSelection.outcome, "target_captured");
});

test("Windowed X never substitutes detail-page links from replies, quotes, or analytics", async () => {
  const reply = new DetailArticle({ wrapperHref: "/reply/status/67890" });
  const unrelated = [
    reply,
    new DetailArticle({ links: [[`${detailPath}/analytics`]] }),
    new DetailArticle({ links: [[detailPath, "quote"]] }),
    new DetailArticle({ outerArticle: reply }),
    new DetailArticle({ links: [[detailPath, "body"]] }),
    new DetailArticle({ links: [["/reply/status/67890"]] }),
    new DetailArticle({ links: [[`https://x.com.evil.test${detailPath}`]] }),
  ];
  const { extracted, observation } = await captureXRecaptureFixture(unrelated);
  assert.deepEqual(extracted, []);
  assert.equal(observation.coverage.xRecaptureSelection.targetMatchCount, 0);
  assert.equal(emptyCaptureDiagnostics(observation).xRecaptureSelection.outcome, "target_not_identified");
  assert.equal(Object.hasOwn(observation.snapshots[0], "xRecaptureSelection"), false);
  const detail = new DetailArticle();
  assert.equal(createProbe([detail], { sharedDOM: true })().state, "feed_hydrating");
  assert.equal(createProbe([detail], { url: `${detailURL}/analytics`, sharedDOM: true })().state, "feed_hydrating");
  const placeholder = new DetailArticle({ text: "" });
  assert.equal(createProbe([placeholder], { url: detailURL, sharedDOM: true })().state, "feed_hydrating");
});

test("Windowed X recapture reports why the target could not be admitted", async () => {
  const target = new Article({ wrapperHref: "/owner/status/12345" });
  const other = new Article({ wrapperHref: "/other/status/67890" });
  const quote = new Article({ wrapperHref: "/owner/status/12345" });
  const quoting = new Article({ wrapperHref: "/other/status/67890", quote });
  const conflicting = new Article({ wrapperHref: "/owner/status/12345", permalink: "https://x.com/other/status/67890" });
  for (const [candidates, options, outcome, delays] of [
    [[other, quoting, quote, conflicting], {}, "target_not_identified", [150]],
    [[new Article({ wrapperHref: "/owner/status/12345", visible: false })], {}, "target_not_visible", []],
    [[target, new Article({ wrapperHref: "/owner/status/12345" })], {}, "ambiguous_target", []],
    [[target], { pageURL: "https://x.com/home" }, "target_route_mismatch", []],
    [[target], { invalidQuality: true }, "target_quality_rejected", []],
    [[target], { routeChanges: true }, "target_route_mismatch", []],
    [[target], { identityChanges: true }, "target_identity_changed", []],
  ]) {
    const result = await captureXRecaptureFixture(candidates, options);
    assert.equal(result.observation.snapshots[0].blocks.length, 0, outcome);
    assert.equal(result.observation.coverage.xRecaptureSelection.outcome, outcome);
    assert.deepEqual(result.delays, delays, outcome);
    if (outcome === "target_not_identified") {
      assert.equal(result.observation.coverage.xRecaptureSelection.conflictingIdentityCount, 1);
      assert.equal(result.extracted.length, 0);
    }
  }
  const late = await captureXRecaptureFixture([other], { afterDelay: [other, target] });
  assert.deepEqual(late.delays, [150]);
  assert.deepEqual(late.extracted, [target]);
  assert.equal(late.observation.coverage.xRecaptureSelection.outcome, "target_captured");
  assert.equal(late.observation.coverage.xRecaptureSelection.rescanned, true);
});

async function captureXRecaptureFixture(candidates, options = {}) {
  const targetURL = detailURL;
  const extracted = [], delays = [];
  const context = vm.createContext({
    URL, performance,
    window: { location: new URL(options.pageURL ?? targetURL) },
    document: { scripts: options.scripts ?? [], querySelectorAll: selector => (delays.length && options.afterDelay || candidates)
      .filter(article => selector !== 'article[data-testid="tweet"]' || article.primary) },
    isVisibleInViewport: article => article.visible,
    assertNoXAccessChallenge: () => {}, updateCaptureProgress: () => {},
    findPermalinkDetails: () => null, waitForValue: () => null,
    expandSourceContent: () => null, restoreSourceContent: () => {},
    compactText: value => String(value ?? "").trim(),
    uniqueElements: values => [...new Set(values)],
    delay: async milliseconds => { delays.push(milliseconds); },
    normalizeCandidateDiagnostics: () => null,
    readScrollPosition: () => ({ x: 0, y: 0 }), viewportHeight: () => 900,
    getScrollContext: () => null, describeScrollContext: () => null,
    restoreScrollContext: () => true,
    CAPTURE_DEADLINE_RESERVE_MS: 100,
    sourceMatchesPage: () => true,
    summarizeFieldCoverage: () => null,
    qualityPolicy: { summarize: () => ({ verdict: "complete" }) },
    blockIdentity: block => block.platformId,
    sourceEvents: () => [],
    mediaAcquisitionEngine: {
      observe: () => null,
      acquire: async () => ({ media: [], audit: { outcome: "not_applicable" } }),
      summarize: () => ({ outcomes: {} }),
    },
    mediaPostProcessor: { withPlaybackStatus: (_source, _media, audit) => audit },
    evaluateBlockQuality: () => ({ verdict: options.invalidQuality ? "invalid" : "complete", evidenceModalities: ["text"], issues: [] }),
    extractBlock: article => {
      extracted.push(article);
      if (options.routeChanges) context.window.location = new URL("https://x.com/home");
      const permalink = options.identityChanges ? "https://x.com/other/status/67890"
        : context.AkuSourceAdapters.get("x").resolveIdentity(article).permalink;
      return { permalink, platformId: context.AkuSourceAdapters.get("x").platformIdFromCandidates([permalink]), media: [] };
    },
  });
  for (const file of ["capture-primitives.js", "source-adapter-runtime.js", "adapters/x-adapter.js", "bounded-capture-policy.js",
    "shared-dom-engine/browser-runtime.js", "adapters/x-dom-shadow.js"]) {
    vm.runInContext(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"), context);
  }
  context.sourceAdapters = context.AkuSourceAdapters;
  context.capturePolicy = context.AkuBoundedCapturePolicy;
  context.capturePrimitives = context.AkuCapturePrimitives;
  const source = fs.readFileSync(new URL("../content-script.js", import.meta.url), "utf8");
  for (const [start, end] of [
    ["  async function collectBoundedObservation(", "  async function captureVisibleSnapshot("],
    ["  async function captureVisibleSnapshot(", "  function assertNoXAccessChallenge("],
    ["  function admittedBlockKey(", "  function extractBlock("],
    ["  function discoverSourceCandidates(", "  function sourceMatchesPage("],
  ]) {
    vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end)), context);
  }
  const observation = await context.collectBoundedObservation({
    source: "x", mode: options.mode ?? "recapture_media", targetUrl: targetURL, scrolls: 0,
    maxBlocksPerSnapshot: 5, qualityRetryBudget: 1, qualityRetrySettleMs: 150, sourceFreshness: {},
  });
  return { observation, extracted, delays };
}

test("single-post capture attaches the exact parent from the detail document without a network lookup", async () => {
  const data = { tweet_result_by_rest_id: { result: {
    __typename: "Tweet", rest_id: "12345", reply_to_results: { rest_id: "67890" },
  } } };
  const textContent = '($R=>$R[48].next({value:' + JSON.stringify(JSON.stringify({ data })) + '}))($R)';
  const { observation } = await captureXRecaptureFixture([new DetailArticle()], {
    mode: "capture_single_post", scripts: [{ textContent }],
  });
  const reply = observation.snapshots[0].blocks[0].directContext[0];
  assert.equal(reply.target.id, "67890");
  assert.equal(reply.provenance, "observed_response");
});

test("X extends a single reveal for distant verified articles and still requires a fresh probe", () => {
  for (const [top, step] of [[3307, 3283], [3709, 3668]]) {
    const { probe, moves, tops } = offscreenFeed();
    tops.fill(5800, 3);
    tops[5] = top;
    assert.equal(probe().state, "feed_hydrating");
    assert.deepEqual({ ...probe.reveal() }, { ok: true, moved: true, reason: "requested",
      targetTopPx: top, viewportHeightPx: 917, distancePx: step });
    assert.deepEqual(moves, [step]);
    assert.equal(probe().state, "feed_ready");
  }
});

test("X3 preserves the lead-in without expanding reach or authorizing another scroll", () => {
  const adapter = createProbe([]).adapter;
  assert.equal(adapter.readinessLeadIn({ target: 1000, distance: 976, height: 600 }), 0);
  assert.equal(adapter.readinessLeadIn({ target: 1000, distance: 976, height: 640 }), 296);
  for (const [top, original, lead] of [[1686, 1662, 434], [3307, 3283, 434], [3709, 3668, 417]]) {
    const { probe, moves, tops } = offscreenFeed();
    tops.fill(5800, 3);
    tops[5] = top;
    assert.equal(probe().state, "feed_hydrating");
    assert.deepEqual({ ...probe.reveal({ preserveLeadIn: true }) }, { ok: true, moved: true, reason: "requested",
      targetTopPx: top, viewportHeightPx: 917, distancePx: original - lead, leadInPx: lead });
    assert.deepEqual(moves, [original - lead]);
    assert.equal(probe().state, "feed_ready");
    assert.equal(probe.reveal({ preserveLeadIn: true }).moved, false);
    assert.equal(moves.length, 1);
  }
});

test("X explains rejected reveal geometry and live state without scrolling", () => {
  const { probe, moves, tops, cards } = offscreenFeed();
  tops.fill(5000, 3);
  assert.deepEqual({ ...probe.reveal() }, { ok: true, moved: false, reason: "too_far", targetTopPx: 5000, viewportHeightPx: 917 });
  for (const { article } of cards.slice(3)) article.checkVisibility = () => false;
  assert.equal(probe.reveal().reason, "hidden");
  for (const { article } of cards.slice(3)) article.isConnected = false;
  assert.equal(probe.reveal().reason, "detached");
  probe.document.readyState = "loading";
  assert.equal(probe.reveal().reason, "state_changed");
  probe.document.hasFocus = () => true;
  assert.equal(probe.reveal().reason, "guard_failed");
  assert.deepEqual(moves, []);
});
