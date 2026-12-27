import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { CAPTURE_DECISION_SCRIPTS } from "../source-access-policy.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(projectRoot, "capture-primitives.js"), "utf8");

function primitives(messages) {
  const context = vm.createContext({ URL, setTimeout });
  context.globalThis = context;
  vm.runInContext(source, context, { filename: "capture-primitives.js" });
  if (messages) {
    context.chrome = { runtime: { sendMessage: async message => { messages.push(message); return { ok: true }; } } };
    for (const file of CAPTURE_DECISION_SCRIPTS) {
      vm.runInContext(fs.readFileSync(path.join(projectRoot, file), "utf8"), context);
    }
  }
  return context.AkuCapturePrimitives;
}

test("detail hydration resolves only the target tweet's own reply and rejects conflicting parents", () => {
  const api = primitives();
  const target = "2126070293995340203";
  const parent = "2125974501984985491";
  const tweet = (id, to) => ({ __typename: "Tweet", rest_id: id, reply_to_results: { rest_id: to } });
  const focal = result => ({ tweet_result_by_rest_id: { result } });
  const thread = result => ({ threaded_conversation_with_injections_v2: {
    instructions: [{ entries: [{ content: { content: { tweet_results: { result } } } }] }],
  } });
  const script = data => ({ textContent: '($R=>$R[48].next({kind:1,value:' + JSON.stringify(JSON.stringify({ data })) + '}))($R)' });
  const lookup = (...scripts) => api.xDetailReplyTarget({ scripts }, target);
  const brian = tweet(target, parent);
  assert.equal(lookup(script(focal(brian)), script(thread(brian))).parentId, parent);
  assert.equal(lookup(script(thread(brian))).parentId, parent);
  assert.equal(lookup(script(focal(brian)), script(thread(tweet(target, "123456")))).ambiguous, true);
  assert.equal(lookup(script(focal({ ...tweet(parent, "123456"), quoted_status_result: { result: brian } }))), null);
  assert.equal(lookup(script(focal(tweet(target, target))), script(thread(tweet(target, 123456)))), null);
  assert.equal(lookup({ ...script(focal(brian)), src: "external.js" }), null);
});

test("document-start capture retains a self-removed script only for its original detail ID", () => {
  const window = { addEventListener(_, finish) { this.finish = finish; } };
  window.top = window;
  const records = [];
  let disconnected = false;
  class MutationObserver {
    observe() {}
    takeRecords() { return records.splice(0); }
    disconnect() { disconnected = true; }
  }
  const context = vm.createContext({ window, document: { readyState: "loading" }, MutationObserver,
    location: new URL("https://x.com/owner/status/12345"), AkuCapturePrimitives: primitives() });
  vm.runInContext(fs.readFileSync(path.join(projectRoot, "x-detail-reply-document.js"), "utf8"), context);
  const data = { tweet_result_by_rest_id: { result: { __typename: "Tweet", rest_id: "12345", reply_to_results: { rest_id: "67890" } } } };
  const script = { nodeName: "SCRIPT", textContent: '($R=>$R[48].next({value:' +
    JSON.stringify(JSON.stringify({ data })) + '}))($R);document.currentScript.remove()' };
  records.push({ target: {}, addedNodes: [script] }, { target: {}, addedNodes: [] });
  window.finish();
  assert.equal(disconnected, true);
  assert.equal(context.AkuXDetailDocumentReply.lookup("12345").parentId, "67890");
  assert.equal(context.AkuXDetailDocumentReply.lookup("67890"), null);
});

test("source readiness preserves login blocking and availability precedence", () => {
  const api = primitives();
  assert.equal(api.sourceReadinessState({ loginRequired: true }), "login_required");
  assert.equal(api.sourceReadinessState({ loginRequired: true, visibleCandidateCount: 3, feedRootPresent: true }), "login_required");
  assert.equal(api.sourceReadinessState({ loginRequired: true, availability: { state: "source_unavailable" } }), "source_unavailable");
  assert.equal(api.sourceReadinessState({ loginRequired: false, visibleCandidateCount: 3 }), "feed_ready");
});

test("capture primitives are frozen and structured text keeps paragraphs and emoji alt text", () => {
  const api = primitives();
  const text = {
    nodeType: 1,
    tagName: "DIV",
    childNodes: [
      { nodeType: 1, tagName: "P", childNodes: [{ nodeType: 3, nodeValue: "First " }, { nodeType: 1, tagName: "IMG", getAttribute: () => "🌻" }] },
      { nodeType: 1, tagName: "P", childNodes: [{ nodeType: 3, nodeValue: "Second" }] },
    ],
  };

  assert.equal(Object.isFrozen(api), true);
  assert.equal(api.structuredText(text), "First 🌻\nSecond");
});

