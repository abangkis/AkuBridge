import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("source adapters register independently behind one contract", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  runScript(context, path.join("adapters", "linkedin-adapter.js"));
  runScript(context, path.join("adapters", "facebook-adapter.js"));
  runScript(context, path.join("adapters", "instagram-adapter.js"));

  assert.deepEqual(
    [...context.AkuSourceAdapters.capabilities()].map(({ source, version }) => ({ source, version })),
    [
      { source: "x", version: "x-dom-v26" },
      { source: "linkedin", version: "linkedin-dom-v26" },
      { source: "facebook", version: "facebook-dom-v19" },
      { source: "instagram", version: "instagram-dom-v9" },
    ],
  );
  assert.equal(
    context.AkuSourceAdapters.capabilities()[0].actions.includes("diagnose_readiness"),
    true,
  );
  assert.equal(
    context.AkuSourceAdapters.capabilities()[1].actions.includes("diagnose_readiness"),
    false,
  );
  assert.equal(context.AkuSourceAdapters.get("x").matchesPage(), true);
  assert.equal(context.AkuSourceAdapters.get("linkedin").matchesPage(), false);
  assert.equal(context.AkuSourceAdapters.get("x").qualityProfile, "social-post-v2");
  assert.equal(context.AkuSourceAdapters.capabilities()[0].qualityProfile, "social-post-v2");
  assert.equal(
    context.AkuSourceAdapters.capabilities()[0].mediaAcquisitionVersion,
    "x-media-acquisition-v2",
  );
  assert.equal(context.AkuSourceAdapters.capabilities()[0].scrollStepMultiplier, 1);
  assert.equal(context.AkuSourceAdapters.capabilities()[2].scrollStepMultiplier, 2);
  assert.equal(context.AkuSourceAdapters.capabilities()[0].scrollStrategy, "viewport");
  assert.equal(context.AkuSourceAdapters.capabilities()[2].scrollStrategy, "next_candidate");
  assert.equal(context.AkuSourceAdapters.capabilities()[0].contentFamily, "feed_post");
  assert.deepEqual(
    [...context.AkuSourceAdapters.capabilities()[2].evidenceModalities],
    ["text", "image", "video", "attachment", "quoted_post"],
  );
});

test("X canonicalizes native post action routes to the base post", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  const canonicalize = context.AkuSourceAdapters.get("x").canonicalizePermalink;

  assert.equal(canonicalize("https://x.com/author/status/123/analytics?ref=feed#detail"), "https://x.com/author/status/123");
  assert.equal(canonicalize("https://x.com/author/status/123/photo/1"), "https://x.com/author/status/123");
  assert.equal(canonicalize("https://example.com/author/status/123/analytics"), null);
  assert.equal(canonicalize("https://x.com:443/author/status/123"), null);
  assert.equal(canonicalize("http://x.com/author/status/123"), null);
  assert.equal(canonicalize("https://x.com/home"), null);
});

test("generic readiness distinguishes Instagram's unverified shell from X hydration recovery", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  runScript(context, path.join("adapters", "instagram-adapter.js"));

  for (const source of ["x", "instagram"]) {
    const assessment = context.AkuSourceAdapters.assessReadiness(source, {
      state: "selector_mismatch",
      feedRootPresent: true,
      documentReadyState: "complete",
      selectorCandidateCount: 0,
      structuralCandidateCount: 0,
    });
    assert.equal(assessment.state, "selector_mismatch");
    assert.equal(assessment.diagnosis, source === "instagram" ? "feed_state_unverified" : "feed_shell_unhydrated");
    assert.deepEqual(JSON.parse(JSON.stringify(assessment.recovery)), source === "instagram" ? null : {
      action: "recreate_managed_surface",
      reason: "feed_shell_unhydrated",
      maxAttempts: 1,
    });
  }

  const hydrating = context.AkuSourceAdapters.assessReadiness("instagram", {
    state: "feed_empty",
    feedRootPresent: true,
    documentReadyState: "complete",
    selectorCandidateCount: 0,
    structuralCandidateCount: 2,
  });
  assert.equal(hydrating.state, "feed_hydrating");
  assert.equal(hydrating.diagnosis, "post_permalink_unhydrated");
  assert.equal(hydrating.recovery.inPageAction, "reset_feed_top");

  const settledContractMismatch = context.AkuSourceAdapters.assessReadiness("instagram", {
    state: "selector_mismatch",
    feedRootPresent: true,
    documentReadyState: "complete",
    selectorCandidateCount: 0,
    structuralCandidateCount: 0,
    visualHydrationRequired: true,
    visualHydrationReady: true,
  });
  assert.equal(settledContractMismatch.state, "selector_mismatch");
  assert.equal(settledContractMismatch.diagnosis, "dom_contract_mismatch");
  assert.equal(settledContractMismatch.recovery, null);
});

