import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const realm = vm.createContext({ URL });
for (const file of ["capture-primitives.js", "source-adapter-runtime.js", "adapters/x-adapter.js"]) {
  const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
  vm.runInContext(source, realm);
}
const adapter = realm.AkuSourceAdapters.get("x");

function candidate({
  label = "Ad", profile = "https://x.com/fixture_author", wrapped = false,
  visible = true, menuPresent = true, foreign = false,
} = {}) {
  const wrapper = {
    matches: selector => selector === '[role="link"][data-href]',
    getAttribute: () => "/fixture_author/status/12345",
  };
  const article = {
    tagName: "ARTICLE",
    parentElement: wrapper,
    querySelector: () => null,
    querySelectorAll: selector => menuPresent && selector.includes('data-slot="xds-menu-trigger"') ? [menu] : [],
  };
  const link = {
    href: profile,
    innerText: label,
    matches: selector => selector === "a[href]",
    closest: () => foreign ? {} : article,
    getClientRects: () => [{}],
    checkVisibility: () => visible,
  };
  const disclosure = wrapped ? {
    matches: selector => selector.includes("[data-ad-disclosure]"),
    querySelector: selector => selector === ":scope > a[href]" ? link : null,
  } : link;
  const menu = {
    closest: () => article,
    previousElementSibling: disclosure,
  };
  return article;
}

test("X captures an owned disclosure as the shared adEvidence shape", () => {
  for (const input of [{ label: "Ad" }, { label: "Promoted", wrapped: true }, { label: "Iklan" }]) {
    const presentation = adapter.extractPresentation(candidate(input));
    assert.deepEqual(JSON.parse(JSON.stringify(presentation.adEvidence)), {
      kind: "platform_ad_label", source: "x", label: input.label,
    });
    assert.equal(presentation.promoted, undefined);
  }
});

test("X ignores ad text without an owned and visible post-menu disclosure", () => {
  for (const input of [
    { label: "News about ad campaigns" },
    { label: "Ad", menuPresent: false },
    { label: "Ad", foreign: true },
    { label: "Ad", profile: "https://x.com/a_different_user" },
    { label: "Ad", profile: "https://example.com/fixture_author" },
    { label: "Ad", visible: false },
  ]) {
    assert.equal(adapter.extractPresentation(candidate(input)).adEvidence, undefined);
  }
});
