import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const read = file => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
const fixture = JSON.parse(read("test/fixtures/linkedin-embed-video.json"));
const { payload, activity, playlist } = fixture;
const endpoint = payload.targetUrl.replace("/feed/", "/embed/feed/").slice(0, -1);
const url = "https://www.linkedin.com/feed/update/" + activity + "/";
const mp4 = height => ({ type: "video/mp4", src: playlist + "mp4-" + height + "p-30fp-crf28/0/video" });
const deadline = () => Date.now() + 5000;

// Deterministic document boundaries. No network, browser profile or user data.
function scenario() {
  const s = { calls: [], live: true, author: fixture.author, text: fixture.body, link: url, meta: url, owner: activity,
    poster: playlist + "thumbnail-high/0/fresh", sources: [mp4(640), mp4(720)] };
  const text = content => ({ contains: () => false, matches: () => true,
    closest: sel => sel.startsWith("header,") && !s.unattributed,
    cloneNode: () => ({ querySelectorAll: () => [], textContent: content }) });
  const article = { get attributes() { return [{ name: "data-urn", value: s.owner }]; },
    contains: node => node === video, querySelector: () => s.reshare,
    querySelectorAll: sel => {
      if (sel.startsWith("h1")) {
        const name = { ...text(s.author), textContent: s.label ?? s.author, tagName: s.tagName ?? (s.href ? "A" : "H2"),
          getAttribute: key => key === "href" ? s.href : null, compareDocumentPosition: () => s.position ?? 4,
          closest: selector => selector.startsWith("header,") ? !s.unattributed : !!s.excluded };
        return s.duplicate ? [name, { ...name }] : [name];
      }
      return s.secondBody ? [text(s.text), text("Extra text")] : [text(s.text)];
    } };
  const video = { parentElement: article, attributes: [], querySelector: () => null,
    closest: sel => sel === "[data-sources]" ? video : null,
    getAttribute: key => ({ "data-poster-url": s.poster, "data-sources": JSON.stringify(s.sources), src: s.extra })[key] };
  const root = { querySelector: () => s.login,
    querySelectorAll: sel => {
      if (sel === "*") return [article, video];
      if (sel === "article") return s.multiple ? [article, article] : [article];
      if (sel === "video" || sel === "[data-sources]") return [video];
      if (sel.startsWith("link[")) return [{ getAttribute: () => s.meta }];
      if (sel === "a[href]") return [{ closest: () => null, getAttribute: () => s.link }];
      throw new Error("Unexpected fixture selector " + sel);
    } };
  const document = { implementation: { createHTMLDocument: () => ({
    createElement: tag => { assert.equal(tag, "template"); return { content: root }; },
  }) } };
  const fetch = async (address, options) => {
    s.calls.push({ address, options });
    s.onRequest?.();
    const response = new Response(s.html || "<article></article>", { headers: { "Content-Type": s.type ?? "text/html" } });
    return { body: response.body, headers: response.headers, status: s.status ?? 200,
      url: s.returned ?? address, redirected: !!s.redirected };
  };
  const c = vm.createContext({ URL, fetch, document, AbortController, TextDecoder, TextEncoder,
    crypto: webcrypto, setTimeout, clearTimeout });
  for (const file of ["source-adapter-runtime.js", "adapters/linkedin-embed-video.js", "adapters/linkedin-adapter.js"]) {
    vm.runInContext(read(file), c);
  }
  const io = { current: () => s.live, get ownerName() { return s.ownerName; }, check: stage => { s.check = stage; },
    safe: raw => raw?.startsWith("https://dms.licdn.com/") ? raw : null,
    asset: raw => raw && new URL(raw).pathname.split("/")[4], normalize: value => value };
  s.prepare = override => c.AkuLinkedInEmbedVideo.scopedRequest({ ...payload, ...override });
  s.run = (request = s.prepare(), end = deadline()) => request.recover(io, end);
  return s;
}

test("LinkedIn public lookup requires a new, targeted, managed background video job", () => {
  const s = scenario();
  assert.equal(s.prepare().owner, "linkedin:ugcpost:7422222222222222222");
  for (const patch of [
    { source: "x" }, { mode: "collect_visible" }, { targetUrl: url }, { targetUrl: payload.targetUrl + "?next=1" },
    { reason: "playback_error" }, { foregroundAuthorized: true }, { scrolls: 1 }, { acquisitionRound: 2 },
    { captureCollector: { version: 1, backend: "headless" } }, { captureLeaseId: "" }, { redelivery: true },
    { tabAcquisition: { ...payload.tabAcquisition, ownership: "existing" } },
    { tabAcquisition: { ...payload.tabAcquisition, recoveryCount: 1 } },
    { tabAcquisition: { ...payload.tabAcquisition, opened: false } },
    { videoTarget: null }, { videoTarget: { ...payload.videoTarget, generation: 2 } },
    { videoTarget: { ...payload.videoTarget, candidateRef: "known" } },
    { linkedInCoverFingerprint: undefined },
  ]) assert.equal(s.prepare(patch), null, JSON.stringify(patch));
  assert.equal(s.calls.length, 0);
});

