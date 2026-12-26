import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const urn = "urn:li:ugcPost:123456789";
const target = "https://www.linkedin.com/feed/update/" + urn + "/";
const foreign = "urn:li:ugcPost:987654321";
const key = "linkedin:ugcpost:123456789";

function fixture(href = target) {
  const location = new URL(href);
  const articles = [], buttons = [];
  const main = { querySelectorAll: () => buttons, contains: node => node?.main === main };
  const document = { readyState: "complete", querySelector: sel => sel.includes("main") ? main : null,
    querySelectorAll: sel => sel === "main article" ? articles : [] };
  const context = vm.createContext({ window: { location }, location, document, URL, Date, setTimeout,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) });
  for (const path of ["source-adapter-runtime.js", "linkedin-permalink-policy.js", "capture-primitives.js",
    "adapters/linkedin-adapter.js"]) vm.runInContext(fs.readFileSync(new URL(path, root), "utf8"), context);
  const adapter = context.AkuSourceAdapters.get("linkedin");
  const selectors = context.AkuLinkedInPermalinkPolicy;
  function add(id = null, excluded = "") {
    const article = { parentElement: main, main, isConnected: true, matches: () => false,
      contains: n => n === article || n === wrapper || n === inner || own.includes(n),
      getAttribute: k => k === "data-urn" ? id : null, querySelectorAll: () => [],
      querySelector: sel => sel.startsWith("button") ? menu : sel.includes("expandable-text-box") ? body : null,
      closest: sel => sel === selectors.primaryCardSelector || sel.includes("article") ? article : null };
    const body = { innerText: "Synthetic post ".repeat(12), querySelector: () => null };
    const menu = { getAttribute: () => "Open control menu for post by Fixture" };
    const wrapper = { main, parentElement: article, closest: sel => article.closest(sel) };
    const inner = { main, parentElement: wrapper, innerText: body.innerText, contains: n => n === inner,
      closest: sel => excluded && sel.includes(excluded) ? inner : article.closest(sel),
      querySelectorAll: sel => sel.startsWith("button") ? own : [], getAttribute: () => null };
    const own = ["Like", "Comment"].map(action => ({ parentElement: inner,
      getAttribute: k => k === "aria-label" ? action : null }));
    articles.push(article);
    buttons.push(...own);
    return article;
  }
  const discover = recaptureTarget => adapter.discoverCandidates({ recaptureTarget,
    compactText: v => String(v ?? "").trim(), uniqueElements: a => [...new Set(a)] });
  const state = (d, overrides) => context.AkuCapturePrimitives.sourceReadinessState({
    feedRootPresent: true, documentReady: true, candidateCount: d.candidates.length,
    visibleCandidateCount: d.candidates.length, ...overrides });
  Object.assign(context, {
    runtimeRevision: "fixture", sourceAdapters: context.AkuSourceAdapters,
    capturePrimitives: context.AkuCapturePrimitives, compactText: v => String(v ?? "").trim(),
    uniqueElements: a => [...new Set(a)], getScrollContext: () => context.window,
    describeScrollContext: () => "window", summarizeVisualHydration: () => ({}), isVisibleInViewport: () => true,
  });
  const script = fs.readFileSync(new URL("content-script.js", root), "utf8");
  for (const [from, to] of [
    ["  function probeSourceReadiness(", "  async function collectBoundedObservation("],
    ["  function candidateVisible(", "  function assertNoXAccessChallenge("],
    ["  function discoverSourceCandidates(", "  function normalizeHttpUrl("],
  ]) vm.runInContext(script.slice(script.indexOf(from), script.indexOf(to)), context);
  const probe = url => context.probeSourceReadiness("linkedin", true, false, null, false, url);
  return { main, buttons, selectors, adapter, add, discover, state, location, probe };
}

