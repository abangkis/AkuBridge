import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { registeredScriptsForSources } from "../source-access-policy.js";

function runtime(source) {
  const context = vm.createContext({
    URL, setTimeout, clearTimeout, document: {},
    window: { location: new URL("https://www.linkedin.com/feed/") },
    chrome: { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true }) } },
  });
  const scripts = registeredScriptsForSources([source]).find(s => s.js.includes("content-script.js")).js;
  for (const name of scripts) {
    let code = fs.readFileSync(new URL("../" + name, import.meta.url), "utf8");
    if (name === "content-script.js") code = code.replace("  const messageHandler =",
      "  globalThis.probe = {captureVisibleSnapshot, enrichSnapshots, collectBoundedObservation, deferredMediaInbox}; const messageHandler =");
    vm.runInContext(code, context, { filename: name, timeout: 1000 });
  }
  return context;
}

function video(source, key) {
  const host = { linkedin: "media.licdn.com", instagram: "s.cdninstagram.com", facebook: "s.fbcdn.net" }[source];
  const url = source === "x" ? "https://pbs.twimg.com/ext_tw_video_thumb/" + key + "/pu/img/p.jpg"
    : source === "linkedin" ? "https://media.licdn.com/dms/image/v2/" + key + "/videocover/0/frame"
    : "https://" + host + "/dms/image/" + key + ".jpg";
  const playbackUrl = source === "linkedin" ? "https://dms.licdn.com/playlist/vid/v2/" + key + "/mp4-720p-30fp-crf28/example.mp4"
    : source === "x" ? "https://video.twimg.com/ext_tw_video/" + key + "/pu/vid/640x360/a.mp4"
    : "https://" + host + "/" + key + ".mp4";
  return { kind: "video", width: 640, height: 360, url, posterUrl: url, playbackMode: "inline", playbackUrl };
}

for (const source of ["instagram", "linkedin", "facebook", "x"]) {
  test(source + " preserves two unrelated videos in direct and delayed merges", () => {
    const processor = runtime(source).AkuMediaPostProcessor;
    const a = video(source, "12345"), b = video(source, "67890");
    if (source === "instagram") b.videoBinding = "ig1:Abc:123:456:789";
    const block = { media: [a] };
    processor.processSnapshots(source, [{ blocks: [block] }], () => [b]);
    for (const merged of [processor.process(source, [a], [b]).media, block.media]) {
      assert.equal(merged.length, 2);
      for (const v of [a, b]) {
        const item = merged.find(m => m.url === v.url);
        assert.equal(item.playbackUrl, v.playbackUrl);
        assert.equal(item.videoBinding, v.videoBinding);
      }
    }
    const poster = { ...a, playbackMode: "native", playbackUrl: null };
    assert.equal(processor.process(source, [poster], [a]).media[0].playbackUrl, a.playbackUrl);
  });
}