test("the single public GET omits credentials and selects one rendition without aliasing the UGC post", async () => {
  const s = scenario();
  const request = s.prepare();
  const [block, duplicate] = await Promise.all([s.run(request), s.run(request)]);
  assert.equal(duplicate, null);
  assert.equal(s.calls.length, 1);
  const [{ address, options: { signal, ...options } }] = s.calls;
  assert.equal(address, endpoint);
  assert.deepEqual(options, { method: "GET", mode: "same-origin", credentials: "omit", cache: "no-store",
    referrerPolicy: "no-referrer", redirect: "error" });
  assert.equal(signal.aborted, true);
  assert.equal(block.permalink, url);
  assert.equal(block.platformId, "linkedin:activity:7411111111111111111");
  assert.equal(block.mediaRecovery.linkedInEmbedVideo.requestedPost, request.owner);
  assert.equal(block.media.length, 1);
  assert.equal(block.media[0].playbackUrl, mp4(720).src);
  assert.equal(JSON.stringify(block).includes(payload.linkedInCoverFingerprint), false);
  s.sources = [{ url: mp4(640).src, mimeType: "video/mp4" }];
  assert.equal((await s.run()).media[0].playbackUrl, mp4(640).src);
});

test("a plain profile byline must precede the post and agree with its pinned author and fingerprint", async () => {
  for (const href of ["https://www.linkedin.com/in/fixture/", "/company/fixture?trk=embed",
    "https://id.linkedin.com/school/fixture", "/showcase/caf%C3%A9/"]) {
    const s = Object.assign(scenario(), { unattributed: true, href, ownerName: fixture.author.normalize("NFD") });
    const block = await s.run();
    assert.equal(block?.media[0].playbackUrl, mp4(720).src, href);
    assert.equal(s.calls.length, 1);
    assert.equal(JSON.stringify(block).includes(href), false);
  }
});

test("plain links cannot supply a byline from unrelated people, content or non-profile URLs", async () => {
  for (const change of [
    { ownerName: "" }, { ownerName: "Other" }, { author: "Other", ownerName: "Other" },
    { position: 2 }, { excluded: true }, { duplicate: true }, { tagName: "SPAN" }, { label: "" },
    { text: fixture.body + " altered" }, { link: url.replace("74111", "74222") },
    ...["/feed/", "/in/", "/in/fixture/other", "/in/../in/fixture", "/in/user%2Fother", "/in/%ZZ",
      "/in/fixture#bio", "http://www.linkedin.com/in/fixture", "//www.linkedin.com/in/fixture",
      "https://www.linkedin.com.evil.invalid/in/fixture", "https://example.invalid@www.linkedin.com/in/fixture",
      "https://linkedin.com:8443/in/fixture", "javascript:alert(1)"].map(href => ({ href })),
  ]) {
    const s = Object.assign(scenario(), { unattributed: true, href: "/in/fixture", ownerName: fixture.author }, change);
    assert.equal(await s.run(), null, JSON.stringify(change));
    assert.equal(s.calls.length, 1);
  }
});

test("failed Embed checks report only the failing stage", async () => {
  for (const [change, stage] of [[{ status: 403 }, "response"], [{ login: true }, "response"],
    [{ multiple: true }, "structure"], [{ meta: "" }, "activity"], [{ sources: [] }, "player"],
    [{ unattributed: true }, "content"]]) {
    const s = Object.assign(scenario(), change);
    assert.equal(await s.run(), null);
    assert.equal(s.check, stage);
  }
});

test("ambiguous or mismatched Embed evidence cannot supply a stream", async () => {
  const other = url.replace("74111", "74222");
  for (const patch of [
    { login: true }, { reshare: true }, { multiple: true }, { owner: "urn:li:activity:12345" },
    { meta: other }, { link: other }, { author: "Other" }, { text: fixture.body + "!" },
    { secondBody: true }, { unattributed: true },
    { poster: playlist.replace("Example", "example") + "thumbnail/0/other" }, { extra: mp4(640).src },
    { sources: [mp4(640), mp4(640)] }, { sources: [mp4(640), mp4(720), mp4(1080)] },
    { sources: [mp4(720), { ...mp4(640), src: mp4(640).src.replace("Example", "example") }] },
    { sources: [{ ...mp4(720), type: "video/webm" }] }, { sources: [mp4(9900)] },
    { sources: [{ ...mp4(720), url: mp4(640).src }] }, { sources: [] },
  ]) {
    const s = Object.assign(scenario(), patch);
    assert.equal(await s.run(), null, Object.keys(patch)[0]);
    assert.equal(s.calls.length, 1);
  }
});

test("failed responses, cancellation, expired budgets and changed documents fail closed", async () => {
  for (const patch of [{ redirected: true }, { returned: url }, { status: 302 }, { type: "application/json" },
    { html: "x".repeat(2_000_001) }]) {
    const s = Object.assign(scenario(), patch);
    const request = s.prepare();
    assert.equal(await s.run(request), null);
    assert.equal(await s.run(request), null);
    assert.equal(s.calls.length, 1);
  }
  const s = scenario();
  assert.equal(await s.run(s.prepare({ signal: AbortSignal.abort() })), null);
  assert.equal(await s.run(s.prepare(), Date.now() - 1), null);
  assert.equal(s.calls.length, 0);
  s.onRequest = () => { s.live = false; };
  assert.equal(await s.run(), null);
  assert.equal(s.calls.length, 1);
});

test("a lost content reply marks re-injection as a redelivery and the adapter refuses another GET", async () => {
  const worker = read("service-worker.js");
  const sent = [];
  const c = vm.createContext({ SOURCE_SCRIPT_FILES: [], chrome: { scripting: { executeScript: async () => {} },
    tabs: { sendMessage: async (_, msg) => {
      sent.push(msg.payload);
      if (sent.length === 1) throw Error("lost reply");
      return { ok: true };
    } } } });
  vm.runInContext(worker.slice(worker.indexOf("async function collectFromTab("),
    worker.indexOf("async function collectFromTabWithDeadline(")), c);
  await c.collectFromTab(1, payload);
  assert.equal(sent.length, 2);
  const s = scenario();
  assert.ok(s.prepare(sent[0]));
  assert.equal(s.prepare(sent[1]), null);
});
