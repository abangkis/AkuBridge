import { resolveLinkedInStructuredMediaInMainWorld } from "../linkedin-main-world-media-resolver.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const fixture = JSON.parse(fs.readFileSync(new URL("fixtures/linkedin-joel-hussein-recovery-binding.json", import.meta.url)));
const [joel, mixed, laterJoel] = fixture.cases.map(value => value.block);
const husseinURL = "https://www.linkedin.com/feed/update/urn:li:share:7526896755959910400/";

// Persisted fields are real; DOM nodes and transitions are reconstructed.
function scenario({ block = joel, url = block.permalink, embed = false, onOpen, onEmbed } = {}) {
  const state = { author: block.author, text: block.text, menuClicks: 0, embedClicks: 0, closeClicks: 0 };
  const location = { href: "https://www.linkedin.com/feed/", hostname: "www.linkedin.com", pathname: "/feed/" };
  const body = {
    get innerText() { return state.text; },
    querySelector: selector => state.more && selector.includes('expandable-text-button') ? state.more : null,
    cloneNode() {
      const copy = { innerText: state.text };
      copy.querySelectorAll = () => [{ remove() { copy.innerText = state.text.slice(0, -state.more.length); } }];
      return copy;
    },
    querySelectorAll: () => [],
  };
  const button = { id: "post-control", isConnected: true,
    getAttribute: name => name === "aria-label" ? `Open control menu for post by ${state.author}` : null,
    click() { state.menuClicks++; menu.visible = !menu.visible; if (menu.visible) onOpen?.(api); },
  };
  const container = { isConnected: true, contains: node => node === container,
    querySelectorAll: () => [], getAttribute: () => null, closest: () => null, matches: () => false,
    querySelector(selector) {
      if (selector === 'button[aria-label^="Open control menu for post by"]') return button;
      if (selector === '[data-testid="expandable-text-box"]') return body;
      return null;
    },
  };
  const link = value => Object.assign(new URL(value), { visible: true });
  const close = { getAttribute: name => name === "aria-label" ? "Close" : null,
    click() { state.closeClicks++; dialog.visible = false; } };
  const action = { id: "embed-control", innerText: "Embed this post", visible: true, getAttribute: () => null,
    click() { state.embedClicks++; menu.visible = false; dialog.visible = true; onEmbed?.(api); } };
  const menu = { id: "post-menu", visible: false, links: embed ? [] : [link(url)], actions: [action],
    getAttribute: name => name === "aria-labelledby" ? button.id : null,
    querySelectorAll(selector) { return selector === 'a[href], [role="menuitem"][href]' ? this.links : this.actions; },
  };
  const code = value => ({ value: `<iframe src="${value.replace('/feed/update/', '/embed/feed/update/')}"></iframe>`, getAttribute: () => null });
  const dialog = { visible: false, nodes: [code(url)], getAttribute: () => null,
    querySelectorAll(selector) { return selector === 'button, [role="button"]' ? [close] : this.nodes; } };
  const menus = [], dialogs = [];
  const document = { readyState: "complete", querySelector: () => null, querySelectorAll(selector) {
    if (selector === '[role="menu"]') return [...menus, ...(state.menuClicks ? [menu] : [])];
    if (selector === '[role="dialog"], [data-test-modal], .artdeco-modal') return [...dialogs, ...(state.embedClicks ? [dialog] : [])];
    return [];
  } };
  const context = vm.createContext({ document, performance, setTimeout, clearTimeout, window: { document, location, innerWidth: 1200, innerHeight: 1000 },
    getComputedStyle: node => node.style ?? ({display:'block',visibility:'visible',opacity:'1'}), location, URL, decodeURIComponent, Date });
  for (const file of ["source-adapter-runtime.js", "linkedin-promotion-policy.js", "linkedin-permalink-policy.js", "diagnostics/linkedin-recovery.js", "anchor-geometry.js", "bounded-capture-policy.js", "capture-quality-policy.js", "capture-primitives.js", "media-post-processor.js", "adapters/linkedin-adapter.js", "media-acquisition-engine.js"]) {
    vm.runInContext(fs.readFileSync(new URL(file, root), "utf8"), context);
  }
  const adapter = context.AkuSourceAdapters.get("linkedin");
  const helpers = { findPermalinkDetails: () => null, isVisibleInViewport: node => node.visible !== false,
    diagnosticSnapshotIndex: 0,
    async waitForValue(read, attempts) { for (let n = 0; n < attempts; n++) { const value = read(); if (value) return value; } return null; },
  };
  const api = { context, state, menu, dialog, menus, dialogs, button, body, container, adapter, helpers, location, link, code, action,
    async recover() { return (await adapter.recoverPermalinks([container], Date.now() + 5000, helpers)).get(container); } };
  return api;
}

test("LinkedIn never expands or restores text by following a link", () => {
  const { context, container, adapter, body } = scenario();
  for (const direction of ["more", "less"]) {
    let link = true;
    const control = { innerText: "See " + direction, closest: selector =>
      link && selector.includes("a[href]") ? {} : null };
    container.contains = node => node === control || node === body;
    body.contains = node => node === control;
    container.querySelectorAll = selector => selector.includes("expandable-text-button") ? [control] : [];
    const find = () => context.AkuCapturePrimitives.findExpansionButton(container, adapter, direction);
    assert.equal(find(), null);
    link = false;
    assert.equal(find(), control);
  }
});