function challengeText(value) {
  return { nodeType: 3, nodeValue: value };
}

function challengeElement(tagName, attributes = {}, children = []) {
  return {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    childNodes: children,
    hidden: false,
    getAttribute(name) { return attributes[name] ?? null; },
    matches(selector) {
      if (selector === 'article[data-testid="tweet"]') {
        return tagName.toLowerCase() === "article" && attributes["data-testid"] === "tweet";
      }
      if (selector === '[data-testid="tweetText"]') return attributes["data-testid"] === "tweetText";
      if (selector === '[data-testid="quoteTweet"]') return attributes["data-testid"] === "quoteTweet";
      return false;
    },
  };
}

function challengeDocument(children = [], challengeSelectors = []) {
  return {
    body: challengeElement("body", {}, children),
    querySelector(selector) { return challengeSelectors.includes(selector) ? {} : null; },
  };
}

test("X access challenges recognize the exact Cloudflare and X human verification screens", () => {
  const detect = primitives().detectXAccessChallenge;
  const location = { hostname: "x.com" };
  const cloudflare = detect(challengeDocument([
    challengeElement("main", {}, [challengeText("Performing security verification. Verify you are human.")]),
  ]), location);
  assert.equal(cloudflare.code, "challenge_required");
  assert.equal(cloudflare.category, "cloudflare");
  assert.match(cloudflare.message, /source browser/);
  assert.doesNotMatch(cloudflare.message, /Performing security verification/);

  const xChallenge = detect(challengeDocument([
    challengeElement("main", {}, [challengeText("Let’s confirm you are a human. Open the X app on your phone to continue.")]),
  ]), location);
  assert.equal(xChallenge.code, "challenge_required");
  assert.equal(xChallenge.category, "x_human_verification");
  assert.match(xChallenge.message, /source browser/);
});

test("X access challenge detection ignores quoted posts, login screens, and other hosts", () => {
  const detect = primitives().detectXAccessChallenge;
  const postText = "Let’s confirm you are a human. Open the X app on your phone to continue.";
  const quotedPost = challengeElement("article", { "data-testid": "tweet" }, [
    challengeElement("div", { "data-testid": "quoteTweet" }, [challengeText(postText)]),
  ]);
  const loginPage = challengeDocument([
    challengeElement("main", {}, [challengeText("Sign in to X. Email or username. Password.")]),
  ]);
  assert.equal(detect(challengeDocument([quotedPost]), { hostname: "x.com" }), null);
  assert.equal(detect(loginPage, { hostname: "x.com" }), null);
  assert.equal(detect(challengeDocument([
    challengeElement("main", {}, [challengeText("Performing security verification. Verify you are human.")]),
  ]), { hostname: "example.com" }), null);
});

test("X Cloudflare challenge DOM marker is detected without reading its page text", () => {
  const challenge = primitives().detectXAccessChallenge(
    challengeDocument([], ["#challenge-running"]),
    { hostname: "x.com" },
  );
  assert.equal(challenge.code, "challenge_required");
  assert.equal(challenge.category, "cloudflare");
});

test("legacy X captcha and Arkose iframe markers remain access challenges", () => {
  const detect = primitives().detectXAccessChallenge;
  for (const selector of ['iframe[src*="captcha"]', 'iframe[src*="arkoselabs"]']) {
    const challenge = detect(challengeDocument([], [selector]), { hostname: "x.com" });
    assert.equal(challenge.code, "challenge_required", selector);
    assert.equal(challenge.category, "x_human_verification", selector);
  }
});

test("X canonical permalink validation requires the exact secure host and no explicit port", () => {
  const canonicalize = primitives().canonicalizeXPermalink;

  assert.equal(canonicalize("https://x.com/author/status/123/photo/1?ref=feed#detail"), "https://x.com/author/status/123");
  for (const value of [
    "http://x.com/author/status/123",
    "https://x.com:443/author/status/123",
    "https://user@x.com/author/status/123",
    "https://www.x.com/author/status/123",
    "https://x.com.evil.test/author/status/123",
    "https://x.com/home",
    "/author/status/123",
  ]) assert.equal(canonicalize(value), null, value);
});