test("LinkedIn detail recovers the article around nested action controls only for recapture", () => {
  const f = fixture();
  const article = f.add();
  const original = f.discover();
  assert.equal(original.semanticCandidateCount, 0);
  assert.equal(original.actionAnchoredCandidateCount, 1);
  assert.equal(f.state(original), "selector_mismatch");
  const detail = f.discover(target);
  assert.equal(f.state(detail), "feed_ready");
  assert.equal(detail.candidates.length, 1);
  assert.equal(detail.candidates[0], article);
  assert.equal(f.state(detail, { loginRequired: true }), "login_required");
  assert.equal(f.state(detail, { availability: { state: "source_unavailable" } }), "source_unavailable");
  assert.equal(f.state(original, { documentReady: false }), "loading");
  assert.equal(f.state(f.discover()), "selector_mismatch");
});

test("LinkedIn detail excludes comments, quotes, recommendations and ambiguous cards", () => {
  for (const marker of ["comment", "repost-content", "aside", "recommend"]) {
    const f = fixture();
    f.add(null, marker);
    assert.equal(f.discover(target).candidates.length, 0, marker);
  }
  const f = fixture();
  f.add(foreign);
  assert.equal(f.discover(target).candidates.length, 0);
  const own = f.add(urn);
  assert.equal(f.discover(target).candidates[0], own);
  f.add(urn);
  assert.equal(f.discover(target).candidates.length, 0);
  const ambiguous = fixture();
  ambiguous.add();
  ambiguous.add();
  assert.equal(ambiguous.discover(target).candidates.length, 0);
});

test("LinkedIn detail requires both the exact trusted route and independent post evidence", () => {
  for (const href of [target.replace(urn, foreign), target.replace("www.linkedin.com", "example.org"),
    target.replace("https:", "http:"), target + "extra", "https://www.linkedin.com/feed/"]) {
    const f = fixture(href);
    f.add(urn);
    assert.equal(f.discover(target).candidates.length, 0);
  }
  const f = fixture();
  f.add();
  const rec = f.adapter.recapture;
  assert.equal(rec.id(target), key);
  assert.equal(rec.id("/feed/update/" + urn), null);
  assert.ok(rec.reject({}, key));
  assert.ok(rec.reject({ permalink: target }, key));
  assert.ok(rec.reject({ platformId: key, permalink: target.replace(urn, foreign) }, key));
  assert.equal(rec.reject({ platformId: key, permalink: target }, key), null);
  f.location.pathname = "/feed/";
  assert.ok(rec.reject({ platformId: key, permalink: target }, key));
});

test("detail records one structural rejection per candidate without changing feed admission", () => {
  for (const [marker, reason] of [["comment", "comment"], ["repost-content", "repost"],
    ["aside", "sidePanel"], ["recommend", "recommendation"]]) {
    const f = fixture();
    f.add(null, marker);
    const probe = f.probe(target);
    assert.equal(probe.state, "selector_mismatch");
    assert.deepEqual({ ...probe.linkedInDetail.rejections }, { [reason]: 1 });
    assert.equal(probe.linkedInDetail.primaryCount, 0);
    assert.equal(f.probe().linkedInDetail, undefined);
  }
});

test("detail separates containment, nesting and node ownership, recording the first failure only", () => {
  for (const reason of ["outsideMain", "ownerOutsideMain", "nestedCard", "ownershipConflict"]) {
    const f = fixture();
    const article = f.add(null, reason === "outsideMain" ? "comment" : "");
    const inner = f.buttons[0].parentElement;
    if (reason === "outsideMain") inner.main = null;
    if (reason === "ownerOutsideMain") article.main = null;
    if (reason === "nestedCard") article.parentElement = { closest: () => ({}) };
    if (reason === "ownershipConflict") {
      const closest = inner.closest;
      inner.closest = sel => sel === f.selectors.primaryCardSelector ? inner : closest(sel);
    }
    const d = f.discover(target);
    assert.equal(d.actionAnchoredCandidateCount, 1);
    assert.deepEqual({ ...d.linkedInDetail.rejections }, { [reason]: 1 });
    assert.equal(d.candidates.length, 0);
  }
});