test("Embed inside a navigation link is skipped and only its own menu is closed", async () => {
  const s = scenario({ embed: true, onEmbed: () => assert.fail("unexpected navigation") });
  s.action.closest = selector => selector.includes("a[href]") ? { href: "#away" } : null;
  s.helpers.actions = { lastAction: "none", embedAttempted: false };
  const result = await s.recover();
  assert.equal(result.url, null);
  assert.equal(s.state.embedClicks, 0);
  assert.equal(s.menu.visible, false);
  assert.deepEqual(s.helpers.actions, { lastAction: "menu_close", embedAttempted: false, embedLinkSkipped: true });
});

test('persisted Joel captures match while intermediate Hussein evidence carries Joel identity', () => {
  assert.equal(joel.text, laterJoel.text);
  assert.notEqual(mixed.author, joel.author); assert.notEqual(mixed.text, joel.text);
  assert.equal(mixed.permalink, joel.permalink); assert.equal(mixed.evidenceKey, joel.evidenceKey);
});

for (const embed of [false, true]) {
  test(`fresh owned ${embed ? 'dialog' : 'menu'} recovery produces a nontransferable binding`, async () => {
    const s = scenario({ embed }); const result = await s.recover();
    assert.equal(result.url, joel.permalink);
    assert.equal(s.adapter.validateRecoveredPermalink(s.container, result), true);
    assert.equal(s.adapter.validateRecoveredPermalink({}, result), false);
    assert.equal(s.adapter.validateRecoveredPermalink(s.container, { ...result }), false);
    assert.equal(s.menu.visible, false); assert.equal(s.dialog.visible, false);
    assert.equal(s.state.closeClicks, embed ? 1 : 0);
  });
}

test('Hussein never consumes or closes a stale visible Joel menu', async () => {
  const s = scenario({ block: mixed }); s.menus.push({ ...s.menu, visible: true });
  assert.equal((await s.recover()).url, null); assert.equal(s.state.menuClicks, 0); assert.equal(s.state.closeClicks, 0);
});

function blocker(kind, { ancestorARIAHidden = false, throws = false } = {}) {
  const ancestor = ancestorARIAHidden ? { parentElement: null, hasAttribute: () => false,
    getAttribute: name => name === 'aria-hidden' ? 'true' : null } : null;
  return { visible: true, id: 'Private-dom-id',
    matches(selector) { if (throws) throw Error('Private DOM error'); return selector === `[role="${kind}"]`; },
    getAttribute: () => null, hasAttribute: () => false, parentElement: ancestor,
    getBoundingClientRect: () => ({ width: 200, height: 100, top: 10, bottom: 110, left: 10, right: 210 }),
  };
}

test('blocker diagnostics preserve menu short-circuit, unknown dialogs and zero interactions', async () => {
  const s = scenario(); s.menus.push(blocker('menu'));
  const calls = []; const query = s.helpers.isVisibleInViewport;
  s.helpers.isVisibleInViewport = node => { calls.push(node); return query(node); };
  const result = await s.recover();
  assert.equal(result.url, null); assert.equal(result.blockerDiagnostic.menuCount, 1);
  assert.equal(result.blockerDiagnostic.dialogCount, null);
  assert.equal(result.blockerDiagnostic.complete, false);
  assert.equal(result.blockerDiagnostic.samples[0].guardVisible, true);
  assert.equal(result.blockerDiagnostic.samples[0].selector, 'role_menu');
  assert.equal(calls.length, 1); assert.equal(s.state.menuClicks + s.state.embedClicks + s.state.closeClicks, 0);
  assert.doesNotMatch(JSON.stringify(result.blockerDiagnostic), /Private|https:|urn:|Joel|Hussein/);
});

test('blocker diagnostics retain ancestor ARIA evidence separately without relaxing the visible-dialog guard', async () => {
  const s = scenario(); s.dialogs.push(blocker('dialog', { ancestorARIAHidden: true }));
  const result = await s.recover();
  assert.equal(result.url, null); assert.equal(result.blockerDiagnostic.menuCount, 0);
  assert.equal(result.blockerDiagnostic.dialogCount, 1);
  const sample = result.blockerDiagnostic.samples[0];
  assert.equal(sample.ancestors.ariaHidden, true);
  assert.equal(sample.ancestors.hiddenAttribute, false); assert.equal(sample.ancestors.inert, false);
  assert.equal(sample.ariaHidden, false);
  assert.equal(result.blockerDiagnostic.phase, 'pre_recovery_guard');
  assert.equal(result.blockerDiagnostic.snapshotIndex, 0); assert.equal(result.blockerDiagnostic.candidateIndex, 0);
  assert.equal(result.blockerDiagnostic.samples[0].guardVisible, true);
  assert.equal(result.blockerDiagnostic.complete, true);
  assert.equal(s.state.menuClicks + s.state.closeClicks, 0);
});

test('throwing diagnostic reads preserve blocked recovery and mark the observation incomplete', async () => {
  const s = scenario(); s.dialogs.push(blocker('dialog', { throws: true }));
  const result = await s.recover();
  assert.equal(result.url, null); assert.equal(result.blockerDiagnostic.complete, false);
  assert.equal(result.blockerDiagnostic.samples[0].selector, 'unknown');
  assert.equal(s.state.menuClicks + s.state.closeClicks, 0);
});

test('blocker diagnostics cap counts and samples without changing the blocking decision', async () => {
  const s = scenario(); s.menus.push(...Array.from({ length: 40 }, () => blocker('menu')));
  const result = await s.recover();
  assert.equal(result.url, null); assert.equal(result.blockerDiagnostic.menuCount, 32);
  assert.equal(result.blockerDiagnostic.samples.length, 4); assert.equal(result.blockerDiagnostic.complete, false);
  assert.equal(s.state.menuClicks + s.state.closeClicks, 0);
});