async function linkedinSnapshot({ own = false, reverse = false, retry = 0, parents = [], capture = false } = {}) {
  const context = runtime("linkedin");
  const policy = context.AkuLinkedInPermalinkPolicy;
  const node = {
    getBoundingClientRect: () => ({ width: 48, height: 48 }), contains: () => true,
    getAttribute: () => null, matches: () => false, closest: () => null,
    querySelector: () => null, querySelectorAll: () => [],
  };
  const nested = { ...node, closest: s => s === policy.excludedSelector ? {} : null };
  const avatar = { ...nested, src: "https://media.licdn.com/nested.jpg" };
  const time = { ...nested, getAttribute: k => k === "datetime" ? "2020-02-02T12:00:00Z" : null };
  const count = (scope, innerText) => ({ ...scope, getAttribute: k => k === "aria-label" ? "Comment" : null, innerText });
  const author = { ...node, innerText: "Alex" };
  const body = { ...node, innerText: "This is a long enough example of primary card contents." };
  const href = "https://www.linkedin.com/feed/update/urn:li:activity:1234567890/";
  const self = { ...node, href, matches: s => s === "a[href]" };
  const poster = video("linkedin", "12345").url;
  const clip = { ...node, poster, getBoundingClientRect: () => ({ width: 640, height: 360 }) };
  const buttons = [count(node, "42"), count(nested, "3")];
  if (reverse) buttons.reverse();
  const root = {
    ...node, innerText: "Budi reposted this\nAlex\n2h\n" + body.innerText,
    getBoundingClientRect: () => ({ width: 600, height: 550, top: 20, left: 30, bottom: 570, right: 630 }),
    querySelector(s) { return this.querySelectorAll(s)[0] ?? null; },
    querySelectorAll(s) {
      if (s === "[data-urn], [data-id], a[href]" || s === "a[href]") return [self, ...parents];
      if (s === "time") return own ? [time, { ...node, getAttribute: () => "2026-10-01T08:00:00Z" }] : [time];
      if (s === ".update-components-actor__name") return [author];
      if (s === '[data-testid="expandable-text-box"]') return [body];
      if (s === ".update-components-actor__avatar-image" || s.includes('a[href*="/in/"] img') || s === "img")
        return own ? [avatar, { ...node, src: "https://media.licdn.com/alex.jpg" }] : [avatar];
      if (s === 'button,[role="button"]') return buttons;
      if (s === "video" || s.startsWith("video, ")) return [clip];
      return [];
    },
  };
  context.Element = class { static [Symbol.hasInstance](n) { return !!n?.getBoundingClientRect; } };
  context.getComputedStyle = () => ({ opacity: 1, display: "block", visibility: "visible" });
  Object.assign(context.window, { innerWidth: 1200, innerHeight: 900, scrollY: 0 });
  context.document.querySelectorAll = s => s === "main article" ? [root] : [];
  context.document.querySelector = () => null;
  const cache = context.AkuSourceAdapters.get("linkedin").structuredMediaEvidence.runtime();
  if (capture) return context;
  const snapshot = await context.probe.captureVisibleSnapshot("linkedin", {
    maxBlocksPerSnapshot: 5, maxBlockCharacters: 1000, qualityRetryBudget: retry, qualityRetrySettleMs: 350,
  }, context.window, Date.now() + 5000, "quiet", cache, () => {});
  assert.equal(snapshot.blocks.length, 1);
  return { context, cache, snapshot, block: snapshot.blocks[0], root };
}

test("LinkedIn capture rejects nested avatar, timestamp and counters in either order", async () => {
  for (const reverse of [true, false]) {
    const { block } = await linkedinSnapshot({ reverse });
    assert.equal(block.avatarUrl, null);
    assert.equal(block.presentation.timestampEstimated, true);
    assert.equal(block.engagement.comment, "42");
    const { block: own } = await linkedinSnapshot({ reverse, own: true });
    assert.equal(own.avatarUrl, "https://media.licdn.com/alex.jpg");
    assert.equal(own.publishedAt, "2026-10-01T08:00:00.000Z");
    assert.equal(own.engagement.comment, "42");
  }
});

test("LinkedIn repost requires one distinct identity inside the repost attribution", async () => {
  const parent = (id, role = "repost") => ({
    href: "https://www.linkedin.com/feed/update/urn:li:activity:" + id + "/",
    closest(selector) {
      if (selector.includes("feed-shared-update-repost-content")) return this;
      if (role === "comment" && selector.includes("comment")) return this;
      if (role === "body" && selector.includes("expandable-text-box")) return this;
      return null;
    },
    matches: s => s === "a[href]", getAttribute: () => null, querySelector: () => null,
  });
  const verified = parent("543210");
  for (const [parents, expected] of [
    [[], null], [[parent("1234567890")], null], [[verified], verified.href],
    [[parent("543211", "comment"), parent("543212", "body")], null],
    [[verified, parent("543212")], null],
  ]) {
    const { block } = await linkedinSnapshot({ parents });
    assert.equal(block.relationshipType, "repost");
    assert.equal(block.parentPermalink, expected);
  }
});

