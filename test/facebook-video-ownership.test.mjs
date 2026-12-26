import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registeredScriptsForSources } from "../source-access-policy.js";
import { resolveFacebookStructuredMediaInMainWorld } from "../facebook-main-world-media-resolver.js";

const chromePath = process.env.AKU_OFFLINE_CHROME;
const root = fileURLToPath(new URL("../", import.meta.url));

async function exercise(scripts, resolve, matching) {
  const location = new URL("https://www.facebook.com/");
  const window = { location, innerWidth, innerHeight, scrollX: 0, scrollY: 0 };
  window.top = window;
  const chrome = { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: false }) } };
  for (const code of scripts) new Function("window", "location", "chrome", code)(window, location, chrome);
  const adapter = globalThis.AkuSourceAdapters.get("facebook");
  const cache = adapter.structuredMediaEvidence.runtime();
  const main = document.querySelector("main");
  const cdn = "https://video.example.fbcdn.net/";
  const video = id => ({ __typename: "Video", id, width: 640, height: 360,
    first_frame_thumbnail: cdn + id + ".jpg", browser_native_hd_url: cdn + id + ".mp4" });
  const seed = data => {
    document.querySelector("[data-sjs]").textContent = JSON.stringify(data);
    cache.ingestStructured(resolve());
  };
  const attachment = (post_id, id) => ({ post_id, attachments: [{ media: video(id) }] });
  seed([video("222222"), video("333333"), attachment("444444", "555555")]);
  const link = id => '<a href="/owner/videos/' + id + '/">Other video</a>';
  const poster = '<video width="400" height="200" poster="' + cdn + 'preview.jpg"></video>';
  const posterFor = id => matching ? poster.replace("preview.jpg", id + ".jpg") : poster;
  const card = (id, extra, before = "", kind = "posts") => '<div role="article"><button aria-label="Actions for this post by Alice"></button>' +
    before + '<a href="/owner/' + kind + '/' + id + '/"><time datetime="2026-10-01T12:00:00Z">1h</time></a>' +
    '<div data-ad-preview="message">This post has independently useful authored text.</div>' + extra + '</div>';
  const capture = async (html, retries = 1) => {
    main.innerHTML = html;
    return window.fixture.captureVisibleSnapshot("facebook", { maxBlocksPerSnapshot: 5, maxBlockCharacters: 4000,
      qualityRetryBudget: retries, qualityRetrySettleMs: 100 }, window, Date.now() + 3000, "quiet", cache);
  };
  const summary = s => s.blocks.map(b => ({ id: b.platformId, permalink: b.permalink, text: b.text, key: b.captureQuality.candidateKey,
    pairs: b.media.map(m => [m.posterUrl || m.url, m.playbackUrl || null]),
    playback: b.media.map(m => m.playbackUrl).filter(Boolean), outcome: b.mediaRecovery.outcome,
    limitation: b.mediaRecovery.limitation, verdict: b.captureQuality.verdict,
    issues: b.captureQuality.issues.map(i => i.code), report: s.qualityReports.includes(b.captureQuality) }));
  const result = {};
  result.foreign = summary(await capture(card("111111", poster + link("222222"))));
  result.foreignLookup = adapter.mediaAcquisition.extractStructuredCandidates(main.firstElementChild).length;
  result.reversed = summary(await capture(card("111111", poster, link("222222"))));
  result.nested = summary(await capture(card("111111", poster + '<section role="article">' +
    link("222222") + '<video width="320" height="180" src="' + cdn + '222222.mp4" poster="' + cdn + '222222.jpg"></video></section>')));
  result.own = summary(await capture(card("333333", posterFor("333333") + link("222222")), 0));
  result.related = summary(await capture(card("444444", posterFor("555555"))));
  const pending = capture(card("999999", poster));
  setTimeout(() => { main.querySelector("a").href = "/owner/posts/333333/"; }, 25);
  result.recycled = summary(await pending);
  const late = await capture(card("666666", posterFor("888888")) + card("777777", poster), 0);
  main.replaceChildren();
  seed([attachment("666666", "888888")]);
  window.fixture.enrichSnapshots("facebook", [late], cache);
  result.deferred = summary(late);
  const other = '<a href="/other/posts/222222/">Other post</a>';
  seed([video("111111"), attachment("222222", "333333")]);
  result.videoFirst = summary(await capture(card("111111", posterFor("111111") + other, "", "videos"), 0));
  result.videoLast = summary(await capture(card("111111", posterFor("111111"), other, "videos"), 0));
  result.videoMissing = summary(await capture(card("121212", poster + other, "", "videos"), 0));
  const timedOther = '<a href="/other/posts/222222/"><time datetime="2026-09-01T12:00:00Z">2h</time></a>';
  result.videoNested = summary(await capture(card("111111", posterFor("111111") + '<blockquote>' + timedOther +
    '</blockquote><div data-ad-preview="message">' + timedOther + '</div>', "", "videos"), 0));
  return result;
}