for (const relation of ['matches', 'different', 'absent']) {
  test(`ARIA relation ${relation} is diagnostic only and never dismisses an existing dialog`, async () => {
    const s = scenario(), node = blocker('dialog');
    node.getAttribute = name => name === 'aria-labelledby' && relation !== 'absent'
      ? relation === 'matches' ? s.button.id : 'Private-other-control' : null;
    s.dialogs.push(node);
    const result = await s.recover();
    assert.deepEqual(JSON.parse(JSON.stringify(result.blockerDiagnostic.samples[0].aria)), {labelledBy:relation,controls:'absent',owns:'absent'});
    assert.equal(result.url, null); assert.equal(s.state.menuClicks + s.state.closeClicks, 0);
    assert.doesNotMatch(JSON.stringify(result.blockerDiagnostic), /Private|post-control/);
  });
}

test('conflicting ARIA references remain independent evidence and never confer ownership', async () => {
  const s = scenario(), node = blocker('dialog'), attributes = s.button.getAttribute;
  node.getAttribute = name => name === 'aria-labelledby' ? s.button.id : null;
  s.button.getAttribute = name => name === 'aria-controls' ? 'Private-other-surface'
    : name === 'aria-owns' ? node.id : attributes(name);
  s.dialogs.push(node);
  const result = await s.recover();
  assert.deepEqual(JSON.parse(JSON.stringify(result.blockerDiagnostic.samples[0].aria)), {labelledBy:'matches',controls:'different',owns:'matches'});
  assert.equal(result.url, null); assert.equal(s.state.menuClicks + s.state.closeClicks, 0);
  assert.doesNotMatch(JSON.stringify(result.blockerDiagnostic), /Private|post-control/);
});

test('ancestor opacity and semantic attributes are observed independently with a bounded traversal', async () => {
  const s = scenario(), node = blocker('dialog');
  node.hasAttribute = name => name === 'hidden';
  node.parentElement = {parentElement:null,style:{display:'block',visibility:'visible',opacity:'0'},
    hasAttribute:name=>name==='inert',getAttribute:name=>name==='aria-hidden'?'true':null};
  s.dialogs.push(node);
  const result = await s.recover(), sample = result.blockerDiagnostic.samples[0];
  assert.equal(sample.opacityPositive,true); assert.equal(sample.hiddenAttribute,true);
  assert.equal(sample.ancestors.opacityZero,true); assert.equal(sample.ancestors.ariaHidden,true);
  assert.equal(sample.ancestors.inert,true); assert.equal(sample.ancestors.hiddenAttribute,false);
  assert.equal(sample.ancestors.inspected,1); assert.equal(sample.ancestors.complete,true);
  assert.equal(result.url,null); assert.equal(s.state.menuClicks + s.state.closeClicks,0);
});

test('ancestor depth limit and throwing reads preserve unknown values and blocked capture', async () => {
  const s=scenario(),node=blocker('dialog');let current=null;
  for(let n=0;n<20;n++)current={parentElement:current,hasAttribute:()=>false,getAttribute:()=>null};
  node.parentElement=current;s.dialogs.push(node);
  let result=await s.recover(), ancestors=result.blockerDiagnostic.samples[0].ancestors;
  assert.equal(ancestors.inspected,16);assert.equal(ancestors.complete,false);
  assert.equal(ancestors.opacityZero,null);assert.equal(result.blockerDiagnostic.complete,false);
  Object.defineProperty(node,'parentElement',{get(){throw Error('Private ancestor');}});
  result=await s.recover();ancestors=result.blockerDiagnostic.samples[0].ancestors;
  assert.equal(ancestors.complete,false);assert.equal(ancestors.hiddenAttribute,null);
  assert.equal(result.url,null);assert.equal(s.state.menuClicks+s.state.closeClicks,0);
});

test('a hidden stale Joel URN cannot become Hussein identity', async () => {
  const s = scenario({ block: mixed }); s.menus.push({ ...s.menu, visible: false });
  assert.equal((await s.recover()).url, null);
});

test('fresh Hussein URL is recovered despite unrelated hidden Joel content', async () => {
  const s = scenario({ block: mixed, url: husseinURL });
  s.menus.push({ ...s.menu, visible: false, links: [s.link(joel.permalink)] });
  assert.equal((await s.recover()).url, husseinURL);
});

for (const surface of ['menu', 'dialog']) {
  test(`conflicting native URNs in the opened ${surface} stay unavailable`, async () => {
    const s = scenario({ embed: surface === 'dialog' });
    if (surface === 'menu') s.menu.links.push(s.link(husseinURL)); else s.dialog.nodes.push(s.code(husseinURL));
    assert.equal((await s.recover()).url, null);
  });
}

test('a hidden stale embed dialog cannot supply Joel URL to Hussein', async () => {
  const s = scenario({ block: mixed, embed: true }); s.dialogs.push({ ...s.dialog, visible: false });
  assert.equal((await s.recover()).url, null);
});

test('a menu labelled for another post is neither accepted nor closed', async () => {
  const s = scenario(); s.menu.getAttribute = name => name === 'aria-labelledby' ? 'another-control' : null;
  assert.equal((await s.recover()).url, null); assert.equal(s.state.menuClicks, 1);
});

test('a matching menu reference cannot override a conflicting ownership reference', async () => {
  const s = scenario();
  const getAttribute = s.button.getAttribute;
  s.button.getAttribute = name => {
    if (name === 'aria-controls') return s.menu.id;
    if (name === 'aria-owns') return 'foreign-menu';
    return getAttribute(name);
  };
  assert.equal((await s.recover()).url, null);
  assert.equal(s.state.menuClicks, 1);
});

