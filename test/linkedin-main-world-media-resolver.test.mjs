import test from "node:test";
import assert from "node:assert/strict";
import { resolveLinkedInStructuredMediaInMainWorld } from "../linkedin-main-world-media-resolver.js";

test("LinkedIn MAIN-world resolver pairs progressive Video.js evidence with its activity", () => {
  const fixture = linkedInPlayerFixture({
    candidateUrn: "urn:li:activity:7490315383795568640",
    playbackUrl: "https://dms.licdn.com/playlist/D5605AQExample/mp4-720p-30fp-crf28/0/1784540717793?e=1786935600&v=beta&t=signed",
    posterUrl: "https://media.licdn.com/dms/image/v2/D5605AQExample/videocover-low/B56Example/0/1784540717793?e=1786935600&v=beta&t=signed",
  });

  const result = resolveLinkedInStructuredMediaInMainWorld(fixture.request);

  assert.equal(result.resolverVersion, "linkedin-main-world-video-v1");
  assert.deepEqual(result.candidates, [{
    candidateId: "linkedin:activity:7490315383795568640",
    media: [{
      kind: "video",
      url: fixture.posterUrl,
      posterUrl: fixture.posterUrl,
      playbackUrl: fixture.playbackUrl,
      playbackMode: "inline",
      width: 1280,
      height: 720,
      provenance: "linkedin_main_world_player",
    }],
  }]);
  assert.equal(JSON.stringify(result).includes("private post text"), false);
});

test("LinkedIn resolver filters requested activities and rejects adaptive or foreign sources", () => {
  const fixture = linkedInPlayerFixture({
    candidateUrn: "urn:li:share:7490315383795568641",
    playbackUrl: "https://dms.licdn.com/playlist/D5605AQExample/master.m3u8?e=1786935600",
    posterUrl: "https://attacker.example/poster.jpg",
  });
  fixture.player.foreign = "https://attacker.example/mp4-720p-30fp/video.mp4";

  const result = resolveLinkedInStructuredMediaInMainWorld({
    ...fixture.request,
    candidateIds: ["linkedin:share:7490315383795568641"],
  });

  assert.deepEqual(result.candidates, []);
  assert.equal(result.diagnostics.rejectedAdaptiveURLCount, 1);
  assert.equal(JSON.stringify(result).includes("attacker.example"), false);
});

test("LinkedIn resolver leaves the exact player unbound until the adapter verifies its owner", () => {
  const fixture = linkedInPlayerFixture({
    candidateUrn: null,
    playbackUrl: "https://dms.licdn.com/playlist/D5605AQExample/mp4-1080p-30fp-crf28/0/1784540717793?e=1786935600&v=beta&t=signed",
    posterUrl: "https://dms.licdn.com/playlist/vid/v2/D5605AQExample/thumbnail-low/B56Example/0/1784540717793?e=1786935600&v=beta&t=signed",
  });
  const assigned = resolveLinkedInStructuredMediaInMainWorld({
    ...fixture.request,
    candidateIds: ["linkedin:activity:7490315383795568642"],
    playerIds: ["linked-in-player-1"],
  });
  const unassigned = resolveLinkedInStructuredMediaInMainWorld({
    ...fixture.request,
    candidateIds: ["linkedin:activity:7490315383795568642"],
    playerIds: ["another-player"],
  });

  assert.deepEqual(assigned.candidates, []);
  assert.equal(assigned.unboundMedia.playbackUrl, fixture.playbackUrl);
  assert.equal(assigned.diagnostics.assignedCandidateCount, 0);
  assert.equal(unassigned.unboundMedia, undefined);
  assert.deepEqual(unassigned.candidates, []);
});

test("LinkedIn resolver accepts dimensioned thumbnail posters even at its traversal ceiling", () => {
  const candidateId = "linkedin:ugcpost:7514519298036576256";
  for (const suffix of ["thumbnail", "thumbnail-low", "thumbnail-shrink_720_1280"]) {
    const fixture = linkedInPlayerFixture({
      candidateUrn: "urn:li:ugcPost:7514519298036576256",
      playbackUrl: "https://dms.licdn.com/playlist/vid/v2/fixture/mp4-720p-30fp/0/video",
      posterUrl: `https://dms.licdn.com/playlist/vid/v2/fixture/${suffix}/0/frame`,
    });
    fixture.player.noise = Array.from({ length: 100 }, () =>
      Array.from({ length: 100 }, () => ({ unrelated: true })));
    const result = resolveLinkedInStructuredMediaInMainWorld({
      ...fixture.request, candidateIds: [candidateId], maxCandidates: 1, maxTraversalNodes: 3000,
    });
    assert.equal(result.diagnostics.traversedNodeCount, 3000, suffix);
    assert.equal(result.candidates.length, 1, suffix);
    assert.equal(result.candidates[0].candidateId, candidateId);
    assert.equal(result.candidates[0].media[0].posterUrl, fixture.posterUrl);
    assert.equal(result.candidates[0].media[0].playbackUrl, fixture.playbackUrl);
    const foreign = resolveLinkedInStructuredMediaInMainWorld({
      ...fixture.request, candidateIds: ["linkedin:ugcpost:9999999999"],
    });
    assert.deepEqual(foreign.candidates, [], suffix);
  }
});