test("expansion labels accept More, Show more, See more, Less, and leading ellipses", () => {
  const label = primitives().expansionLabel;

  for (const value of ["More", "Show more", "See more", "… More", "... See more"]) {
    assert.equal(label(value, "more"), true, value);
  }
  for (const value of ["Less", "Show less", "See less", "… Less"]) {
    assert.equal(label(value, "less"), true, value);
  }
  assert.equal(label("More replies", "more"), false);
});

test("expandContent ignores quote controls, follows replaced content roots, and restore uses the latest Less control", async () => {
  const api = primitives();
  const quoteRoot = { contains: (element) => element?.insideQuote === true };
  let route = "https://x.com/author/status/1";
  let root = { nodeType: 1, tagName: "DIV", childNodes: [], innerText: "Short" };
  const quoteButton = { innerText: "Show more", insideQuote: true, click() { throw new Error("quote clicked"); } };
  const firstMore = { innerText: "… See more", click() {
    root = { nodeType: 1, tagName: "DIV", childNodes: [], innerText: "Short full text 🌱" };
    activeButton = { innerText: "Less", click() {
      root = { nodeType: "replacement", innerText: "Short" };
      activeButton = { innerText: "Show more", click() {} };
    } };
  } };
  let activeButton = firstMore;
  const container = {
    querySelectorAll(selector) {
      return selector === ".root" ? [root] : selector === ".button" ? [quoteButton, activeButton] : [];
    },
  };
  const adapter = {
    contentRootSelector: ".root",
    findQuotedRoot: () => quoteRoot,
    contentExpansion: { buttonSelector: ".button", restorable: true, attempts: 2, intervalMs: 0 },
  };
  const clicks = [];
  const expansion = await api.expandContent({
    container,
    adapter,
    onControlClick: action => clicks.push(action),
    readText: (node) => api.structuredText(node),
    route: () => route,
    wait: async () => {},
  });

  assert.equal(expansion.state, "expanded");
  assert.equal(expansion.expanded, true);
  assert.equal(expansion.before, "Short");
  assert.equal(expansion.contentRoot, root);
  assert.equal(expansion.button, activeButton);
  assert.equal(await api.restoreContent(expansion, { route: () => route, wait: async () => {} }), "expanded_restored");
  assert.equal(expansion.state, "expanded_restored");
  assert.deepEqual(clicks, ["expand", "collapse"]);
});

// The foreground traces showed that the body already exists before More
// appears. Only its CSS clipping and the trailing control change on click.
function clippedFixture({ height = 40, full = 400, size = 1032, pending = false, clock = Date } = {}) {
  const context = vm.createContext({ URL, setTimeout, Date: clock });
  for (const file of ["capture-primitives.js", "source-adapter-runtime.js", "adapters/linkedin-adapter.js"]) {
    vm.runInContext(fs.readFileSync(path.join(projectRoot, file), "utf8"), context, { filename: file });
  }
  const api = context.AkuCapturePrimitives;
  const adapter = context.AkuSourceAdapters.get("linkedin");
  const body = { nodeType: 3, nodeValue: "x".repeat(size) };
  const box = { nodeType: 1, tagName: "DIV", childNodes: [body], isConnected: true,
    clientWidth: 500, clientHeight: height, scrollHeight: full,
    contains(node) { return this.childNodes.includes(node); } };
  const model = { box, body, current: box, clicks: 0, waits: 0, route: "feed" };
  const control = { nodeType: 1, tagName: "BUTTON", innerText: "More",
    childNodes: [{ nodeType: 3, nodeValue: " More" }],
    click() {
      model.clicks++;
      box.childNodes = [body];
      box.clientHeight = full;
      model.onClick?.();
    } };
  model.show = () => { box.childNodes = [body, { nodeType: 3, nodeValue: "…" }, control]; };
  if (!pending) model.show();
  const container = {
    contains: node => node === model.current,
    querySelectorAll(selector) {
      if (selector === adapter.contentRootSelector) return [model.current];
      return selector === adapter.contentExpansion.buttonSelector && box.contains(control) ? [control] : [];
    },
  };
  const run = (options = {}) => api.expandContent({ container, adapter, route: () => model.route,
    readText: root => api.structuredText(root).replace(/ More$/, ""),
    wait: async () => { model.waits++; model.onWait?.(); }, ...options });
  return { model, api, adapter, run, container };
}