test('an explicitly foreign dialog is neither accepted nor closed', async () => {
  const s = scenario({ embed: true }); s.dialog.getAttribute = name => name === 'aria-labelledby' ? 'foreign-action' : null;
  assert.equal((await s.recover()).url, null); assert.equal(s.state.closeClicks, 0);
});

test('multiple newly visible menus provide no unique interaction owner', async () => {
  const s = scenario({ onOpen(s) { s.menus.push({ ...s.menu, visible: true }); } });
  assert.equal((await s.recover()).url, null);
});

for (const mutation of ['author', 'text', 'route', 'disconnected', 'button']) {
  test(`binding rejects a recycled container after ${mutation} changes`, async () => {
    const s = scenario(); const result = await s.recover(); assert.equal(result.url, joel.permalink);
    if (mutation === 'author') s.state.author = mixed.author;
    if (mutation === 'text') s.state.text = mixed.text;
    if (mutation === 'route') s.location.href += '?changed';
    if (mutation === 'disconnected') s.container.isConnected = false;
    if (mutation === 'button') s.button.isConnected = false;
    assert.equal(s.adapter.validateRecoveredPermalink(s.container, result), false);
  });
}

test('owned expansion can extend the original text without invalidating recovery', async () => {
  const s = scenario(); s.state.more = 'See more'; s.state.text = joel.text.slice(0, 240) + '… See more';
  const result = await s.recover(); assert.equal(result.url, joel.permalink); s.state.text = joel.text;
  s.state.more = null;
  assert.equal(s.adapter.validateRecoveredPermalink(s.container, result), true);
});

test('owner replacement while awaiting embed never produces a bound URL', async () => {
  const s = scenario({ embed: true, onEmbed(s) { s.state.author = mixed.author; s.state.text = mixed.text; } });
  assert.equal((await s.recover()).url, null); assert.equal(s.state.closeClicks, 0);
});

test('a mutated URL or newly conflicting native ID invalidates a recovered record', async () => {
  const s = scenario(); const result = await s.recover();
  result.url = husseinURL;
  assert.equal(s.adapter.validateRecoveredPermalink(s.container, result), false);
  result.url = joel.permalink;
  s.container.getAttribute = name => name === 'data-urn' ? 'urn:li:share:7526896755959910400' : null;
  assert.equal(s.adapter.validateRecoveredPermalink(s.container, result), false);
});

test('direct native evidence and an expired budget cause no recovery interaction', async () => {
  const s = scenario(); s.helpers.findPermalinkDetails = () => ({ url: joel.permalink });
  assert.equal(await s.recover(), undefined); assert.equal(s.state.menuClicks, 0); s.helpers.findPermalinkDetails = () => null;
  const result = await s.adapter.recoverPermalinks([s.container], Date.now() - 1, s.helpers);
  assert.equal(result.get(s.container).url, null); assert.equal(s.state.menuClicks, 0);
});

test('Windowed production extraction rejects stale recovery before binding text to its URL', async () => {
  const s = scenario(); const recovered = await s.recover();
  const adapter = { ...s.adapter, extractText: () => s.state.text, extractSemantics: () => ({}),
    extractPresentation: () => ({}), extractAttachments: () => [], extractDirectContext: () => [],
    findAuthor: () => s.state.author };
  const context = vm.createContext({
    sourceAdapters: { get: () => adapter },
    structuredText: value => typeof value === 'string' ? value : value?.innerText ?? '',
    compactText: value => String(value ?? '').trim(),
    normalizeHttpUrl: value => value || null, normalizeHttpsUrl: value => value || null,
    findPermalinkDetails: () => null, normalizeDate: () => null, normalizeQuotedPost: () => null,
    legacyExpansionState: () => 'unknown', capturePrimitives: { textCompleteness: () => 'unknown' },
    capturePolicy: { platformIdFromCandidates: (_source, values) => adapter.platformIdFromCandidates(values) },
    findContentRoot: () => s.body, findMedia: () => [], findAvatar: () => null,
  });
  const source = fs.readFileSync(new URL('content-script.js', root), 'utf8');
  vm.runInContext(source.slice(source.indexOf('  function extractBlock('), source.indexOf('  function normalizeQuotedPost(')), context);
  const extract = () => context.extractBlock(s.container, 'linkedin', 4000, null, recovered);
  assert.equal(extract().permalink, joel.permalink);
  assert.equal(extract().text, joel.text);
  s.state.author = mixed.author; s.state.text = mixed.text;
  assert.equal(extract(), null);
});

async function adjacentSnapshot() {
  const s = scenario({ embed: true });
  s.helpers.recoveryHistory = new WeakMap();
  s.helpers.snapshotIndex = 0;
  s.helpers.scrollRoot = { contains: node => node === s.button, clientTop: 0,
    getBoundingClientRect: () => ({ top: 45 }) };
  assert.equal((await s.recover()).url, joel.permalink);
  s.helpers.snapshotIndex++;
  s.button.getBoundingClientRect = () => ({ bottom: -5, width: 32, height: 32 });
  return s;
}

test("P5b: a verified adjacent owner keeps its link without reopening an offscreen menu", async () => {
  const s = await adjacentSnapshot();
  const clicks = s.state.menuClicks;
  const result = await s.recover();
  assert.equal(result.reused, true);
  assert.equal(result.url, joel.permalink);
  assert.equal(s.adapter.validateRecoveredPermalink(s.container, result), true);
  assert.equal(s.state.menuClicks, clicks);
  s.state.text = mixed.text;
  assert.equal(s.adapter.validateRecoveredPermalink(s.container, result), false);
});