test("generic readiness contract rejects unallowlisted or unimplemented in-page recovery", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  const fixture = {
    source: "fixture",
    version: "fixture-v1",
    mediaHosts: ["example.test"],
    qualityProfile: "social-post-v2",
    evidenceProfile: { contentFamily: "feed_post", modalities: ["text"] },
    qualitySelectors: {},
    freshness: {
      version: "fixture-freshness-v1",
      revealObservationMs: 5_000,
      pendingContentPattern: /new posts/i,
    },
    mediaAcquisition: {
      version: "fixture-media-v1",
      maxAttempts: 1,
      settleMs: 500,
      detectExpectedKinds() { return []; },
      extractCandidates() { return []; },
    },
    matchesPage() { return true; },
    discoverCandidates() { return { candidates: [] }; },
    findAuthor() { return ""; },
    extractSemantics() { return {}; },
    assessReadiness() {
      return {
        state: "selector_mismatch",
        diagnosis: "fixture_unready",
        recovery: {
          action: "recreate_managed_surface",
          inPageAction: "reset_feed_top",
          reason: "fixture_unready",
          maxAttempts: 1,
        },
      };
    },
  };
  context.AkuSourceAdapters.register(fixture);
  assert.throws(
    () => context.AkuSourceAdapters.assessReadiness("fixture", { state: "selector_mismatch" }),
    /invalid in-page readiness recovery hint/,
  );
  context.AkuSourceAdapters.register({
    ...fixture,
    source: "fixture-unknown-action",
    recoverReadiness() { return { attempted: false }; },
    assessReadiness() {
      return {
        state: "selector_mismatch",
        diagnosis: "fixture_unready",
        recovery: {
          action: "recreate_managed_surface",
          inPageAction: "navigate_somewhere",
          reason: "fixture_unready",
          maxAttempts: 1,
        },
      };
    },
  });
  assert.throws(
    () => context.AkuSourceAdapters.assessReadiness(
      "fixture-unknown-action",
      { state: "selector_mismatch" },
    ),
    /invalid in-page readiness recovery hint/,
  );
});

test("adapter registry rejects duplicates and unknown sources", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  context.AkuSourceAdapters.register({
    source: "fixture",
    version: "fixture-v1",
    mediaHosts: ["example.test"],
    qualityProfile: "social-post-v2",
    evidenceProfile: {
      contentFamily: "feed_post",
      modalities: ["text"],
    },
    qualitySelectors: {},
    freshness: {
      version: "fixture-freshness-v1",
      revealObservationMs: 5_000,
      pendingContentPattern: /new posts/i,
    },
    mediaAcquisition: {
      version: "fixture-media-v1",
      maxAttempts: 1,
      settleMs: 500,
      detectExpectedKinds() { return []; },
      extractCandidates() { return []; },
    },
    matchesPage() { return true; },
    discoverCandidates() { return { candidates: [] }; },
    findAuthor() { return ""; },
    extractSemantics() { return {}; },
  });
  assert.throws(() => context.AkuSourceAdapters.register({ source: "fixture" }), /already registered/);
  assert.throws(() => context.AkuSourceAdapters.get("missing"), /no loaded source adapter/);
});

test("generic platform-origin contract preserves kind and object scope", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  const label = {
    innerText: "AI info",
    textContent: "AI info",
    getAttribute(name) {
      return name === "aria-label" ? "AI info" : null;
    },
  };
  const container = {
    querySelectorAll() { return [label]; },
  };
  const signals = context.AkuSourceAdapters.extractOriginSignals(container, {
    source: "facebook",
    definitions: [{
      kind: "platform_ai_label",
      scope: "attached_media",
      labels: ["AI info"],
    }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(signals)), [{
    kind: "platform_ai_label",
    scope: "attached_media",
    authority: "platform",
    label: "AI info",
    source: "facebook",
  }]);
});