test("late LinkedIn media updates block and snapshot quality without rereading recycled DOM", async () => {
  for (const retry of [0, 1]) for (const matching of [true, false]) {
    const { context, cache, snapshot, block, root } = await linkedinSnapshot({ retry });
    const before = block.captureQuality;
    const originalReport = JSON.stringify(before);
    const reportCount = snapshot.qualityReports.length;
    assert.equal(before.verdict, "usable_degraded");
    assert.ok(before.issues.some(i => i.code === "video_stream_not_resolved"));
    root.querySelectorAll = () => { throw Error("recycled"); };
    cache.ingestStructured([{ candidateId: matching ? block.platformId : "linkedin:activity:654321",
      media: [video("linkedin", "12345")] }]);
    context.probe.enrichSnapshots("linkedin", [snapshot], cache);
    assert.equal(block.captureQuality.attempt, before.attempt);
    assert.equal(block.captureQuality.verdict, matching ? "complete" : "usable_degraded");
    assert.equal(block.captureQuality.issues.some(i => i.code === "video_stream_not_resolved"), !matching);
    assert.equal(snapshot.qualityReports[0], block.captureQuality);
    assert.equal(block.mediaRecovery.outcome, matching ? "recovered" : "unresolved");
    const finalReport = JSON.stringify(block.captureQuality);
    context.probe.enrichSnapshots("linkedin", [snapshot], cache);
    assert.equal(snapshot.qualityReports.length, reportCount);
    assert.equal(snapshot.qualityReports[0], block.captureQuality);
    assert.equal(JSON.stringify(block.captureQuality), finalReport);
    assert.equal(JSON.stringify(before), originalReport);
    assert.match(block.text, /long enough/);
  }
});

test("LinkedIn late recovery respects the original cover even when the owner ID is unchanged", async () => {
  for (const match of [false, true]) {
    const { context, cache, block, snapshot } = await linkedinSnapshot();
    const [before] = block.media;
    const incoming = video("linkedin", match ? "12345" : "99999");
    incoming.url = incoming.posterUrl = incoming.playbackUrl.replace("mp4-720p-30fp-crf28/example.mp4", "thumbnail-low/0/frame");
    cache.ingestStructured([{ candidateId: block.platformId, media: [incoming] }]);
    context.probe.enrichSnapshots("linkedin", [snapshot], cache);
    assert.equal(block.media.length, 1);
    assert.equal(block.media[0].posterUrl, before.posterUrl);
    assert.equal(block.media[0].playbackUrl, match ? incoming.playbackUrl : null);
    assert.equal(block.captureQuality.verdict, match ? "complete" : "usable_degraded");
    assert.match(block.text, /long enough/);
  }
});

test("Instagram refreshes a proven subset without renewing adjacent slides", () => {
  const ctx = runtime("instagram");
  let now = 0;
  vm.runInContext("Date.now = () => clock()", ctx);
  ctx.clock = () => now;
  const cache = ctx.AkuSourceAdapters.get("instagram").structuredMediaEvidence.runtime();
  const put = (media, complete = false, id = "Abc") =>
    cache.ingestStructured([{ candidateId: "instagram:post:" + id, media, complete }]);
  const read = () => Array.from(cache.lookup("instagram:p:Abc"), item => item.playbackUrl);
  const a = video("instagram", "a"), b = video("instagram", "b");
  const fresh = { ...b, playbackUrl: b.playbackUrl + "?v=2" };
  put([a, b]);
  now = 600000;
  put([fresh]);
  put([fresh]);
  put([a], false, "Other");
  assert.deepEqual(read(), [a.playbackUrl, fresh.playbackUrl]);
  now = 900001;
  assert.deepEqual(read(), [fresh.playbackUrl]);
  put([a, b]);
  put([fresh], true);
  assert.deepEqual(read(), [fresh.playbackUrl]);
  put([{ ...a, videoBinding: "ig1:Abc:1:2:3" }, { ...b, videoBinding: "ig1:Abc:1:2:4" }]);
  put([{ ...b, videoBinding: "ig1:Abc:5:6:4" }]);
  assert.deepEqual(read(), [b.playbackUrl]);
  put(Array.from({ length: 25 }, (_, i) => video("instagram", String(i))));
  assert.equal(read().length, 20);
  for (let i = 0; i < 140; ++i) put([a], false, "Other" + i);
  assert.equal(cache.diagnostics().candidateCount, 128);
});