test("P5b: offscreen reuse requires the same command, owner, route, geometry and identity", async () => {
  for (const change of [
    s => { s.helpers.recoveryHistory = new WeakMap(); },
    s => { s.helpers.snapshotIndex++; },
    s => { s.state.text = mixed.text; },
    s => { s.state.author = mixed.author; },
    s => { s.location.href += "?other"; },
    s => { s.container.getAttribute = name => name === "data-urn" ? "urn:li:share:7526896755959910400" : null; },
    s => { s.button.getBoundingClientRect = () => ({ bottom: 1, width: 32, height: 32 }); },
    s => { s.button.getBoundingClientRect = () => ({ bottom: 1200, width: 32, height: 32 }); },
    s => { s.helpers.scrollRoot = null; },
  ]) {
    const s = await adjacentSnapshot();
    change(s);
    const clicks = s.state.menuClicks;
    assert.equal((await s.recover()).reused, undefined);
    assert.ok(s.state.menuClicks > clicks);
  }
});

test("P5b: the same absent menu spends its polling budget only without a verified binding", async () => {
  for (const enabled of [false, true]) {
    const s = await adjacentSnapshot();
    if (!enabled) delete s.helpers.recoveryHistory;
    let waited = 0;
    s.button.click = () => {};
    s.helpers.waitForValue = async (read, count, ms) => {
      for (let i = 0; i < count; i++) { const value = read(); if (value) return value; waited += ms; }
      return null;
    };
    const result = await s.recover();
    assert.equal(result.url, enabled ? joel.permalink : null);
    if (enabled) assert.equal(waited, 0);
    else assert.ok(waited >= 1100 && waited <= 1200);
  }
});

test("P5c: a recovered URL proves coverage only while its live owner is unchanged", async () => {
  const s = await adjacentSnapshot();
  const snapshot = { index: 0, selectorCandidateCount: 1, visibleContainerCount: 1,
    blocks: [{ permalink: joel.permalink, feedPosition: 1, captureQuality: { verdict: "complete" } }] };
  const root = { ...s.helpers.scrollRoot, clientHeight: 800, contains: node => node === s.container };
  s.container.getBoundingClientRect = () => ({ top: 40, bottom: 1400, height: 1360, width: 500 });
  const decide = () => s.adapter.assessFinalScroll({ snapshot, root, step: 433,
    discover: () => [s.container], history: s.helpers.recoveryHistory });
  assert.equal(decide(), "same_card");
  s.state.text = mixed.text;
  assert.equal(decide(), "changed");
});

test("public video recovery requires the original, still connected owner of a blocked detail capture", async () => {
  const { payload, author, body } = JSON.parse(fs.readFileSync(new URL("fixtures/linkedin-embed-video.json", import.meta.url)));
  for (const change of ["none", "new owner", "changed page", "copied failure", "login", "conflict", "detached"]) {
    const s = scenario({ block: { author, text: body, permalink: payload.targetUrl } });
    const { context, container, adapter, helpers, menu } = s;
    s.location.href = payload.targetUrl;
    container.ownerDocument = context.document;
    menu.closest = () => null;
    menu.visible = true;
    s.menus.push(menu);
    helpers.detailTarget = payload.targetUrl;
    helpers.traceIdentity = true;
    const rec = adapter.recapture;
    const expected = rec.id(payload.targetUrl);
    const selection = rec.select(adapter, [container], expected, () => true);
    const recovery = await s.recover();
    selection.diagnostics.outcome = rec.reject({}, expected);
    selection.recordRejection("initial", {}, recovery);
    assert.equal(selection.diagnostics.identity.recoveryReason, "existing_menu");
    let calls = 0;
    context.AkuLinkedInEmbedVideo = { scopedRequest: () => ({ owner: expected,
      recover({ current, ownerName }) {
        calls++;
        assert.ok(current());
        assert.equal(ownerName, author);
        return { contentKind: "video" };
      } }) };
    const lookup = rec.prepareVideo(payload);
    if (change === "new owner") s.state.text = "Replacement article";
    if (change === "changed page") s.location.href = husseinURL;
    if (change === "login") context.document.querySelector = () => ({});
    if (change === "conflict") selection.diagnostics.identity.nativeConflict = 1;
    if (change === "detached") container.isConnected = false;
    await lookup(selection, Date.now() + 5000, change === "copied failure" ? { ...recovery } : recovery);
    assert.equal(calls, change === "none" ? 1 : 0, change);
    assert.equal(s.state.menuClicks, 0);
  }
});