test("rejection counters saturate, stay anonymous and never suppress a later valid candidate", () => {
  const f = fixture();
  for (let i = 0; i < 40; i++) f.add(foreign, "comment");
  const valid = f.add(urn);
  const d = f.discover(target);
  assert.deepEqual({ ...d.linkedInDetail.rejections }, { comment: 32 });
  assert.equal(d.candidates[0], valid);
  assert.doesNotMatch(JSON.stringify(d.linkedInDetail), /https|Fixture|urn:|123456789|987654321/);
  assert.equal(f.discover(target.replace(urn, foreign) + "more").linkedInDetail.rejections, undefined);
});

test("a matching wrapper hint never bypasses an excluded subtree or exposes the native ID", () => {
  const f = fixture();
  const article = f.add(urn, "comment");
  article.main.querySelector = sel => sel === "video" ? { closest: () => null } : {};
  const original = article.querySelector;
  article.querySelector = sel => sel === "video" ? {} : original(sel);
  const d = f.probe(target).linkedInDetail;
  assert.equal(d.primaryCount, 0);
  assert.deepEqual({ ...d.rejections }, { comment: 1 });
  assert.equal(d.structure.targetIdentity, 1);
  assert.equal(d.structure.ancestorMenuVideo, 1);
  assert.equal(d.structure.withBody, 1);
  assert.equal(d.structure.mainVideo, 1);
  assert.equal(d.structure.mainMenu, 1);
  assert.equal(d.structure.excludedVideo, undefined);
  assert.doesNotMatch(JSON.stringify(d), /123456789|https|Fixture/);
});

// The same coarse signals as the v201 receipt, with no saved LinkedIn markup.
function wrappedPost(extra = "") {
  const f = fixture();
  const main = f.main;
  const shell = element(main, '[data-testid*="comment" i]');
  const item = element(shell, '[role="listitem"]');
  const group = element(element(item, extra));
  const video = element(group, "video");
  const body = element(group, '[data-testid="expandable-text-box"]');
  body.innerText = "Synthetic post body ".repeat(8);
  const menu = element(group, 'button[aria-label^="Open control menu for post by"]');
  menu.getAttribute = k => k === "aria-label" ? "Open control menu for post by Fixture" : null;
  const controls = ["Like", "Comment"].map(label => {
    const button = element(group, "button");
    button.getAttribute = k => k === "aria-label" ? label : null;
    return button;
  });
  group.innerText = body.innerText;
  f.buttons.push(...controls);
  main.querySelectorAll = sel => sel.startsWith("button,") ? f.buttons : find(main, sel);
  main.querySelector = sel => find(main, sel)[0] ?? null;
  function find(parent, sel) {
    return (parent.nodes ?? []).flatMap(n => [...(n.matches(sel) ? [n] : []), ...find(n, sel)]);
  }
  function element(parentElement, marker = "") {
    const node = { main, parentElement, marker, isConnected: true, getAttribute: () => null,
      matches(sel) { return !!this.marker && sel.split(/,\s*/).includes(this.marker); },
      closest(sel) { return this.matches(sel) ? this : this.parentElement.closest?.(sel) ?? null; },
      contains(n) { return this === n || !!this.nodes?.some(child => child.contains(n)); },
      querySelectorAll(sel) { return find(this, sel); },
      querySelector(sel) { return find(this, sel)[0] ?? null; } };
    (parentElement.nodes ??= []).push(node);
    return node;
  }
  return { ...f, shell, item, video, menu, body, group, element };
}

test("a comment test ID above an isolated detail list item permits only pending identity recovery", () => {
  const f = wrappedPost();
  const d = f.discover(target);
  assert.equal(d.actionAnchoredCandidateCount, 1);
  assert.equal(d.semanticCandidateCount, 0);
  assert.equal(d.linkedInDetail.rejections.comment, 1);
  assert.equal(d.linkedInDetail.structure.directMenuVideo, 1);
  assert.equal(d.linkedInDetail.structure.excludedVideo, 1);
  assert.equal(d.linkedInDetail.structure.withBody, 1);
  assert.equal(d.linkedInDetail.pendingCount, 1);
  assert.equal(d.linkedInDetail.matchCount, 0);
  assert.equal(d.candidates[0], f.item);
  assert.equal(f.adapter.ownsPostNode(f.item, f.video), true);
  assert.equal(f.selectors.ownsPrimaryNode(f.item, f.video), false);
  assert.ok(f.adapter.recapture.reject({ permalink: target }, key));
  assert.equal(f.discover().candidates.length, 0);
  assert.equal(f.adapter.ownsPostNode(f.item, f.video), false);
});