test("LinkedIn dimensioned poster acceptance keeps host, transport and thumbnail path restrictions", () => {
  const path = "/playlist/vid/v2/fixture/thumbnail-shrink_720_1280/0/frame";
  const invalidPosters = [
    `https://attacker.example${path}`,
    `https://dms.licdn.com.attacker.example${path}`,
    `http://dms.licdn.com${path}`,
    `https://user@dms.licdn.com${path}`,
    `https://dms.licdn.com:444${path}`,
    "https://dms.licdn.com/other/thumbnail-shrink_720_1280/0/frame",
    "https://dms.licdn.com/playlist/vid/v2/fixture/mp4-720p-30fp/0/video",
    "https://dms.licdn.com/playlist/vid/v2/fixture/thumbnail-shrink_720_1280_extra/0/frame",
  ];
  for (const posterUrl of invalidPosters) {
    const fixture = linkedInPlayerFixture({
      candidateUrn: "urn:li:ugcPost:7514519298036576256",
      playbackUrl: "https://dms.licdn.com/playlist/vid/v2/fixture/mp4-720p-30fp/0/video", posterUrl,
    });
    assert.deepEqual(resolveLinkedInStructuredMediaInMainWorld(fixture.request).candidates, [], posterUrl);
  }
});

test("LinkedIn resolver does not treat a playlist MP4 as a poster", () => {
  const fixture = linkedInPlayerFixture({
    candidateUrn: "urn:li:activity:7490315383795568643",
    playbackUrl: "https://dms.licdn.com/playlist/vid/v2/D5605AQExample/mp4-720p-30fp-crf28/0/1784540717793",
    posterUrl: "https://dms.licdn.com/playlist/vid/v2/D5605AQExample/mp4-360p-30fp-crf28/0/1784540717793",
  });

  const result = resolveLinkedInStructuredMediaInMainWorld(fixture.request);

  assert.deepEqual(result.candidates, []);
});

function linkedInPlayerFixture({ candidateUrn, playbackUrl, posterUrl }) {
  const video = {
    videoWidth: 1280,
    videoHeight: 720,
    getBoundingClientRect: () => ({ width: 550, height: 309 }),
  };
  const container = {
    getAttribute: () => null,
    querySelectorAll: () => [],
  };
  const root = {
    id: "linked-in-player-1",
    matches: (selector) => selector === "[data-vjs-player]",
    closest: () => container,
    querySelector: (selector) => selector === "video" ? video : null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 550, height: 309 }),
    parentElement: null,
  };
  const player = {
    currentSources: () => [{ src: playbackUrl, type: "video/mp4" }],
    trackingState: {
      contextUrns: candidateUrn ? [candidateUrn] : [],
      assetUrn: "urn:li:video:7490315383795568999",
      privateText: "private post text",
    },
    presentation: { posterUrl },
  };
  const document = {
    querySelectorAll(selector) {
      return selector === "[data-vjs-player]" ? [root] : [];
    },
  };
  return {
    player,
    playbackUrl,
    posterUrl,
    request: {
      document,
      videojs: { getPlayer: (id) => id === root.id ? player : null },
      maxTraversalNodes: 500,
    },
  };
}