// The post has a verified embed permalink but no identifier in the feed DOM.
async function embedVideo({ mutate, noise = false, quota = 0, snapshot = false, detail = false, rejection = false, afterLookup } = {}) {
  const block = { author: "Fixture", text: "Synthetic video post for a verified player.",
    permalink: "https://www.linkedin.com/feed/update/urn:li:ugcPost:123456789/" };
  const s = scenario({ block, embed: true });
  if (detail) s.location.href = block.permalink;
  const poster = "https://dms.licdn.com/playlist/vid/v2/sample/thumbnail-low/0/frame";
  const playbackUrl = "https://dms.licdn.com/playlist/vid/v2/sample/mp4-720p-30fp/0/video";
  const video = { poster, videoWidth: 1280, videoHeight: 720 };
  const rootNode = { id: "owned-player", matches: () => true,
    closest: selector => selector.includes("feed-full-update") ? s.container : null,
    querySelector: selector => selector === "video" ? video : null };
  const player = { currentSources: () => [{ src: playbackUrl, poster }] };
  if (noise) player.noise = Array.from({ length: 90 }, () => Array.from({ length: 90 }, () => ({})));
  const players = [rootNode];
  const { container, context, adapter } = s;
  container.contains = node => node === container || players.includes(node);
  container.querySelectorAll = selector => selector === "[data-vjs-player][id]" ||
    selector.startsWith("video, ") ? players : [];
  const recovered = snapshot ? null : await s.recover();
  if (!snapshot) assert.equal(recovered.source, "embed_urn");
  const candidateId = adapter.platformIdFromCandidates([block.permalink]);
  const args = { source: "linkedin", container, candidateId, recoveredPermalink: recovered,
    initialMedia: [{ kind: "image", url: poster, width: 1280, height: 720 }],
    contentKind: "video", mediaRootDetected: true, attemptsAvailable: quota,
    delay: async () => {}, deadlineAtMs: Date.now() + 3000 };
  const state = { ...s, players, player, video, rootNode, args };
  mutate?.(state);
  const requests = [];
  context.chrome = { runtime: { async sendMessage(message) {
    requests.push(message);
    const evidence = resolveLinkedInStructuredMediaInMainWorld({ ...message,
      document: { querySelectorAll: sel => sel === "[data-vjs-player]" ? players : [] },
      videojs: { getPlayer: id => id === rootNode.id ? player : null } });
    afterLookup?.(state);
    return { ok: true, evidence };
  } } };
  if (snapshot) {
    Object.assign(context, {
      sourceAdapters: context.AkuSourceAdapters, capturePolicy: context.AkuBoundedCapturePolicy,
      qualityPolicy: context.AkuCaptureQualityPolicy, mediaPostProcessor: context.AkuMediaPostProcessor,
      mediaAcquisitionEngine: context.AkuMediaAcquisitionEngine, assertNoXAccessChallenge() {},
      discoverSourceCandidates: () => ({ candidates: [container] }), ...s.helpers,
      updateCaptureProgress() {}, expandSourceContent() {}, restoreSourceContent() {}, legacyExpansionState: () => "unknown",
      extractBlock: (node, source, limit, scroll, proof) => {
        if (rejection) return null;
        assert.equal(proof?.source, "embed_urn", proof?.reason);
        assert.equal(adapter.validateRecoveredPermalink(node, proof), true);
        return { ...block, platformId: candidateId, media: args.initialMedia, contentKind: "video",
          publishedAt: "2026-01-01T00:00:00Z", presentation: {}, attachments: [], links: [] };
      },
      findMedia: () => args.initialMedia, delay: async () => {},
      compactText: value => String(value ?? "").trim(), normalizeCandidateDiagnostics: () => null,
      uniqueElements: values => [...new Set(values)], readScrollPosition: () => ({ y: 0 }), viewportHeight: () => 900,
    });
    const source = fs.readFileSync(new URL("content-script.js", root), "utf8");
    vm.runInContext(source.slice(source.indexOf("  async function captureVisibleSnapshot("),
      source.indexOf("  function assertNoXAccessChallenge(")), context);
    vm.runInContext(source.slice(source.indexOf("  function evaluateBlockQuality("),
      source.indexOf("  function extractBlock(")), context);
    const result = await context.captureVisibleSnapshot("linkedin",
      { maxBlocksPerSnapshot: 1, qualityRetryBudget: quota, qualityRetrySettleMs: 100,
        ...(detail ? { recaptureTarget: block.permalink } : {}) },
      null, Date.now() + 5000, "same_window", null);
    if (rejection) {
      assert.equal(result.blocks.length, 0);
      return { trace: result.linkedInRecaptureSelection, requests };
    }
    assert.equal(result.blocks.length, 1);
    return { ...result.blocks[0], requests, playbackUrl };
  }
  const result = await context.AkuMediaAcquisitionEngine.acquire(args);
  assert.equal(adapter.structuredMediaEvidence.runtime().lookup(candidateId).length, 0);
  return { ...result, requests, playbackUrl };
}

test("verified Embed binds only the live player even at the traversal cap", async () => {
  for (const quota of [0, 1]) {
    const r = await embedVideo({ quota, noise: true });
    assert.equal(r.requests.length, 1, JSON.stringify(r.audit.trace));
    assert.equal(r.media.length, 1);
    assert.equal(r.media[0].playbackUrl, r.playbackUrl);
    assert.equal(r.audit.outcome, "recovered");
  }
});

test("an Embed is not proof for an adjacent card, quote, ambiguous player or unrelated asset", async () => {
  for (const mutate of [
    s => { s.args.recoveredPermalink = { ...s.args.recoveredPermalink }; },
    s => { s.args.candidateId = "linkedin:ugcpost:999999999"; },
    s => { s.args.recoveredPermalink = null; },
    s => { s.rootNode.closest = () => ({ getAttribute: () => "urn:li:share:91919191" }); },
    s => { s.rootNode.closest = selector => selector.includes("repost-content") ? {} : s.container; },
    s => { s.players.push({ ...s.rootNode, id: "other" }); },
    s => { s.player.el_ = {}; },
    s => { s.player.claim = "urn:li:share:91919191"; },
    s => { s.player.foreign = "https://dms.licdn.com/playlist/vid/v2/foreign/mp4-720p-30fp/0/video"; },
    s => { s.player.currentSources = () => [{ poster: s.video.poster,
      src: "https://dms.licdn.com/playlist/vid/v2/foreign/mp4-720p-30fp/0/video" }]; },
  ]) {
    const r = await embedVideo({ mutate });
    assert.equal(r.media[0].kind, "image", String(mutate));
    assert.equal(r.media.some(m => m.playbackUrl), false);
    assert.equal(r.audit.limitation, "video_stream_not_resolved");
  }
});