test("registry validates per-source evidence roles and owner decisions", () => {
  for (const [source, role] of Object.entries({ x: "quote", linkedin: "repost", instagram: "slide", facebook: "comment" })) {
    const registry = runtime(source).AkuSourceAdapters;
    const adapter = registry.get(source);
    const evidence = { role, postId: "post1", provenance: "dom", assetId: "asset1" };
    const { assess } = adapter.ownership;
    assert.equal(assess(evidence).status, "verified");
    assert.equal(assess({ ...evidence, role: "primary" }).status, "verified");
    assert.equal(assess({ ...evidence, role: "asset", postId: null }).assetId, null);
    assert.equal(assess({ ...evidence, role: "asset", assetId: null }).status, "missing");
    assert.equal(assess({ ...evidence, rejected: true }).status, "rejected");
    assert.equal(assess({ ...evidence, expectedPostId: "post2" }).status, "conflicting");
    const register = ownership => registry.register({ ...adapter, source: "fixture", ownership });
    assert.throws(() => register({ roles: ["primary"] }), /ownership roles/);
    assert.throws(() => register({ roles: ["primary", "asset"] }), /ownership guard/);
  }
});

test("Facebook excludes comments and related clips from quality and preserves text while waiting for its own stream", () => {
  const ctx = runtime("facebook");
  const adapter = ctx.AkuSourceAdapters.get("facebook");
  const own = { href: "https://www.facebook.com/author/posts/12345/" };
  const related = { href: "https://www.facebook.com/author/videos/67890/" };
  const clip = (anchor, nested) => ({
    matches: selector => selector.includes("video"),
    closest: selector => selector.includes("[role=") ? nested : selector === "a[href]" ? anchor : null,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
  });
  const roots = [clip(own, {}), clip(related, null)];
  const container = {
    contains: () => true,
    querySelectorAll: selector => selector === "a[href]" ? [own, related] : selector.includes("video") ? roots : [],
  };
  const stream = video("facebook", "12345");
  const block = { platformId: "facebook:post:12345", text: "Original body", media: [] };
  const facts = () => ctx.AkuCaptureQualityPolicy.observeCandidateFacts({ container, adapter, candidate: block });
  assert.equal(facts().mediaRootDetected, false);
  assert.equal(facts().mediaPlaybackMissing, false);
  roots.push(clip(own, null));
  assert.equal(facts().mediaPlaybackMissing, true);
  block.mediaRecovery = { expectedKinds: ["video"] };
  const enrich = item => ctx.AkuMediaPostProcessor.processSnapshots("facebook", [{ blocks: [block] }],
    id => id === block.platformId ? [item] : []);
  enrich({ ...stream, playbackUrl: null, playbackMode: "native" });
  assert.equal(block.text, "Original body");
  assert.equal(block.mediaRecovery.limitation, "video_stream_not_resolved");
  enrich(stream);
  assert.equal(block.mediaRecovery.limitation, "");
  assert.equal(block.mediaRecovery.outcome, "recovered");
  assert.equal(facts().mediaPlaybackMissing, false);
});

test("Instagram keeps the order and recovery count on a partial update and replay of a shared poster", () => {
  const ctx = runtime("instagram");
  const slide = n => ({ ...video("instagram", "poster"), videoBinding: "ig1:Abc:123:456:" + n });
  const block = { media: [slide(1), slide(2)] };
  const update = { ...slide(2), playbackUrl: slide(2).playbackUrl + "?refresh" };
  for (let i = 0; i < 2; i++) {
    ctx.AkuMediaPostProcessor.processSnapshots("instagram", [{ blocks: [block] }], () => [update]);
    assert.deepEqual(Array.from(block.media, m => m.videoBinding), [slide(1).videoBinding, slide(2).videoBinding]);
    assert.equal(block.media[1].playbackUrl, update.playbackUrl);
    assert.equal(block.mediaRecovery.recoveredCount, 1);
  }
});