test("LinkedIn foreground samples expand even when the control disappears and text shortens", async () => {
  for (const sample of [{ full: 400, size: 1032 }, { full: 220, size: 410 }]) {
    const { model, api, run } = clippedFixture(sample);
    const result = await run();
    assert.equal(result.before.length, sample.size + 1);
    assert.equal(result.expanded, true);
    assert.equal(result.state, "expanded_no_restore_control");
    assert.equal(result.button, null);
    assert.equal(api.textCompleteness({ expansionState: result.state }), "expanded");
    assert.equal(await api.restoreContent(result, { route: () => model.route }), "expanded_no_restore_control");
    assert.equal(model.clicks, 1);
  }
});

test("layout evidence is opt-in, bounded to the original body and independent of the source name", async () => {
  for (const enabled of [true, false]) {
    const { run, adapter } = clippedFixture();
    const result = await run({ adapter: { ...adapter, source: "fixture",
      contentExpansion: { ...adapter.contentExpansion, verifyTextOverflow: enabled } } });
    assert.equal(result.expanded, enabled);
  }
});

test("height changes alone cannot prove expansion", async t => {
  for (const [name, change] of Object.entries({
    "still clipped": m => { m.box.clientHeight = 150; },
    "still has More": m => m.show(),
    "different width": m => { m.box.clientWidth = 300; },
    "replaced root": m => { m.current = { ...m.box }; },
    "detached root": m => { m.box.isConnected = false; },
    "recycled body": m => { m.body.nodeValue = "unrelated"; },
    "collapsed without growth": m => { m.box.clientHeight = m.box.scrollHeight = 40; },
  })) await t.test(name, async () => {
    const { run, model } = clippedFixture();
    model.onClick = () => change(model);
    const result = await run();
    assert.equal(result.state, "expand_failed");
    assert.equal(model.clicks, 1);
  });
});

test("delayed layout and delayed More controls use the polling budget without repeating clicks", async () => {
  const { run, model } = clippedFixture({ pending: true });
  model.onWait = () => {
    if (model.waits === 2) model.show();
    if (model.waits === 3) model.box.clientHeight = 400;
  };
  model.onClick = () => { model.box.clientHeight = 40; };
  assert.equal((await run()).state, "expanded_no_restore_control");
  assert.equal(model.clicks, 1);
  assert.equal(model.waits, 3);
});

test("clipped text without a control stays partial, while fitting text has no wait", async () => {
  const { run, model, api, adapter } = clippedFixture({ pending: true });
  const result = await run();
  assert.equal(result.state, "not_allowed");
  assert.equal(api.textCompleteness({ expansionState: result.state }), "partial");
  assert.equal(model.waits, adapter.contentExpansion.attempts);
  assert.equal(model.clicks, 0);
  const fitting = clippedFixture({ pending: true, full: 40 });
  assert.equal((await fitting.run()).state, "no_collapse_observed");
  assert.equal(fitting.model.waits, 0);
});

test("a late More respects the remaining deadline and never clicks at expiry", async () => {
  let ms = 100;
  const { run, model } = clippedFixture({ pending: true, clock: { now: () => ms } });
  const result = await run({ deadlineAt: 115, wait: async duration => {
    assert.equal(duration, 15);
    ms += duration;
    model.show();
  } });
  assert.equal(result.state, "deadline_expired");
  assert.equal(model.clicks, 0);
});

test("a delayed control cannot bypass route, root, owner or action guards", async () => {
  for (const reason of ["route", "root", "owner", "denied", "recycled"]) {
    const { run, model, adapter } = clippedFixture({ pending: true });
    let owner = "original";
    model.onWait = () => {
      model.show();
      if (reason === "route") model.route = "other";
      if (reason === "owner") owner = "changed";
      if (reason === "root") model.current = { ...model.box };
      if (reason === "recycled") model.body.nodeValue = "replacement";
    };
    const result = await run({ adapter: { ...adapter, contentExpansion: {
      ...adapter.contentExpansion, ownerIdentity: () => owner } }, canExpand: () => reason !== "denied" });
    assert.equal(result.state, reason === "route" ? "route_changed" : "not_allowed");
    assert.equal(model.clicks, 0);
  }
});

