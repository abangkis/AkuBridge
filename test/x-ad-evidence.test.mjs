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
  visible = true, menuPresent = true, foreign = false, footer = null,
} = {}) {
  const wrapper = {
    matches: selector => selector === '[role="link"][data-href]',
    getAttribute: () => "/fixture_author/status/12345",
  };
  const article = {
    tagName: "ARTICLE",
    parentElement: wrapper,
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (menuPresent && selector.includes('data-slot="xds-menu-trigger"')) return [menu];
      if (footer && selector.startsWith("a.x-link")) return [mediaFooter(article, footer)];
      return [];
    },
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

function mediaFooter(article, {
  label = "Ad from shopee.co.id", url = "https://s.shopee.co.id/fixture", visible = true,
  hasMedia = true, hasCaption = true, foreign = false, foreignMedia = false,
} = {}) {
  const { protocol, hostname } = new URL(url);
  return {
    innerText: label,
    protocol,
    hostname,
    closest: () => foreign ? {} : article,
    getClientRects: () => [{}],
    checkVisibility: () => visible,
    querySelector: selector => hasCaption && selector === ":scope > .text-subtext2.line-clamp-1" ? {} : null,
    previousElementSibling: {
      closest: () => foreignMedia ? {} : article,
      querySelector: selector => hasMedia && selector.includes("video") ? {} : null,
    },
  };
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

test("X captures the platform's media footer even when the post menu has no disclosure", () => {
  const footer = { label: "Ad from shopee.co.id" };
  for (const input of [{ menuPresent: false, footer }, { label: "More", footer }]) {
    const evidence = adapter.extractPresentation(candidate(input)).adEvidence;
    assert.deepEqual(JSON.parse(JSON.stringify(evidence)), {
      kind: "platform_ad_label", source: "x", label: footer.label,
    });
  }
  const evidence = adapter.extractPresentation(candidate({ label: "Ad", footer })).adEvidence;
  assert.equal(evidence.label, "Ad");
});

test("X ignores ordinary link captions and media footers without owned ad evidence", () => {
  for (const footer of [
    { label: "From shopee.co.id" }, { label: "Buy now! Ad from shopee.co.id" },
    { url: "https://shopee.co.id.example.com/fixture" }, { url: "http://shopee.co.id/fixture" },
    { visible: false }, { foreign: true }, { foreignMedia: true }, { hasMedia: false }, { hasCaption: false },
  ]) {
    assert.equal(adapter.extractPresentation(candidate({ menuPresent: false, footer })).adEvidence, undefined);
  }
});
