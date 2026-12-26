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