test("every source exposes platform origin labels through one presentation field", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  runScript(context, "linkedin-promotion-policy.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  runScript(context, path.join("adapters", "linkedin-adapter.js"));
  runScript(context, path.join("adapters", "facebook-adapter.js"));
  runScript(context, path.join("adapters", "instagram-adapter.js"));
  const compactText = (value) => String(value ?? "").trim().replace(/\s+/g, " ");
  const helpers = { compactText, normalizeHttpUrl: (value) => value ?? "" };
  for (const [source, label, expectedKind] of [
    ["x", "Made with AI", "platform_ai_label"],
    ["linkedin", "Content Credentials", "content_credentials"],
    ["facebook", "AI info", "platform_ai_label"],
    ["instagram", "AI info", "platform_ai_label"],
  ]) {
    const media = {};
    const element = {
      closest: selector => selector.includes("tweetPhoto") ? media : null,
      getClientRects: () => [{}],
      innerText: label,
      textContent: label,
      getAttribute(name) { return name === "aria-label" ? label : null; },
    };
    const container = {
      innerText: "",
      contains: node => node === media || node === element,
      querySelector() { return null; },
      querySelectorAll(selector) {
        return selector === '[aria-label],[title],[role="button"],button,a' ? [element] : [];
      },
    };
    const presentation = context.AkuSourceAdapters.get(source).extractPresentation(container, helpers);
    assert.equal(presentation.originSignals[0]?.kind, expectedKind, `${source} signal`);
    assert.equal(presentation.originSignals[0]?.scope, "attached_media", `${source} scope`);
  }
});

test("X accepts only visible AI labels on the primary post's media", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  const adapter = context.AkuSourceAdapters.get("x");
  const media = {};
  const quote = { contains: node => node.quoted };
  const signals = ({ boundary, detached, ...overrides } = {}) => {
    const element = {
      innerText: "AI-generated", textContent: "AI-generated",
      getClientRects: () => [{}],
      closest: selector => boundary && selector.includes(boundary) ? {} :
        !detached && selector.includes("tweetPhoto") ? media : null,
      ...overrides,
    };
    const container = {
      contains: node => node === media || node === element || node === quote,
      querySelector: selector => selector === '[data-testid="quoteTweet"]' ? quote : null,
      querySelectorAll: selector => selector === '[aria-label],[title],[role="button"],button,a' ? [element] : [],
    };
    return adapter.extractPresentation(container).originSignals;
  };
  for (const boundary of ["tweetText", "twitterArticleReadView", "whitespace-pre-wrap", "comment", "aria-hidden", "[hidden]"]) {
    assert.equal(signals({ boundary }).length, 0, boundary);
  }
  assert.equal(signals({ quoted: true }).length, 0);
  assert.equal(signals({ detached: true }).length, 0);
  assert.equal(signals({ getClientRects: () => [] }).length, 0);
  assert.equal(signals({ checkVisibility: () => false }).length, 0);
  assert.equal(signals({ innerText: "" }).length, 0, "hidden descendant text");
  assert.equal(signals()[0]?.label, "AI-generated");
  assert.equal(signals({ innerText: "", getAttribute: name => name === "aria-label" ? "Made with AI" : null })[0]?.label, "Made with AI");
});

test("a reinjected adapter runtime replaces the stale registry generation", () => {
  const context = createBrowserContext();
  const previous = { runtimeRevision: "source-adapters-v3" };
  context.AkuSourceAdapters = previous;
  runScript(context, "source-adapter-runtime.js");
  assert.notEqual(context.AkuSourceAdapters, previous);
  assert.equal(context.AkuSourceAdapters.runtimeRevision, "source-adapters-v19");
  assert.deepEqual([...context.AkuSourceAdapters.capabilities()], []);
});