test("bounded capture publishes only accepted evidence across the block, snapshot and coverage", async () => {
  for (const mode of ["direct", "late", "missing", "expired"]) {
    const ctx = await linkedinSnapshot({ capture: true });
    ctx.performance = performance;
    Object.assign(ctx.window, { scrollX: 0, scrollTo() {} });
    const owned = { candidates: [{ candidateId: "linkedin:activity:1234567890", media: [video("linkedin", "12345")] }] };
    const requestId = "capture-" + mode;
    const result = await ctx.probe.collectBoundedObservation({
      source: "linkedin", scrolls: 0, qualityRetryBudget: 0, sourceFreshness: {},
      tabAcquisition: { captureVisibilityMode: "quiet" },
      linkedinStructuredMediaEvidence: mode === "direct" ? owned : null,
      structuredMediaRequest: mode === "direct" ? null : { requestId, waitMs: mode === "expired" ? 50 : 1000 },
    }, event => {
      if (event !== "snapshot_completed" || mode === "direct") return;
      if (mode === "expired") vm.runInContext("Date.now = () => Number.MAX_SAFE_INTEGER", ctx);
      ctx.probe.deferredMediaInbox.deliver(requestId, mode === "missing" ? { candidates: [] } : owned);
    });
    const { blocks, qualityReports } = result.snapshots[0];
    const ok = mode === "direct" || mode === "late";
    const expected = ok ? "complete" : "usable_degraded";
    assert.equal(blocks[0].captureQuality.verdict, expected, mode);
    assert.equal(qualityReports[0], blocks[0].captureQuality);
    assert.equal(result.coverage.captureQuality.verdict, expected);
    assert.equal(result.coverage.mediaAcquisition.outcomes.unresolved ?? 0, ok ? 0 : 1);
    assert.equal(blocks[0].media.some(item => item.playbackUrl), ok);
    assert.equal(result.coverage.structuredMediaEvidence.deferred.received, mode === "late" || mode === "missing");
  }
});

test("a second LinkedIn video cannot resolve the first poster or hide another limitation", async () => {
  const { context, cache, snapshot, block } = await linkedinSnapshot();
  const key = block.platformId;
  cache.ingestStructured([{ candidateId: key, media: [video("linkedin", "67890")] }]);
  context.probe.enrichSnapshots("linkedin", [snapshot], cache);
  // Do not append a playable tile when its asset contradicts the only cover.
  assert.equal(block.media.length, 1);
  assert.equal(block.media[0].posterUrl, video("linkedin", "12345").posterUrl);
  assert.equal(block.media[0].playbackUrl, null);
  assert.equal(block.mediaRecovery.outcome, "unresolved");
  assert.equal(block.mediaRecovery.limitation, "video_stream_not_resolved");
  assert.equal(block.captureQuality.verdict, "usable_degraded");
  assert.ok(block.captureQuality.issues.some(issue => issue.code === "video_stream_not_resolved"));
  const audit = context.AkuMediaPostProcessor.withPlaybackStatus("linkedin", [video("linkedin", "12345")],
    { outcome: "unresolved", limitation: "foreground_required", expectedKinds: ["video"] });
  assert.equal(audit.limitation, "foreground_required");
});

test("owned inline streams survive a larger matching poster in either order", () => {
  for (const source of ["instagram","facebook","linkedin","x"]) {
    const p = runtime(source).AkuBoundedCapturePolicy;
    const v = video(source,"12345"), other = video(source,"67890");
    for (const kind of ["image","video"]) {
      const poster = {kind, url:v.url, width:1280, height:720};
      for (const pair of [[poster,v],[v,poster]]) {
        const result = p.normalizeMediaCandidates(source,[...pair,{...poster,url:other.url}]);
        assert.equal(result.length,2);
        assert.equal(result[0].playbackUrl,v.playbackUrl);
        assert.equal(result[1].playbackUrl,null);
      }
    }
    if (source==="instagram") {
      const slides = ["1","2"].map(id=>({...v,videoBinding:"ig1:Abc:123:456:"+id}));
      assert.equal(p.normalizeMediaCandidates(source,slides).length,2);
    }
  }
});

test("Instagram deferred poster-only child stays unresolved until its stream arrives", () => {
  const p=runtime("instagram").AkuMediaPostProcessor;
  const a={...video("instagram","123"),videoBinding:"ig1:Abc:123:456:100"};
  const b={...video("instagram","456"),videoBinding:"ig1:Abc:123:456:101"};
  for (const initial of [[],[a]]) {
    const block={media:initial,mediaRecovery:{expectedKinds:["video"]}};
    const feed=values=>p.processSnapshots("instagram",[{blocks:[block]}],()=>values);
    feed([...initial,{...b,playbackMode:"native",playbackUrl:null}]);
    assert.equal(block.mediaRecovery.limitation,"video_stream_not_resolved");
    assert.equal(block.media.at(-1).playbackMode,"native");
    feed([b]);feed([b]);
    assert.deepEqual(Array.from(block.media,m=>m.videoBinding),[...initial,b].map(m=>m.videoBinding));
    assert.equal(block.mediaRecovery.limitation,"");
  }
});