const stream = (key, height) => "https://dms.licdn.com/playlist/vid/v2/" + key + "/mp4-" + height + "p/0/video";
const poster = key => "https://dms.licdn.com/playlist/vid/v2/" + key + "/thumbnail-low/0/frame";
test("two visible LinkedIn posts keep separate players regardless of DOM order", () => {
  const posts = ["123456789", "987654321"].map((id, i) => {
    const key = i ? "B" : "A";
    const f = linkedInPlayerFixture({ candidateUrn: "urn:li:activity:" + id,
      playbackUrl: stream(key, 360), posterUrl: poster(key) });
    const root = f.request.document.querySelectorAll("[data-vjs-player]")[0];
    root.id = "player-" + id;
    return { root, id: "linkedin:activity:" + id, player: f.player, key };
  });
  for (const order of [posts, [...posts].reverse()]) {
    const request = {
      document: { querySelectorAll: s => s === "[data-vjs-player]" ? order.map(x => x.root) : [] },
      videojs: { getPlayer: id => posts.find(p => p.root.id === id)?.player },
    };
    const all = resolveLinkedInStructuredMediaInMainWorld(request).candidates;
    assert.equal(all.length, 2);
    for (const p of posts) {
      const result = player => resolveLinkedInStructuredMediaInMainWorld({
        ...request, playerIds: [player.root.id], candidateIds: [p.id],
      });
      assert.equal(all.find(c => c.candidateId === p.id).media[0].playbackUrl, stream(p.key, 360));
      assert.equal(result(p).candidates[0].media[0].playbackUrl, stream(p.key, 360));
      const other = result(posts.find(x => x !== p));
      assert.equal(other.candidates.length, 0);
      assert.ok(!other.unboundMedia);
    }
  }
});

function scanFixture(scoped, extra, mutate) {
  const f = linkedInPlayerFixture({ candidateUrn: "urn:li:activity:123456789",
    playbackUrl: stream("A", 360), posterUrl: poster("A") });
  if (extra) f.player.extra = extra;
  const root = f.request.document.querySelectorAll("[data-vjs-player]")[0];
  mutate?.(f, root);
  return resolveLinkedInStructuredMediaInMainWorld({ ...f.request, ...(scoped ?
    { playerIds: [root.id], candidateIds: ["linkedin:activity:123456789"] } : {}) });
}

for (const scoped of [false, true]) {
  test("validate the asset before ranking renditions, scoped=" + scoped, () => {
    assert.equal(scanFixture(scoped, stream("B", 1080)).candidates.length, 0);
    assert.equal(scanFixture(scoped, stream("A", 1080)).candidates[0].media[0].playbackUrl, stream("A", 1080));
    assert.equal(scanFixture(scoped, null, f => { f.player.presentation.posterUrl = poster("B"); }).candidates.length, 0);
  });
  test("duplicate players cannot identify one post, scoped=" + scoped, () => {
    const r = scanFixture(scoped, null, (f, root) => {
      const roots = [root, { ...root }];
      f.request.document.querySelectorAll = () => roots;
    });
    assert.equal(r.candidates.length, 0);
  });
  test("nested links and unrelated metadata cannot supply primary identity, scoped=" + scoped, () => {
    for (const marker of ["comment", "repost", "recommend", "aside"]) {
      const r = scanFixture(scoped, null, (f, root) => {
        f.player.trackingState.contextUrns = [];
        f.player.noise = "unrelated urn:li:activity:123456789";
        const nested = { href: "https://www.linkedin.com/feed/update/urn:li:activity:123456789/",
          closest: selector => selector.includes(marker) ? {} : null };
        root.closest = () => ({ querySelectorAll: () => [nested] });
      });
      assert.equal(r.candidates.length, 0);
    }
  });
}

test("side panels, quoted and comment players are excluded even with a tracking ID", () => {
  for (const marker of ["aside", "repost", "comment", "recommend"]) {
    const result = scanFixture(false, null, (_, root) => {
      root.closest = selector => selector.includes(marker) ? { matches: () => true } : null;
    });
    assert.equal(result.candidates.length, 0);
  }
});

test("page scan keeps only bounded reasons when no stream is accepted", () => {
  for (const reason of ["traversal_limit","stream_empty","unsupported_stream","player_not_ready","asset_conflict"]) {
    const result = scanFixture(false, reason === "asset_conflict" ? stream("B", 720) : null, (f) => {
      if (reason === "player_not_ready") f.request.videojs = {};
      if (reason !== "asset_conflict") f.player.currentSources = () => reason === "unsupported_stream"
        ? [{ src: "https://example.org/private.m3u8?token=secret" }] : [];
      if (reason === "traversal_limit") f.player.noise = Array.from({ length: 64 }, () =>
        Array.from({ length: 64 }, () => ({})));
    });
    assert.equal(result.diagnostics.firstRejection, reason);
    assert.equal(result.diagnostics.path, "page");
    assert.doesNotMatch(JSON.stringify(result.diagnostics), /secret|private|123456789|https|urn:li/);
  }
});