test("Facebook Browser uses verified post ownership for video recovery",
  { skip: !chromePath && "Set AKU_OFFLINE_CHROME for isolated Browser DOM tests" }, async t => {
    const files = registeredScriptsForSources(["facebook"]).find(s => s.id === "aku-source-facebook-feed").js;
    const scripts = await Promise.all(files.map(async name => {
      const code = await readFile(join(root, name), "utf8");
      return name === "content-script.js" ? code.replace(/\}\)\(\);\s*$/,
        "window.fixture={captureVisibleSnapshot,enrichSnapshots};})();") : code;
    }));
    for (const matching of [false, true]) {
      const dir = join(root, "build", "facebook-video-ownership");
      await mkdir(dir, { recursive: true });
      const scratch = await mkdtemp(join(dir, "dom-"));
      const profile = join(scratch, "profile"), temp = join(scratch, "temp");
      await mkdir(temp);
      t.after(async () => {
        for (const path of [profile, temp]) await rm(path, { recursive: true, force: true, maxRetries: 3 });
      });
      const file = join(scratch, "fixture.html");
      const run = "(" + exercise.toString() + ")(" + JSON.stringify(scripts) + "," +
        resolveFacebookStructuredMediaInMainWorld.toString() + "," + matching + ").catch(e=>({error:e.stack})).then(r=>document.querySelector('pre').textContent=JSON.stringify(r))";
      await writeFile(file, '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' \'unsafe-eval\'">' +
        '<base href="https://www.facebook.com/"><main role="feed"></main><pre></pre><script type="application/json" data-sjs></script><script>' +
        run.replaceAll("</script", "<\\/script") + "</script>");
      const p = spawnSync(chromePath, ["--headless", "--dump-dom", "--virtual-time-budget=18000",
        "--disable-background-networking", "--disable-component-update", "--no-first-run", "--no-default-browser-check",
        "--host-resolver-rules=MAP * ~NOTFOUND", "--window-size=1200,1000", "--user-data-dir=" + profile, pathToFileURL(file).href],
      { encoding: "utf8", timeout: 30000, windowsHide: true, maxBuffer: 8*1024*1024, env: { ...process.env, TEMP: temp, TMP: temp } });
      assert.equal(p.status, 0, String(p.error ?? p.stderr).slice(-600));
      const encoded = p.stdout.match(/<pre>([\s\S]*?)<\/pre>/)?.[1];
      assert.ok(encoded, "Missing Browser report");
      const r = JSON.parse(encoded.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
      assert.ok(!r.error, r.error);
      await writeFile(join(scratch, "results.json"), JSON.stringify(r, null, 2));
      if (!matching) {
        // The old fixture used a generic DOM poster for every asset. Preserve
        // both pieces of evidence without presenting that poster as resolved.
        for (const [name, id] of Object.entries({
          videoFirst: "111111", videoLast: "111111", videoNested: "111111",
          own: "333333", related: "555555", deferred: "888888",
        })) {
          await t.test(name + " keeps an unmatched poster separate from owned playback", () => {
            const [block] = r[name];
            const cdn = "https://video.example.fbcdn.net/";
            assert.deepEqual(block.pairs, [[cdn + id + ".jpg", cdn + id + ".mp4"], [cdn + "preview.jpg", null]]);
            assert.equal(block.outcome, "unresolved");
            assert.equal(block.limitation, "video_stream_not_resolved");
            assert.equal(block.verdict, "usable_degraded");
            assert.equal(block.report, true);
            assert.match(block.text, /independently useful/);
            if (name === "deferred") assert.deepEqual(r.deferred[1].playback, []);
          });
        }
        continue;
      }
      await t.test("foreign links cannot select a cache entry", () => assert.equal(r.foreignLookup, 0));
      await t.test("retry drops a card recycled for another owner", () => assert.deepEqual(r.recycled, []));
      for (const name of ["videoFirst", "videoLast", "videoNested"]) {
        await t.test(name + " keeps the timestamp video instead of another post's attachment", () => {
          const [block] = r[name];
          assert.equal(block.id, "facebook:post:111111");
          assert.equal(block.key, block.id);
          assert.equal(block.permalink, "https://www.facebook.com/owner/videos/111111/");
          assert.deepEqual(block.playback, ["https://video.example.fbcdn.net/111111.mp4"]);
          assert.equal(block.outcome, "recovered");
          assert.equal(block.verdict, "complete");
        });
      }
      await t.test("missing timestamp video never falls back to another post's attachment", () => {
        const [block] = r.videoMissing;
        assert.equal(block.id, "facebook:post:121212");
        assert.deepEqual(block.playback, []);
        assert.match(block.text, /independently useful/);
        assert.equal(block.outcome, "unresolved");
        assert.equal(block.limitation, "video_stream_not_resolved");
      });
      for (const name of ["foreign", "reversed", "nested"]) await t.test(name + " cannot supply playback", () => {
        const [block] = r[name];
        assert.equal(block.id, "facebook:post:111111");
        assert.equal(block.key, block.id);
        assert.deepEqual(block.playback, []);
        assert.match(block.text, /independently useful/);
        assert.equal(block.verdict, "usable_degraded");
        assert.equal(block.outcome, "unresolved");
        assert.equal(block.limitation, "video_stream_not_resolved");
      });
      for (const [name, id] of [["own","333333"], ["related","555555"], ["deferred","888888"]]) {
        await t.test(name + " resolves the correct video", () => {
          const [block] = r[name];
          assert.deepEqual(block.playback, ["https://video.example.fbcdn.net/" + id + ".mp4"]);
          assert.equal(block.verdict, "complete");
          assert.equal(block.report, true);
          assert.equal(block.outcome, "recovered");
          if (name === "deferred") assert.deepEqual(r.deferred[1].playback, []);
        });
      }
    }
  });
