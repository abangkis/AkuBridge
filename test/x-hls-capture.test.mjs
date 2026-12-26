import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { windowedMediaFixture } from "./windowed-media-fixture.mjs";

const asset = "2119481355943948288";
const quoteAsset = "2119471570100113408";
const poster = `https://pbs.twimg.com/amplify_video_thumb/${asset}/img/fixture.jpg`;
const stream = `https://video.twimg.com/amplify_video/${asset}/`;
const playlist = stream + "pl/fixture.m3u8?tag=12";
const quotePlaylist = `https://video.twimg.com/amplify_video/${quoteAsset}/pl/fixture.m3u8`;

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");

test("DOM and structured X poster variants retain one owned stream per asset", () => {
  const { processor } = fixture([]);
  for (const family of ["amplify_video", "ext_tw_video", "tweet_video"]) {
    const base = family === "tweet_video" ? "tweet_video_thumb/Ab-_9" : family + "_thumb/" + asset + "/img/fixture";
    const url = "https://pbs.twimg.com/" + base;
    const dom = { kind: "video", url: url + "?format=jpg&name=medium", width: 518, height: 310 };
    const mp4 = family === "tweet_video" ? "https://video.twimg.com/tweet_video/Ab-_9.mp4"
      : stream.replace("amplify_video", family) + "vid/file.mp4";
    const api = { ...dom, url: url + ".jpg", playbackUrl: mp4 };
    for (const [a, b] of [[[dom], [api]], [[api], [dom]], [[dom, api], []], [[api, dom], []]]) {
      const { media } = processor.process("x", a, b);
      assert.equal(media.length, 1);
      assert.equal(media[0].playbackUrl, mp4);
    }
  }
});

function fixture(resources, directPlayback = "blob:https://x.com/fixture") {
  const adapter = {
    mediaHosts: ["pbs.twimg.com", "video.twimg.com"],
    mediaRendering: { trustedVideo: true },
  };
  const context = vm.createContext({
    URL,
    performance: { getEntriesByType: type => type === "resource" ? resources : [] },
    AkuSourceAdapters: { get: () => adapter },
  });
  for (const file of ["bounded-capture-policy.js", "media-post-processor.js"]) {
    vm.runInContext(read(file), context);
  }
  const findMedia = windowedMediaFixture(context);
  const video = (posterURL, currentSrc) => ({
    poster: posterURL,
    currentSrc,
    getAttribute: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
  });
  const primary = video(poster, directPlayback);
  const quoted = video(poster.replace(asset, quoteAsset), "blob:https://x.com/quote");
  const article = { querySelectorAll: selector => selector === "video" ? [primary, quoted] : [] };
  const media = findMedia(article, "x", { excludeRoot: { contains: node => node === quoted } });
  return { media, processor: context.AkuMediaPostProcessor };
}

test("Ananth-shaped X article captures the observed master playlist for its video asset", () => {
  const { media } = fixture([
    { name: playlist, responseStatus: 0 },
    { name: quotePlaylist },
    { name: stream + "pl/avc1/640x360/variant.m3u8" },
    { name: stream + "vid/avc1/init.mp4" },
    { name: stream + "pl/failed.m3u8", responseStatus: 403 },
  ]);
  assert.equal(media.length, 1);
  assert.equal(media[0].posterUrl, poster);
  assert.equal(media[0].playbackUrl, playlist);
  assert.equal(media[0].playbackMode, "inline");
  assert.equal(JSON.parse(JSON.stringify(media))[0].playbackUrl, playlist);
});

test("X retains the poster if only foreign, failed, or nested playlists were observed", () => {
  const { media } = fixture([
    { name: quotePlaylist },
    { name: stream + "pl/avc1/640x360/variant.m3u8" },
    { name: stream + "pl/not%2fmaster.m3u8" },
    { name: stream + "pl/denied.m3u8", responseStatus: 403 },
  ]);
  assert.equal(media.length, 1);
  assert.equal(media[0].playbackMode, "native");
  assert.equal(media[0].playbackUrl, null);
});