test("expandContent aborts safely when the page route changes after clicking", async () => {
  const api = primitives();
  let route = "https://x.com/author/status/1";
  const root = { nodeType: 1, tagName: "DIV", childNodes: [], innerText: "Short" };
  const button = { innerText: "More", click() { route = "https://x.com/author/status/2"; } };
  const container = {
    querySelectorAll(selector) { return selector === ".root" ? [root] : selector === ".button" ? [button] : []; },
  };
  const expansion = await api.expandContent({
    container,
    adapter: { contentRootSelector: ".root", contentExpansion: { buttonSelector: ".button", restorable: false } },
    route: () => route,
    wait: async () => {},
  });

  assert.equal(expansion.state, "route_changed");
  assert.equal(expansion.expanded, false);
});

test("expandContent reports absence of a collapse control without claiming complete text", async () => {
  const api = primitives();
  const root = { nodeType: 1, tagName: "DIV", childNodes: [], innerText: "Visible paragraph" };
  const container = {
    querySelectorAll(selector) { return selector === ".root" ? [root] : []; },
  };
  const expansion = await api.expandContent({
    container,
    adapter: { contentRootSelector: ".root", contentExpansion: { buttonSelector: ".button" } },
    wait: async () => {},
  });

  assert.equal(expansion.state, "no_collapse_observed");
  assert.equal(api.textCompleteness({ expansionState: expansion.state }), "no_collapse_observed");
});

test("X expansion pins its owner across feed/detail routes and DOM replacement", async (t) => {
  const owner = "https://x.com/owner/status/123";
  const other = "https://x.com/other/status/456";
  for (const scenario of [
    { name: "Windowed feed", route: "https://x.com/home", expected: "expanded_no_restore_control", clicks: 1 },
    { name: "exact detail", route: owner, exact: true, expected: "expanded_no_restore_control", clicks: 1 },
    { name: "Headless feed", route: "https://x.com/home", exact: true, expected: "not_allowed", clicks: 0 },
    { name: "different detail", route: other, expected: "not_allowed", clicks: 0 },
    { name: "missing identity", route: owner, identity: "missing", expected: "not_allowed", clicks: 0 },
    { name: "conflicting identity", route: owner, identity: "conflicting", expected: "not_allowed", clicks: 0 },
    { name: "owner replaced on click", route: owner, replaceOwner: true, expected: "not_allowed", clicks: 1 },
  ]) await t.test(scenario.name, async () => {
    const api = primitives();
    let identity = { status: scenario.identity ?? "identified", permalink: owner };
    let text = "Excerpt", clicks = 0;
    const root = {};
    const button = { innerText: "Show more", click() {
      clicks++; text = "Excerpt with all remaining authored content";
      if (scenario.replaceOwner) identity = { status: "identified", permalink: other };
    } };
    const container = { querySelectorAll: selector => selector === ".root" ? [root] : [button] };
    const expansion = await api.expandContent({ container,
      adapter: { source: "x", resolveIdentity: () => identity, contentRootSelector: ".root",
        contentExpansion: { buttonSelector: ".button", restorable: false } },
      route: () => scenario.route, requireExactXPermalink: scenario.exact === true,
      readText: () => text, wait: async () => {},
    });
    assert.equal(expansion.state, scenario.expected);
    assert.equal(clicks, scenario.clicks);
    if (scenario.expected === "not_allowed") assert.equal(api.textCompleteness({ expansionState: expansion.state }), "partial");
  });
});

test("X owner pinning leaves other adapters' expansion contracts unchanged", async () => {
  const api = primitives();
  let text = "Excerpt";
  const root = {};
  const button = { innerText: "Show more", click() { text = "Longer complete caption"; } };
  const expansion = await api.expandContent({
    container: { querySelectorAll: selector => selector === ".root" ? [root] : [button] },
    adapter: { source: "instagram", resolveIdentity: () => { throw Error("unrelated identity must not be called"); },
      contentRootSelector: ".root", contentExpansion: { buttonSelector: ".button", restorable: false } },
    readText: () => text, route: () => "https://www.instagram.com/", wait: async () => {},
  });
  assert.equal(expansion.state, "expanded_no_restore_control");
});

