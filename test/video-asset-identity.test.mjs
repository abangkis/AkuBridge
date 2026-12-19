import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { resolveInstagramStructuredMediaInMainWorld } from "../instagram-main-world-media-resolver.js";
import { resolveInstagramStructuredFeedInMainWorld } from "../instagram-main-world-feed-resolver.js";

function video(pk) {
  return { pk, image_versions2: { candidates: [{ width: 800, height: 600, url: "https://s.fbcdn.net/shared.jpg" }] },
    video_versions: [{ width: 800, height: 600, url: "https://s.fbcdn.net/" + pk + ".mp4" }] };
}

function capture(overrides = {}) {
  const item = { ...video("12345678901234567890"), code: "Ab_C", product_type: "clips",
    user: { pk: "123", username: "video.account" }, ...overrides };
  const ctx = vm.createContext({ URL, document: { querySelectorAll: () => [{ textContent: JSON.stringify({ items: [item] }) }] } });
  return [resolveInstagramStructuredFeedInMainWorld, resolveInstagramStructuredMediaInMainWorld]
    .map(fn => vm.runInContext("(" + fn.toString() + ")()", ctx).candidates[0].media);
}

test("both serialized Instagram resolvers bind a video to its exact owner, parent and child", () => {
  for (const values of capture()) {
    assert.equal(values[0].videoBinding, "ig1:Ab_C:123:12345678901234567890:12345678901234567890");
  }
  for (const values of capture({ carousel_media: [video("45"), video("46")] })) {
    assert.deepEqual(Array.from(values, v => v.videoBinding),
      ["ig1:Ab_C:123:12345678901234567890:45", "ig1:Ab_C:123:12345678901234567890:46"]);
  }
});

test("ambiguous or rounded IDs never grant a binding", () => {
  for (const override of [{ pk: 1e19 }, { id: "123_123" }, { id: "12345678901234567890_999" },
    { user: { username: "video.account" } }, { carousel_media: [video(null)] }]) {
    for (const values of capture(override)) assert.equal(values[0].videoBinding, undefined);
  }
});

test("media normalization keeps distinct child IDs even for a shared poster", () => {
  const ctx = vm.createContext({ URL, window: { location: { hostname: "www.instagram.com" } }, document: {} });
  for (const path of ["capture-primitives.js", "bounded-capture-policy.js", "source-adapter-runtime.js", "media-post-processor.js", "adapters/instagram-adapter.js"]) {
    vm.runInContext(fs.readFileSync(new URL("../" + path, import.meta.url), "utf8"), ctx);
  }
  const raw = capture({ carousel_media: [video("45"), video("46")] })[0];
  const normalize = values => ctx.AkuBoundedCapturePolicy.normalizeMediaCandidates("instagram", values);
  const runtime = ctx.AkuSourceAdapters.get("instagram").structuredMediaEvidence.runtime();
  runtime.ingestStructured([{ candidateId: "instagram:post:Ab_C", media: raw }]);
  const stored = runtime.lookup("instagram:p:Ab_C");
  const media = normalize(normalize(stored));
  assert.deepEqual(Array.from(media, m => m.videoBinding), Array.from(raw, m => m.videoBinding));
  const updated = Array.from(stored).reverse().map(m => ({ ...m,
    url: "https://s.fbcdn.net/new.jpg", posterUrl: "https://s.fbcdn.net/new.jpg",
    playbackUrl: m.playbackUrl + "?new",
  }));
  const merged = ctx.AkuMediaPostProcessor.process("instagram", media, updated).media;
  assert.deepEqual(Array.from(merged, m => [m.videoBinding, m.playbackUrl]),
    updated.map(m => [m.videoBinding, m.playbackUrl]));
  assert.equal(normalize([{ ...raw[0], videoBinding: "invalid" }])[0].videoBinding, undefined);
});
