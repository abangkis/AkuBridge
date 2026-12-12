import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Exercise the complete Windowed script without exposing a test API in the extension.
const source = readFileSync(new URL("../content-script.js", import.meta.url), "utf8");
const script = new vm.Script(source.replace(/\}\)\(\);\s*$/, "globalThis.findMedia = findMedia;\n})();"),
  { filename: "content-script.js" });

export function windowedMediaFixture({ AkuSourceAdapters, AkuBoundedCapturePolicy }) {
  const context = vm.createContext({
    AkuSourceAdapters, AkuBoundedCapturePolicy,
    AkuCapturePrimitives: {}, AkuCaptureQualityPolicy: {}, AkuSourceFreshnessRuntime: {},
    AkuMediaAcquisitionEngine: {}, AkuMediaPostProcessor: { createDeferredInbox: () => ({}) },
    chrome: { runtime: { onMessage: { addListener() {} } } },
  });
  script.runInContext(context);
  assert.equal(typeof context.findMedia, "function");
  return context.findMedia;
}