test("detail shell cannot override comments, quotes, side panels, recommendations or nested cards", () => {
  for (const marker of ['[role="comment"]', '[data-comment-id]', '.comments-comments-list',
    '[data-testid*="comment" i]', '.update-components-mini-update-v2', 'aside',
    '[data-view-name*="recommend" i]', 'article', '[role="listitem"]']) {
    const f = wrappedPost(marker);
    assert.equal(f.discover(target).candidates.length, 0, marker);
  }
  for (const mutate of [
    f => { f.group.marker = '[data-testid*="comment" i]'; },
    f => { f.video.marker = ""; },
    f => { f.body.marker = ""; },
    f => { f.element(f.group, "video"); },
    f => { f.element(f.item, f.menu.marker); },
    f => { f.item.getAttribute = k => k === "data-urn" ? foreign : null; },
    f => { f.location.href = target.replace(urn, foreign); },
  ]) {
    const f = wrappedPost();
    mutate(f);
    assert.equal(f.discover(target).candidates.length, 0, String(mutate));
  }
});

test("detail ownership expires on route, wrapper or live marker changes", () => {
  for (const mutate of [
    f => { f.location.href = target.replace(urn, foreign); },
    f => { f.item.parentElement = f.element(f.main, '[data-testid*="comment" i]'); },
    f => { f.group.marker = '[role="comment"]'; },
  ]) {
    const f = wrappedPost();
    assert.equal(f.discover(target).candidates.length, 1);
    mutate(f);
    assert.equal(f.adapter.ownsPostNode(f.item, f.video), false);
  }
});

test("detail identity diagnostics distinguish v202 failures without copying post values", () => {
  for (const [block, reason] of [
    [null, "block_missing"], [{}, "permalink_missing"], [{ permalink: target }, "id_missing"],
    [{ platformId: "linkedin:ugcpost:987654321", permalink: target }, "id_mismatch"],
    [{ platformId: key, permalink: target.replace(urn, foreign) }, "permalink_mismatch"],
    [{ platformId: key, permalink: target }, null],
  ]) {
    const f = fixture();
    const selected = f.adapter.recapture.select(f.adapter, [f.add(urn)], key, () => true);
    const trace = selected.diagnostics;
    assert.equal(f.adapter.recapture.reject(block, key), reason ? "target_identity_mismatch" : null);
    if (reason) {
      selected.recordRejection("initial", block);
      selected.recordRejection("revalidation", null);
      assert.equal(trace.identity.reason, reason);
      assert.equal(trace.identity.phase, "initial");
      assert.equal(trace.identity.checkFailures, 2);
    } else assert.equal(trace.identity, undefined);
    assert.doesNotMatch(JSON.stringify(trace), /https|Fixture|urn:|123456789|987654321/);
  }
});

test("detail separates changed route, invalid proof, document and late identity loss", () => {
  for (const reason of ["route_changed", "proof_invalid", "document_changed", "id_missing"]) {
    const f = fixture();
    const item = f.add();
    const selected = f.adapter.recapture.select(f.adapter, [item], key, () => true);
    if (reason === "route_changed") f.location.href = target.replace(urn, foreign);
    if (reason === "document_changed") item.ownerDocument = {};
    selected.recordRejection("revalidation", { permalink: target }, reason === "proof_invalid" ? { url: target } : null);
    assert.equal(selected.diagnostics.identity.reason, reason);
    assert.equal(selected.diagnostics.identity.phase, "revalidation");
  }
});