test("the complete adapter bundle can replace its current registry generation", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  runScript(context, path.join("adapters", "linkedin-adapter.js"));
  runScript(context, path.join("adapters", "facebook-adapter.js"));
  runScript(context, path.join("adapters", "instagram-adapter.js"));
  const previous = context.AkuSourceAdapters;

  runScript(context, "source-adapter-runtime.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  runScript(context, path.join("adapters", "linkedin-adapter.js"));
  runScript(context, path.join("adapters", "facebook-adapter.js"));
  runScript(context, path.join("adapters", "instagram-adapter.js"));

  assert.notEqual(context.AkuSourceAdapters, previous);
  assert.deepEqual(
    [...context.AkuSourceAdapters.capabilities()].map(({ source, version }) => ({ source, version })),
    [
      { source: "x", version: "x-dom-v26" },
      { source: "linkedin", version: "linkedin-dom-v26" },
      { source: "facebook", version: "facebook-dom-v19" },
      { source: "instagram", version: "instagram-dom-v9" },
    ],
  );
});

test("Browser freshness capabilities stay independent of worker verification identifiers", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  for (const [source, version, worker, reveal] of [
    ["x", "x-freshness-v2", "x-worker-freshness-v1", true],
    ["linkedin", "linkedin-freshness-v3", "linkedin-worker-freshness-v1", true],
    ["instagram", "instagram-freshness-v2", "instagram-worker-current-v1", false],
    ["facebook", "facebook-freshness-v1", undefined, false],
  ]) {
    runScript(context, path.join("adapters", source + "-adapter.js"));
    const registry = context.AkuSourceAdapters;
    const browser = registry.capabilities().find(row => row.source === source);
    const { verification, stableNewFeedMs } = registry.get(source).freshness;
    assert.equal(stableNewFeedMs, ({ x: 2750, instagram: 1250, linkedin: 1500 })[source]);
    assert.equal(browser.freshnessVersion, version);
    assert.equal(browser.actions.includes("reveal_pending_content"), reveal, source);
    assert.equal(verification.enabled, Boolean(worker), source);
    assert.equal(verification.version, worker, source);
    if (source === "instagram") assert.equal(verification.mode, "settled_current");
  }
});