test("text completeness stays additive and text replacement requires exact identity and longer Unicode text", () => {
  const api = primitives();

  assert.equal(api.textCompleteness({ expansionState: "no_collapse_observed" }), "no_collapse_observed");
  assert.equal(api.textCompleteness({ textStatus: "visible_text_no_collapse_control" }), "no_collapse_observed");
  assert.equal(api.textCompleteness({ textStatus: "expanded" }), "expanded");
  assert.equal(api.textCompleteness({ textStatus: "permalink_text_verified" }), "recovery_verified");
  assert.equal(api.textCompleteness({ textStatus: "visible_text_may_be_collapsed" }), "partial");
  assert.equal(api.textCompleteness({ textStatus: "permalink_text_verified", truncated: true }), "truncated");
  assert.equal(api.textCompleteness({}), "unknown");
  assert.equal(api.evaluateTextReplacement({ originalText: "🌱", recoveredText: "🌱🌼", identityMatches: true, resolved: true }), true);
  assert.equal(api.evaluateTextReplacement({ originalText: "🌱", recoveredText: "🌱🌼", identityMatches: false, resolved: true }), false);
  assert.equal(api.evaluateTextReplacement({ originalText: "🌱🌼", recoveredText: "🌱", identityMatches: true, resolved: true }), false);
  assert.equal(api.evaluateTextReplacement({ originalText: "a", recoveredText: "a longer", identityMatches: true, resolved: false }), false);
});

test("primary and quote identity helpers report ambiguity and conflicts without choosing an identity", () => {
  const api = primitives();

  assert.deepEqual(JSON.parse(JSON.stringify(api.resolvePrimaryIdentity({ permalinks: [] }))), {
    status: "missing", permalink: null, candidates: [], expectedPermalink: null,
  });
  assert.equal(api.resolvePrimaryIdentity({
    permalinks: ["https://x.com/a/status/1", "https://x.com/b/status/2"],
  }).status, "ambiguous");
  assert.equal(api.resolvePrimaryIdentity({
    permalinks: ["https://x.com/a/status/1"], expectedPermalink: "https://x.com/b/status/2",
  }).status, "conflicting");
  assert.equal(api.resolvePrimaryIdentity({ permalinks: ["https://x.com/a/status/1"] }).permalink, "https://x.com/a/status/1");

  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", explicitQuoteIds: ["1"] }).status, "conflicting_identity");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", domPermalink: "https://x.com/q/status/2", explicitQuoteIds: ["3"] }).status, "conflicting_identity");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", explicitQuoteIds: ["2", "3"] }).status, "conflicting_identity");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", domPermalink: "https://x.com/q/status/2" }).permalink, "https://x.com/q/status/2");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", explicitQuoteIds: ["2"], bounded: true }).status, "bounded_unresolved");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", explicitQuoteIds: ["2"] }).source, "main_structured_quote_relation");
  assert.equal(api.resolveQuoteIdentity({ primaryId: Number.MAX_SAFE_INTEGER + 1, explicitQuoteIds: ["2"] }).status, "identified");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", explicitQuoteIds: ["2", "3"] }).conflictReason, "multiple_explicit_ids");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", explicitQuoteIds: ["1"] }).conflictReason, "primary_self_reference");
  assert.equal(api.resolveQuoteIdentity({ primaryId: "1", explicitQuoteIds: [{ toString: () => "2" }] }).status, "unknown");
});

test("X Home root selection requires one corroborated article and excludes quoted elements", async () => {
  const messages = [];
  const api = primitives(messages);
  const url = "https://x.com/author/status/123";
  const quote = { contains: node => node === quotedText };
  const quotedText = {}, ownText = {};
  const article = {
    tagName: "ARTICLE",
    parentElement: { matches: () => true, getAttribute: () => url },
    querySelector: selector => selector === '[data-testid="quoteTweet"]' ? quote : null,
    querySelectorAll: () => [quotedText, ownText],
  };
  const row = { querySelectorAll: () => [article] };
  assert.equal(api.xHomeListPostRoot(row, [url]), article);
  assert.equal(api.xHomeListPostRoot(row, []), row);
  assert.equal(api.xHomeListPostRoot(row, [url, url]), row);
  assert.equal(api.xHomeListPostRoot(row, ["https://x.com/other/status/456"]), row);
  assert.equal(api.xQuotedPostRoot(article), quote);
  assert.equal(api.xFirstOwnElement(article, '[data-testid="tweetText"]'), ownText);
  await new Promise(setImmediate);
  assert.deepEqual(messages.map(({ type, event }) => [type, event.operation, event.outcome, event.sequence]),
    ["matched_article", "row_link_count", "row_identity_mismatch", "explicit_quote"].map((outcome, i) =>
      ["AKU_BRIDGE_CAPTURE_DECISION", "x_post_roots", outcome, i + 1]));
  assert.doesNotMatch(JSON.stringify(messages), /x\.com|author|123|456/);
});