test("progressive X playback outranks HLS from either DOM or structured evidence", () => {
  const mp4 = stream + "vid/640x360/fixture.mp4";
  const { media: hlsMedia, processor } = fixture([{ name: playlist }]);
  const { media: mp4Media } = fixture([{ name: playlist }], mp4);
  assert.equal(mp4Media[0].playbackUrl, mp4);
  assert.equal(processor.process("x", hlsMedia, mp4Media).media[0].playbackUrl, mp4);
  assert.equal(processor.process("x", mp4Media, hlsMedia).media[0].playbackUrl, mp4);

  const alternatePoster = poster.replace(".jpg", ".webp") + "?format=webp";
  const hlsWithAlternatePoster = [{ ...hlsMedia[0], url: alternatePoster, posterUrl: alternatePoster }];
  const merged = processor.process("x", mp4Media, hlsWithAlternatePoster).media;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].posterUrl, poster);
  assert.equal(merged[0].playbackUrl, mp4);
});

test("an owned X HLS playlist only enriches a DOM video with the same asset", () => {
  const { media, processor } = fixture([]);
  const otherPoster = poster.replace(asset, quoteAsset);
  const other = { ...media[0], url: otherPoster, posterUrl: otherPoster, playbackUrl: quotePlaylist, playbackMode: "inline" };
  const merged = processor.process("x", media, [other]);
  assert.equal(merged.enrichedCount, 0);
  assert.equal(merged.media.length, 2);
  assert.equal(merged.media.find(entry => entry.posterUrl === poster).playbackUrl, null);
});

test("foreign progressive URL cannot supply the owning poster in DOM or deferred evidence", () => {
  const wrong=stream.replace(asset,quoteAsset)+"vid/a.mp4";
  const {media,processor}=fixture([],wrong);
  assert.equal(media[0].playbackMode,"native");
  assert.equal(media[0].playbackUrl,null);
  const block={media,mediaRecovery:{expectedKinds:["video"]}};
  const update=url=>processor.processSnapshots("x",[{blocks:[block]}],()=>[{...media[0],playbackUrl:url,playbackMode:"inline"}]);
  update(wrong);
  assert.equal(block.media[0].playbackUrl,null);
  assert.equal(block.mediaRecovery.limitation,"video_stream_not_resolved");
  assert.equal(fixture([{name:playlist}],wrong).media[0].playbackUrl,playlist);
  update(stream+"vid/a.mp4");
  assert.equal(block.media[0].playbackUrl,stream+"vid/a.mp4");
});

test("one bounded, matching master survives MP4 deduplication and deferred enrichment", () => {
  const mp4=stream+"vid/a.mp4";
  const {media:[p],processor}=fixture([],mp4);
  const {media:[h]}=fixture([{name:playlist}]);
  for (const [a,b] of [[p,h],[h,p]]) {
    const merged=processor.process("x",[a,b],[]).media;
    assert.equal(merged.length,1);
    assert.equal(merged[0].playbackUrl,mp4);
    assert.deepEqual(Array.from(merged[0].playbackAlternatives),[playlist]);
    const block={media:[a]};
    for(let i=0;i<2;i++) processor.processSnapshots("x",[{blocks:[block]}],()=>[b]);
    assert.equal(block.media.length,1);
    assert.deepEqual(Array.from(block.media[0].playbackAlternatives),[playlist]);
  }
  for (const rejected of [quotePlaylist,playlist+"a".repeat(2048),playlist.replace(".m3u8",".ts")]) {
    assert.equal(processor.process("x",[{...p, playbackAlternatives:[rejected,playlist]}],[]).media[0].playbackAlternatives,undefined);
  }
  const many={...p,playbackAlternatives:Array(50).fill(playlist)};
  assert.equal(processor.process("x",[many],[]).media[0].playbackAlternatives.length,1);
});