test("the acquired stream cannot survive a late owner, player, asset or route replacement", async () => {
  for (const afterLookup of [
    s => { s.state.text = "Recycled post"; },
    s => { s.players[0] = { ...s.rootNode }; },
    s => { s.video.currentSrc = "blob:changed"; },
    s => { s.video.poster = s.video.poster.replace("sample", "other"); },
    s => { s.location.href += "other"; },
  ]) {
    const r = await embedVideo({ afterLookup });
    assert.equal(r.requests.length, 1);
    assert.equal(r.media.some(m => m.playbackUrl), false);
  }
});

test("capture passes the verified Embed proof through both acquisition paths", async () => {
  for (const quota of [0, 1]) {
    const r = await embedVideo({ quota, snapshot: true });
    assert.equal(r.requests.length, 1);
    assert.equal(r.media[0].playbackUrl, r.playbackUrl);
    assert.equal(r.mediaRecovery.outcome, "recovered");
    assert.equal(r.contentKind, "video");
  }
});

test("LinkedIn detail reaches E5 only after recovering the requested Embed identity", async () => {
  const r = await embedVideo({ snapshot: true, detail: true });
  assert.equal(r.requests.length, 1);
  assert.equal(r.media[0].playbackUrl, r.playbackUrl);
  assert.equal(r.mediaRecovery.outcome, "recovered");
});

test("detail capture keeps the first recovery failure and cannot proceed to media lookup", async () => {
  for (const [reason, mutate] of [
    ["existing_menu", s => s.menus.push({ visible: true })],
    ["existing_dialog", s => s.dialogs.push({ visible: true })],
    ["foreign_reference", s => { s.menu.getAttribute = () => "some-other-button"; }],
    ["embed_navigation_link", s => { s.action.closest = () => ({ href: "#away" }); }],
    ["no_urn", s => { s.dialog.nodes = []; }],
  ]) {
    const { trace, requests } = await embedVideo({ snapshot: true, detail: true, rejection: true, mutate });
    assert.equal(trace.identity.phase, "initial");
    assert.equal(trace.identity.reason, "permalink_unavailable");
    assert.equal(trace.identity.recoveryReason, reason);
    assert.equal(requests.length, 0);
    assert.doesNotMatch(JSON.stringify(trace), /123456789|https|Fixture|other-button/);
  }
});

test("an unfamiliar sidebar action shape stays blocking and reports only bounded categories", async () => {
  const { trace, requests } = await embedVideo({ snapshot: true, detail: true, rejection: true, mutate(s) {
    const nodes = Array.from({length: 28}, () => ({
      matches: sel => sel === "a[href]" || sel === '[role="menuitem"]',
      getAttribute: () => null, innerText: "Private fixture label",
      href: "https://www.linkedin.com/premium/products/?secret=fixture",
    }));
    s.menus.push({
      visible: true, matches: sel => sel.startsWith("div:not"),
      closest: sel => ["main", "aside", 'main aside[aria-label="Sidebar"]'].includes(sel) ? {} : null,
      querySelectorAll: () => nodes, querySelector: () => null,
    });
  } });
  assert.equal(trace.identity.recoveryReason, "existing_menu");
  assert.equal(trace.identity.promotion_action_shape, 1);
  assert.equal(trace.identity.controls, 24);
  assert.equal(trace.identity.truncatedControls, 1);
  assert.equal(trace.identity.premiumProducts, 24);
  assert.equal(trace.identity.otherLabel, 24);
  assert.equal(requests.length, 0);
  assert.doesNotMatch(JSON.stringify(trace), /Private|fixture|https|secret|123456789/);
});

function sidebarPair() {
  const aside = { contains: () => false };
  const links = ["jobs/view/12345/", "learning/example/"].map(path => ({
    href: "https://www.linkedin.com/" + path, innerText: "Example",
    matches: sel => sel === "a[href]" || sel === 'a[href][role="menuitem"][tabindex="0"]',
    getAttribute: () => null, click() { assert.fail("sidebar link clicked"); },
  }));
  const menu = {
    visible: true, isConnected: true, links, aside, contains: node => links.includes(node),
    closest: sel => sel === 'main aside[aria-label="Sidebar"]' || sel === "aside" ? aside : null,
    matches: sel => sel.startsWith("div:not"), querySelectorAll: () => links, querySelector: () => null,
    click() { assert.fail("sidebar menu clicked"); },
  };
  return menu;
}

test("detail recapture can bind a fresh Embed while a static sidebar pair stays untouched", async () => {
  const r = await embedVideo({ snapshot: true, detail: true, mutate: s => s.menus.push(sidebarPair()) });
  assert.equal(r.requests.length, 1);
  assert.equal(r.media[0].playbackUrl, r.playbackUrl);
});

test("the two-link exception is never active on feed or on an unverified sidebar", async () => {
  for (const mutate of [
    m => { m.links[0].href = "https://www.linkedin.com/campaignmanager/accounts/"; },
    m => { m.links[1].innerText = "Manage account"; },
    m => { m.links[1].href = "https://example.org/jobs/view/12345/"; },
    m => { m.links[0].href = "https://www.linkedin.com/feed/update/urn:li:share:12345/"; },
    m => { m.links[0].href += "?targetUrn=urn:li:ugcPost:123456"; },
    m => { m.links[0].href = "https://www.linkedin.com/settings/"; },
    m => { m.links.push(m.links[0]); },
    m => { m.querySelector = () => ({}); },
    m => { m.aside.contains = () => true; },
    m => { m.isConnected = false; },
  ]) {
    const s = scenario();
    const menu = sidebarPair();
    mutate(menu);
    s.menus.push(menu);
    s.helpers.detailTarget = s.location.href = joel.permalink;
    assert.equal((await s.recover()).url, null, String(mutate));
    assert.equal(s.state.menuClicks, 0);
  }
  const s = scenario();
  s.menus.push(sidebarPair());
  assert.equal((await s.recover()).url, null);
  assert.equal(s.state.menuClicks, 0);
});

