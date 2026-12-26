// A fixture label comes from the synthetic source, independently of the adapter verdict.
// Run with "node test/video-source-sample.mjs" for a sanitized capture-only baseline.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { registeredScriptsForSources } from "../source-access-policy.js";

export const samples = {
  x: ["https://pbs.twimg.com/ext_tw_video_thumb/12345/img/test.jpg", "https://video.twimg.com/ext_tw_video/12345/pu/vid/fixture.mp4"],
  instagram: ["https://s.cdninstagram.com/poster.jpg", "https://s.cdninstagram.com/fixture.mp4"],
  linkedin: ["https://media.licdn.com/dms/image/v2/abc/videocover/0/frame", "https://dms.licdn.com/playlist/abc/mp4-720p/fixture.mp4"],
};

export function createVideoProbe(source) {
  const location = new URL("https://" + ({ x: "x.com/home", linkedin: "www.linkedin.com/feed/", instagram: "www.instagram.com/" })[source]);
  const context = vm.createContext({
    URL, setTimeout, clearTimeout, document: {}, location, window: { location },
    getComputedStyle: () => ({ backgroundImage: "none" }),
    chrome: { runtime: { onMessage: { addListener() {} } } },
  });
  const scripts = registeredScriptsForSources([source]).find(s => s.js.includes("content-script.js")).js;
  for (const file of scripts) {
    let script = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    if (file === "content-script.js") script = script.replace("  const messageHandler =", "  globalThis.findMedia = findMedia; const messageHandler =");
    vm.runInContext(script, context, { filename: file, timeout: 1000 });
  }
  const [defaultPoster, stream] = samples[source];
  return ({ poster = defaultPoster, currentSrc = stream, src = "", tracks = [], resources = [] } = {}) => {
    context.performance = { getEntriesByType: () => resources.map(name => ({ name })) };
    const video = {
      poster, currentSrc, src, getAttribute: () => null, style: {}, closest: () => null,
      querySelectorAll: key => key === "source[src]" ? tracks.map(src => ({ src })) : [],
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
    };
    const container = { querySelectorAll: key => key === "video" ? [video] : [], contains: node => node === video };
    return context.findMedia(container, source);
  };
}

export function captureSample() {
  const results = [];
  for (const [source, [, stream]] of Object.entries(samples)) {
    const probe = createVideoProbe(source);
    for (const [scenario, input] of Object.entries({
      direct: {}, blob: { currentSrc: "blob:https://example.invalid/test" },
      alternate: { currentSrc: "https://example.invalid/other.mp4", tracks: [stream] },
      posterless: { poster: "" },
    })) {
      const media = probe(input);
      const video = media.find(m => m.kind === "video");
      results.push({ source, scenario, video: !!video, correctStream: video?.playbackUrl === stream,
        foreignStream: !!video?.playbackUrl && video.playbackUrl !== stream });
    }
  }
  return results;
}

// Only the synthetic post envelope is supplied here. Media comes from the registered extractor.
export function videoContract() {
  const x = createVideoProbe("x");
  const primary = x({ currentSrc: "https://unsupported.invalid/first.mp4", tracks: [samples.x[1]] });
  const quote = x({ poster: "https://pbs.twimg.com/ext_tw_video_thumb/45678/img/test.jpg",
    currentSrc: "blob:https://x.com/fixture", resources: ["https://video.twimg.com/ext_tw_video/45678/pu/pl/master.m3u8"] });
  const instagram = createVideoProbe("instagram")({ currentSrc: "https://unsupported.invalid/first.mp4", tracks: [samples.instagram[1]] });
  const linkedin = createVideoProbe("linkedin")({ currentSrc: "https://unsupported.invalid/first.mp4", tracks: [samples.linkedin[1]] });
  return [
    { source: "x", block: { evidenceKey: "fixture-x", platformId: "x:status:1000000000000001111",
      permalink: "https://x.com/fixture/status/1000000000000001111", media: primary, relationshipType: "quote",
      parentPermalink: "https://x.com/second/status/1000000000000002222",
      quotedPost: { permalink: "https://x.com/second/status/1000000000000002222", author: "second", text: "Quote", media: quote } } },
    { source: "instagram", block: { evidenceKey: "fixture-ig", platformId: "instagram:p:Ab_C",
      permalink: "https://www.instagram.com/p/Ab_C/", media: instagram } },
    { source: "linkedin", block: { evidenceKey: "fixture-li", platformId: "linkedin:activity:7411111111111111111",
      permalink: "https://www.linkedin.com/feed/update/urn:li:activity:7411111111111111111/", media: linkedin } },
  ];
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === "--contract") process.stdout.write(JSON.stringify(videoContract(), null, 2) + "\n");
  else console.table(captureSample());
}