for (const [source, owner, posterUrl, playbackUrl] of [
  ["linkedin", "linkedin:activity:123456", "https://media.licdn.com/dms/image/v2/post/videocover/0/frame",
    "https://dms.licdn.com/playlist/vid/v2/post/mp4-720p/clip.mp4"],
  ["instagram", "instagram:post:ABC_123", "https://instagram.example.fbcdn.net/v/poster.jpg",
    "https://instagram.example.fbcdn.net/o1/video.mp4"],
  ["facebook", "facebook:post:123456", "https://video.example.fbcdn.net/poster.jpg",
    "https://video.example.fbcdn.net/post.mp4"],
]) {
  test(source + " structured URLs preserve signed queries and enforce the source boundary", () => {
    const context = createBrowserContext();
    for (const file of ["source-adapter-runtime.js", "bounded-capture-policy.js", "media-post-processor.js",
      path.join("adapters", source + "-adapter.js")]) runScript(context, file);
    const cache = context.AkuSourceAdapters.get(source).structuredMediaEvidence.runtime();
    const ingest = (poster, playback) => cache.ingestStructured([{ candidateId: owner,
      media: [{ kind: "video", posterUrl: poster, playbackUrl: playback, width: 640, height: 360 }] }]);
    const query = "?sig=x%2By%3D&n=1&n=2";
    assert.equal(ingest(posterUrl + query + "#poster", playbackUrl + query + "#clip"), 1);
    const [video] = cache.lookup(owner);
    assert.equal(video.posterUrl, posterUrl + query);
    assert.equal(video.playbackUrl, playbackUrl + query);
    for (const key of ["poster", "playback"]) {
      const input = key === "poster" ? posterUrl : playbackUrl;
      const url = new URL(input);
      for (const invalid of [input.replace("https:", "http:"), input.replace("//", "//user:pass@"),
        input.replace(url.host, url.host + ":8443"), input.replace(url.host, url.host + ".invalid"),
        input.replace(url.pathname, "/wrong/file.txt")]) {
        assert.equal(key === "poster" ? ingest(invalid, playbackUrl) : ingest(posterUrl, invalid), 0, invalid);
      }
    }
    assert.equal(cache.lookup(owner)[0].playbackUrl, playbackUrl + query);
    if (source === "linkedin") {
      assert.equal(ingest(posterUrl, playbackUrl.replace("dms.", "sub.dms.")), 0);
      assert.equal(ingest(posterUrl, playbackUrl.replace("/playlist/", "/other/")), 0);
    } else {
      const own = source === "instagram" ? "cdninstagram.com" : "fbsbx.com";
      const other = source === "instagram" ? "fbsbx.com" : "cdninstagram.com";
      assert.equal(ingest(posterUrl, "https://edge." + own + "/video.mp4"), 1);
      assert.equal(ingest(posterUrl, "https://edge." + other + "/video.mp4"), 0);
      assert.equal(ingest(posterUrl.replace(".jpg", ".heic"), playbackUrl), source === "instagram" ? 1 : 0);
      assert.equal(ingest(posterUrl, playbackUrl.replace(".mp4", ".m3u8")), 0);
    }
  });

  test(source + " structured video dimensions preserve the owner and playback pair", () => {
    const context = createBrowserContext();
    for (const file of ["source-adapter-runtime.js", "bounded-capture-policy.js", "media-post-processor.js",
      path.join("adapters", source + "-adapter.js")]) runScript(context, file);
    const cache = context.AkuSourceAdapters.get(source).structuredMediaEvidence.runtime();
    const samples = [[720, 720], ["720.5", 721], [1.49, 1], [0, 0], [-1, 0], ["", 0], [null, 0],
      [undefined, 0], [NaN, 0], [Infinity, 0], [8191.5, 8192], [8192, 8192], [8193, 8192]];
    for (const [input, expected] of samples) {
      const video = { kind: "video", posterUrl, playbackUrl, width: input, height: 360 };
      assert.equal(cache.ingestStructured([{ candidateId: owner, media: [
        video, { ...video, width: 640, height: input, playbackUrl: playbackUrl + "?second=1" },
      ] }]), 1);
      const [first, second] = cache.lookup(owner);
      assert.deepEqual([first.width, first.height, second.width, second.height], [expected, 360, 640, expected]);
      assert.deepEqual([first.posterUrl, first.playbackUrl, second.playbackUrl],
        [posterUrl, playbackUrl, playbackUrl + "?second=1"]);
      assert.equal(cache.lookup(owner + "9").length, 0);
    }
  });
}

test("feed identity remains available without freshness verification", () => {
  const context = createBrowserContext();
  runScript(context, "source-adapter-runtime.js");
  runScript(context, path.join("adapters", "x-adapter.js"));
  const adapter = context.AkuSourceAdapters.get("x");
  const register = change => {
    runScript(context, "source-adapter-runtime.js");
    context.AkuSourceAdapters.register({ ...adapter, ...change });
  };
  for (const verification of [null, {}, { enabled: true }]) {
    assert.throws(() => register({ freshness: { ...adapter.freshness, verification } }), /freshness verification/);
  }
  for (const feedIdentity of [null, undefined, { ...adapter.feedIdentity, matchesFeedURL: null },
    { ...adapter.feedIdentity, primaryIdentity: null }]) {
    assert.throws(() => register({ feedIdentity }), /feed (route|identity)/);
  }
  for (const verification of [undefined, { enabled: false }]) {
    register({ freshness: { ...adapter.freshness, verification } });
    const current = context.AkuSourceAdapters.get("x");
    assert.equal(current.feedIdentity.primaryIdentity({ id: "12345", permalink: "https://x.com/a/status/12345" }).id, "12345");
    assert.equal(current.feedIdentity.matchesFeedURL("https://x.com/home"), true);
    assert.equal("headless" in current.freshness, false);
  }
});

function createBrowserContext() {
  const document = {
    body: {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const context = {
    document,
    window: {
      document,
      location: { hostname: "x.com", pathname: "/home" },
    },
    URL,
  };
  context.globalThis = context;
  return vm.createContext(context);
}

function runScript(context, file) {
  if (file === path.join("adapters", "x-adapter.js") && !context.AkuCapturePrimitives) {
    vm.runInContext(fs.readFileSync(path.join(projectRoot, "capture-primitives.js"), "utf8"), context);
  }
  vm.runInContext(fs.readFileSync(path.join(projectRoot, file), "utf8"), context);
}
