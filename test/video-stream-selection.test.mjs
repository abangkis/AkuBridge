import { test } from "node:test";
import assert from "node:assert/strict";
import { createVideoProbe, samples } from "./video-source-sample.mjs";

test("X tries matching child sources after an unsupported or foreign current source", () => {
  const probe = createVideoProbe("x");
  const [, stream] = samples.x;
  const foreign = stream.replace("12345", "99999");
  const master = stream.replace("vid/fixture.mp4", "pl/master.m3u8");
  for (const currentSrc of ["https://invalid.test/video", foreign, master]) {
    const [v] = probe({ currentSrc, tracks: [foreign, master, stream] });
    assert.equal(v.playbackUrl, stream);
    assert.deepEqual([...v.playbackAlternatives], [master]);
  }
  assert.equal(probe({ currentSrc: foreign, tracks: [master] })[0].playbackUrl, master);
  assert.equal(probe({ currentSrc: foreign, tracks: [foreign] })[0].playbackUrl, null);
  assert.equal(probe({ currentSrc: foreign, tracks: [master.replace("12345", "99999")] })[0].playbackUrl, null);
  assert.equal(probe({ currentSrc: "https://invalid.test/video", poster: "https://pbs.twimg.com/media/a.jpg", tracks: [stream] })[0].playbackUrl, null);
  assert.equal(probe({ currentSrc: foreign, tracks: [...Array(128).fill(foreign), stream] })[0].playbackUrl, null);
});

test("Instagram checks only sources of this player and rejects ambiguous fallbacks", () => {
  const probe = createVideoProbe("instagram");
  const [, stream] = samples.instagram;
  const blob = "blob:https://www.instagram.com/local";
  const invalid = ["https://unsupported.invalid/first.mp4", "https://s.fbcdn.net/image.jpg",
    "https://s.fbcdn.net:8443/video.mp4", "https://user@s.fbcdn.net/video.mp4"];
  for (const currentSrc of [blob, ...invalid]) {
    assert.equal(probe({ currentSrc, tracks: [...invalid, stream] })[0].playbackUrl, stream);
    assert.equal(probe({ currentSrc, tracks: invalid })[0].playbackUrl, null);
  }
  assert.equal(probe({ currentSrc: blob, tracks: [stream, stream + "?other"] })[0].playbackUrl, null);
  assert.equal(probe({ currentSrc: blob, tracks: [...Array(16).fill(""), stream] })[0].playbackUrl, null);
  assert.equal(probe({ currentSrc: stream, tracks: ["https://s.fbcdn.net/other.mp4"] })[0].playbackUrl, stream);
});