test("changed sidebar, competing menu, dialog or stale post evidence cannot produce a proof", async () => {
  for (const [index, mutate] of [
    s => { s.menus[0].links[0].href += "?changed"; },
    s => { s.menus[0] = sidebarPair(); },
    s => { s.menus.push({ ...s.menu, visible: true }); },
    s => { s.dialogs.push({ visible: true }); },
    s => { s.menus.push({ ...s.menu, visible: false }); },
  ].entries()) {
    const s = scenario();
    s.menus.push(sidebarPair());
    s.helpers.detailTarget = s.location.href = joel.permalink;
    if (index < 2) {
      const click = s.button.click;
      s.button.click = () => { click(); mutate(s); };
    } else mutate(s);
    assert.equal((await s.recover()).url, null);
  }
});

test("passive probe distinguishes first rejection per link without returning labels or URLs", async () => {
  const s = scenario();
  const m = sidebarPair();
  m.links[0].href = "https://www.linkedin.com/fixtures/private-123?token=confidential";
  m.links[1].href += "?redirect=confidential";
  m.links[1].innerText = "Private 123";
  s.menus.push(m);
  const facts = await s.context.AkuLinkedInPromotionPolicy.probeSidebar(() => s.container, node => node.visible);
  assert.equal(facts.wrapper, "none");
  assert.equal(facts.pairStable && facts.ownerStable && facts.wrapperStable && facts.separate, true);
  assert.equal(facts.links[0].route, "unknown");
  assert.equal(facts.links[0].rejection, "path");
  assert.equal(facts.links[1].route, "learning");
  assert.equal(facts.links[1].rejection, "unsafe_destination");
  assert.equal(facts.links[1].redirect, true);
  assert.doesNotMatch(JSON.stringify(facts), /private|123|confidential|token|fixture|https|example/i);
  assert.equal(s.state.menuClicks, 0);
});

test("passive probe distinguishes a changed link, wrapper and owner independently", async () => {
  for (const change of ["link", "wrapper", "owner"]) {
    const s = scenario();
    let owner = s.container;
    const m = sidebarPair();
    s.menus.push(m);
    const pending = s.context.AkuLinkedInPromotionPolicy.probeSidebar(() => owner, node => node.visible);
    if (change === "link") m.links[0] = { ...m.links[0] };
    if (change === "wrapper") s.menus[0] = { ...m };
    if (change === "owner") owner = { ...owner };
    const facts = await pending;
    assert.equal(facts.pairStable, change !== "link");
    assert.equal(facts.wrapperStable, change !== "wrapper");
    assert.equal(facts.ownerStable, change !== "owner");
    assert.equal(s.state.menuClicks, 0);
  }
});

test("development probe reads a pinned managed document once and always releases it", async () => {
  const worker = fs.readFileSync(new URL("service-worker.js", root), "utf8");
  const src = worker.slice(worker.indexOf("async function probeLinkedInDetail("),
    worker.indexOf("async function dispatchMediaRecapture("));
  for (const mode of ["production", "development", "identity", "stale"]) {
    const calls = [];
    const context = vm.createContext({
      BRIDGE_DEPLOYMENT: { mode: mode === "production" ? mode : "development" },
      sourceAccessGranted: () => true, assertRecaptureTarget: () => joel.permalink,
      async findOrOpenSourceTab(...args) {
        calls.push("open");
        assert.equal(args[3], "quiet");
        assert.equal(args[6], false);
        return { tab: { id: 2 }, ownership: "managed", closeOnExit: true, lease: { feedDocumentId: "doc" },
          readiness: { waitMs: 42 }, restoreFocus: () => calls.push("verify") };
      },
      async assertTabLease(_, step) { calls.push(step); },
      managedCaptureWindow: { release() { calls.push("release"); } },
      chrome: { tabs: {
        async sendMessage(id, msg, options) {
          assert.equal(msg.type, mode === "identity" ? "AKU_BROWSER_LINKEDIN_IDENTITY_PROBE" : "AKU_BROWSER_LINKEDIN_SIDEBAR_PROBE");
          assert.equal(options.documentId, "doc");
          calls.push("read");
          if (mode === "stale") throw Error("secret");
          return mode === "identity" ? { identity: { reason: "missing" } } : { sidebar: { menus: 1 } };
        },
        async remove(id) { assert.equal(id, 2); calls.push("remove"); },
      } },
    });
    vm.runInContext(src, context);
    const result = context.probeLinkedInDetail({ type: mode === "identity" ? "probe_linkedin_identity" : "probe_linkedin_sidebar", id: "one", source: "linkedin" });
    if (mode === "development" || mode === "identity") assert.equal((await result).waitMs, 42);
    else await assert.rejects(result, /unavailable/);
    assert.deepEqual(calls, mode === "production" ? [] : ["open", "before_capture", "read",
      ...(mode === "stale" ? [] : ["after_capture"]), "verify", "remove", "release"]);
  }
});

test("Embed lookup reports its own diagnostics without sharing player or post IDs", async () => {
  const r = await embedVideo({ snapshot: true });
  const [attempt] = r.mediaRecovery.linkedinAttempts;
  assert.equal(attempt.path, "embed");
  assert.equal(attempt.reason, "none");
  assert.equal(attempt.unbound, true);
  assert.equal(attempt.players, 1);
  assert.doesNotMatch(JSON.stringify(attempt), /https|123456789|urn:li|secret/);
});