test("the content probe scopes detail discovery and preserves access and availability states", () => {
  const f = fixture();
  f.add();
  assert.equal(f.probe().state, "selector_mismatch");
  assert.equal(f.probe(target).state, "feed_ready");
  assert.equal(f.probe(target).visibleSelectorCandidateCount, 1);
  assert.deepEqual({ ...f.probe(target).linkedInDetail }, { routeMatch: true, mainPresent: true,
    primaryCount: 1, matchCount: 0, pendingCount: 1 });
  assert.equal(fixture("https://www.linkedin.com/404/").probe(target).state, "source_unavailable");
  assert.equal(fixture("https://www.linkedin.com/login").probe(target).state, "login_required");
  assert.equal(fixture("https://example.org/").probe(target).state, "wrong_page");
});

test("a stale content script receives the same target after injection, never on a feed probe", async () => {
  const source = fs.readFileSync(new URL("../service-worker.js", import.meta.url), "utf8");
  const requests = [];
  const context = vm.createContext({
    bridgeCapabilities: () => ({ runtimeRevision: "fixture", adapterVersions: { linkedin: "v1" } }),
    SOURCE_SCRIPT_FILES: [], chrome: {
      tabs: { async sendMessage(id, message) { requests.push(message); return null; } },
      scripting: { async executeScript() {} },
    },
  });
  vm.runInContext(source.slice(source.indexOf("async function probeSourceReadiness("),
    source.indexOf("async function probeSourceSessions(")), context);
  await context.probeSourceReadiness(1, "linkedin", true, target);
  await context.probeSourceReadiness(1, "linkedin", true);
  assert.deepEqual(requests.map(r => r.recaptureTarget), [target, target, undefined, undefined]);
});

function observationFixture() {
  const f = wrappedPost();
  assert.equal(f.discover(target).candidates[0], f.item);
  const nodes = [];
  const original = f.item.querySelectorAll.bind(f.item);
  f.item.querySelectorAll = sel => sel === "*" ? nodes : original(sel);
  f.item.getAttributeNames = f.shell.getAttributeNames = () => [];
  f.main.matches = () => true;
  const addSignal = (parent, key, value) => {
    const node = f.element(parent);
    node.getAttributeNames = () => [key];
    node.getAttribute = k => k === key ? node.value : null;
    node.value = value;
    nodes.push(node);
    return node;
  };
  const observe = () => f.adapter.recapture.probeIdentity(() => f.item, target);
  return { ...f, observe, addSignal };
}

test("direct observation reports categories only and cannot turn attributes into claims", async () => {
  const f = observationFixture();
  f.addSignal(f.group, "componentkey", "private_" + urn);
  f.addSignal(f.group, "data-private-secret", encodeURIComponent(foreign));
  f.addSignal(f.group, "id", "private-123456789");
  f.addSignal(f.element(f.group, '[role="comment"]'), "href", target);
  f.addSignal(f.element(f.group, ".update-components-mini-update-v2"), "href", target);
  f.addSignal(f.element(f.group, "aside"), "href", target);
  f.addSignal(f.element(f.group, '[role="menu"]'), "href", target).getAttributeNames = () => assert.fail("menu inspected");
  f.menu.click = () => assert.fail("menu opened");
  const result = await f.observe();
  assert.equal(result.reason, "missing");
  assert.equal(result.stable, true);
  assert.equal(result.signals.map(s => s.location).join(), "owned,owned,owned,comment,repost,unrelated");
  assert.equal(result.signals[0].shape, "embedded");
  assert.equal(result.signals[1].relation, "other");
  assert.equal(result.signals[2].relation, "number_only");
  assert.doesNotMatch(JSON.stringify(result), /secret|private|https|12345|98765|urn:li/i);
  assert.equal(f.adapter.resolvePostIdentity(f.item).status, "missing");
});

test("passive detail probe bounds results and detects stale evidence or changed owners", async () => {
  const f = observationFixture();
  for (let i = 0; i < 40; i++) f.addSignal(f.group, "componentkey", urn);
  const signal = f.addSignal(f.group, "data-id", urn);
  const pending = f.observe();
  signal.value = foreign;
  const result = await pending;
  assert.equal(result.stable, false);
  assert.equal(result.signals.length, 16);
  assert.equal(result.counts.target, 32);
  const next = f.observe();
  f.item.isConnected = false;
  assert.equal((await next).reason, "owner_changed");
});
