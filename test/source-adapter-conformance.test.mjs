import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = JSON.parse(fs.readFileSync(path.join(root, "test", "fixtures", "source-adapter-conformance.json"), "utf8"));

for (const source of ["x", "linkedin"]) {
  test(`${source} adapter passes synthetic DOM conformance`, () => {
    const fixture = fixtures[source];
    const candidate = syntheticCandidate(source, source === "linkedin" ? "Promoted" : null);
    if (source === "linkedin") {
      candidate.innerText += "\nwith Cassie Dell - Promoted - Partnership with LinkedIn";
    }
    const document = syntheticDocument(source, fixture.selector, candidate);
    const context = vm.createContext({ document, window: { document, location: {
      hostname: source === "x" ? "x.com" : "www.linkedin.com", pathname: source === "x" ? "/home" : "/feed/",
    } }, URL });
    context.globalThis = context;
    run(context, "source-adapter-runtime.js");
    if (source === "linkedin") run(context, "linkedin-promotion-policy.js");
    run(context, `adapters/${source}-adapter.js`);
    const adapter = context.AkuSourceAdapters.get(source);
    const discovery = adapter.discoverCandidates({ compactText, uniqueElements: (items) => [...new Set(items)] });
    const semantics = adapter.extractSemantics(candidate, { compactText, normalizeHttpUrl });
    const avatarUrl = adapter.findAvatar(candidate, { compactText, normalizeHttpUrl });
    assert.equal(adapter.version, fixture.version);
    assert.equal(adapter.qualityProfile, "social-post-v2");
    assert.equal(adapter.evidenceProfile.contentFamily, "feed_post");
    assert.equal(discovery.candidates.length, 1);
    assert.equal(discovery.strategy, fixture.strategy);
    assert.equal(semantics.contentKind, fixture.contentKind);
    assert.equal(semantics.relationshipType, fixture.relationshipType);
    assert.equal(avatarUrl, fixture.avatarUrl);
    if (source === "x") {
      assert.equal(
        adapter.extractText(candidate, {
          compactText,
          structuredText: (value) => value?.innerText ?? "",
        }),
        fixture.text,
      );
      const quotedPost = adapter.extractQuotedPost(candidate, {
        compactText,
        normalizeHttpUrl,
        findMedia: () => fixture.quotedPost.media,
      });
      assert.deepEqual(JSON.parse(JSON.stringify(quotedPost)), fixture.quotedPost);
    }
    if (source === "linkedin") {
      assert.equal(adapter.qualitySelectors.avatar.includes('a[href*="/in/"] img'), true);
      assert.match(adapter.qualitySelectors.avatar, /feed-actor-image/);
      assert.equal(
        adapter.extractText(candidate, {
          compactText,
          structuredText: (value) => value?.innerText ?? "",
        }),
        "A complete LinkedIn post body.\n\nSecond paragraph.",
      );
      const presentation = adapter.extractPresentation(candidate, { compactText, normalizeHttpUrl });
      assert.equal(presentation.socialContext, "Reza Lesmana likes this");
      assert.equal(presentation.headline, "Cybersecurity Leader | Executive");
      assert.equal(presentation.attributionText, "with Cassie Dell - Promoted - Partnership with LinkedIn");
      assert.equal(presentation.connectionDegree, "2nd");
      assert.equal(presentation.timestampText, "12h · Edited");
      assert.equal(presentation.timestampAvailability, "relative_text");
      assert.equal(presentation.edited, true);
      assert.equal(presentation.promoted, true);
      assert.deepEqual(JSON.parse(JSON.stringify(presentation.adEvidence)), {
        kind: "platform_ad_label", source: "linkedin", label: "Promoted",
      });
      const commentedCandidate = {
        ...candidate,
        innerText: candidate.innerText.replace("Reza Lesmana likes this", "Mohamad Ramzy commented"),
      };
      const commentedPresentation = adapter.extractPresentation(commentedCandidate, { compactText, normalizeHttpUrl });
      assert.equal(commentedPresentation.socialContext, "Mohamad Ramzy commented");
      const attachments = adapter.extractAttachments(candidate, {
        compactText,
        normalizeHttpUrl,
        normalizeHttpsUrl,
      });
      assert.deepEqual(JSON.parse(JSON.stringify(attachments[0])), {
        kind: "job",
        title: "Management Intern",
        subtitle: "Kargo Technologies",
        detail: "Singapore (On-site)",
        actionLabel: "View job",
        footnote: "10 school alumni work here",
        url: "https://www.linkedin.com/jobs/view/4439405587/",
        imageUrl: "https://media.licdn.com/dms/image/job-logo",
        verified: true,
      });
      const externalCard = syntheticExternalCard();
      const externalCandidate = {
        ...candidate,
        querySelector(selector) {
          if (selector === '[data-testid="expandable-text-box"]') return linkedinTextForExternalCard();
          return candidate.querySelector(selector);
        },
        querySelectorAll(selector) {
          if (selector === 'a[href]') return [externalCard];
          return candidate.querySelectorAll(selector);
        },
      };
      assert.deepEqual(
        JSON.parse(JSON.stringify(adapter.extractAttachments(externalCandidate, {
          compactText,
          normalizeHttpUrl,
          normalizeHttpsUrl,
        }))),
        [{
          kind: "link_preview",
          title: "Head of IT (ERP Developer)",
          subtitle: "Robert Walters",
          detail: "",
          actionLabel: "Open link",
          url: "https://www.aplitrak.com/job/head-of-it",
          domain: "aplitrak.com",
          imageUrl: "https://media.licdn.com/dms/image/link-card-logo",
        }],
      );
      const insecureCard = syntheticExternalCard();
      insecureCard.href = "https://www.linkedin.com/safety/go?url=http%3A%2F%2Finsecure.example%2Fjob";
      const insecureCandidate = {
        ...externalCandidate,
        querySelectorAll(selector) {
          if (selector === 'a[href]') return [insecureCard];
          return externalCandidate.querySelectorAll(selector);
        },
      };
      assert.deepEqual(
        JSON.parse(JSON.stringify(adapter.extractAttachments(insecureCandidate, {
          compactText,
          normalizeHttpUrl,
          normalizeHttpsUrl,
        }))),
        [],
      );
      assert.deepEqual(JSON.parse(JSON.stringify(semantics.engagement)), { like: "53", repost: "1" });
      const collaborativeAvatar = syntheticImage(
        "https://media.licdn.com/dms/image/linkedin-collaborative-avatar",
        "",
        48,
      );
      const collaborativeCandidate = {
        ...candidate,
        querySelectorAll(selector) {
          if (selector === 'button[aria-label]') return [];
          if (selector.includes('a[href*="/in/"] img')) return [socialAvatarForTest(), collaborativeAvatar];
          return [];
        },
      };
      assert.equal(
        adapter.findAvatar(collaborativeCandidate, {
          compactText,
          normalizeHttpUrl,
        }),
        "https://media.licdn.com/dms/image/linkedin-collaborative-avatar",
      );
      const companyAvatar = syntheticImage(
        "https://media.licdn.com/dms/image/company-logo",
        "Bank Mega",
        48,
      );
      const companyCandidate = {
        ...candidate,
        querySelectorAll(selector) {
          if (selector.includes('a[href*="/company/"] img')) return [companyAvatar];
          if (selector === 'button[aria-label]') return [{
            getAttribute: () => "Open control menu for post by Bank Mega",
          }];
          return [];
        },
      };
      assert.equal(
        adapter.findAvatar(companyCandidate, { compactText, normalizeHttpUrl }),
        "https://media.licdn.com/dms/image/company-logo",
      );
    }
  });
}

test("X adapter uses response-backed avatar evidence when the DOM avatar is not hydrated", () => {
  const document = syntheticDocument("x", fixtures.x.selector, syntheticCandidate("x"));
  const context = vm.createContext({
    document,
    window: { document, location: { hostname: "x.com", pathname: "/home" } },
    URL,
    AkuXMediaEvidenceRuntime: {
      lookupAvatarContainer: () => "https://pbs.twimg.com/profile_images/12345/fallback_normal.jpg",
    },
  });
  context.globalThis = context;
  run(context, "source-adapter-runtime.js");
  run(context, "adapters/x-adapter.js");
  const adapter = context.AkuSourceAdapters.get("x");
  const container = { querySelector: () => null, querySelectorAll: () => [] };

  assert.equal(
    adapter.findAvatar(container, { normalizeHttpUrl }),
    "https://pbs.twimg.com/profile_images/12345/fallback_normal.jpg",
  );
});

test("X adapter conservatively identifies login pages without treating feed absence as login", () => {
  const loginDocument = {
    querySelector(selector) {
      return selector.includes('input[autocomplete="username"]') ? {} : null;
    },
    querySelectorAll() { return []; },
  };
  const loginContext = vm.createContext({
    document: loginDocument,
    window: { document: loginDocument, location: { hostname: "x.com", pathname: "/home" } },
    URL,
  });
  loginContext.globalThis = loginContext;
  run(loginContext, "source-adapter-runtime.js");
  run(loginContext, "adapters/x-adapter.js");
  assert.equal(loginContext.AkuSourceAdapters.get("x").loginRequired(), true);

  const pathContext = vm.createContext({
    document: { querySelector: () => null, querySelectorAll: () => [] },
    window: { document: {}, location: { hostname: "x.com", pathname: "/i/flow/login" } },
    URL,
  });
  pathContext.globalThis = pathContext;
  run(pathContext, "source-adapter-runtime.js");
  run(pathContext, "adapters/x-adapter.js");
  assert.equal(pathContext.AkuSourceAdapters.get("x").loginRequired(), true);
});

function syntheticDocument(source, selector, candidate) {
  return {
    body: {},
    querySelector(value) { return value === "main" ? { querySelectorAll: () => [] } : null; },
    querySelectorAll(value) { return value === selector ? [candidate] : []; },
  };
}

test("LinkedIn classifies owned ad labels and ignores body text or another owner's label", () => {
  const context = vm.createContext({});
  run(context, "source-adapter-runtime.js");
  run(context, "adapters/linkedin-adapter.js");
  const adapter = context.AkuSourceAdapters.get("linkedin");
  const extract = (candidate) => adapter.extractPresentation(candidate, { compactText, normalizeHttpUrl });

  for (const label of ["Promoted", "Sponsored", "Dipromosikan"]) {
    assert.equal(extract(syntheticCandidate("linkedin", label)).adEvidence.label, label);
  }
  const organic = syntheticCandidate("linkedin");
  organic.innerText += "\nI was promoted to team lead.\nPromoted";
  for (const candidate of [
    organic,
    syntheticCandidate("linkedin", "Promoted to team lead"),
    syntheticCandidate("linkedin", "Partnership with LinkedIn"),
    syntheticCandidate("linkedin", "Promoted", { foreignBoundary: true }),
    syntheticCandidate("linkedin", "Promoted", { visible: false }),
  ]) {
    const presentation = extract(candidate);
    assert.equal(presentation.promoted, false);
    assert.equal(presentation.adEvidence, undefined);
  }
});

test("LinkedIn company disclosures without actor classes or adjacent menu require owned header evidence", () => {
  const context = vm.createContext({ Node: { DOCUMENT_POSITION_FOLLOWING: 4 } });
  run(context, "source-adapter-runtime.js");
  run(context, "adapters/linkedin-adapter.js");
  const adapter = context.AkuSourceAdapters.get("linkedin");
  function extract({ label = "Promoted", position = 4, nested, hidden, linked, timed } = {}) {
    const card = syntheticCandidate("linkedin");
    const body = card.querySelector('[data-testid="expandable-text-box"]');
    card.innerText = ["Dr. Semi Yulianto", "70,371 followers", "Follow", timed && "2h", label, body.innerText]
      .filter(Boolean).join("\n");
    const node = {
      innerText: label, textContent: label,
      compareDocumentPosition: target => target === body ? position : 0,
      closest: selector => (selector.includes("feed-full-update") ? nested : linked) ? body : null,
      getClientRects: () => hidden ? [] : [{}],
    };
    const query = card.querySelectorAll.bind(card);
    card.querySelectorAll = selector => selector === "p, span, small, div" ? [node] : query(selector);
    const contains = card.contains.bind(card);
    card.contains = child => child === body || contains(child);
    return adapter.extractPresentation(card, { compactText, normalizeHttpUrl });
  }
  for (const label of ["Promoted", "Sponsored", "Dipromosikan"]) {
    const result = extract({ label });
    assert.equal(result.adEvidence?.label, label);
    assert.equal(result.timestampAvailability, "not_exposed_promoted");
  }
  for (const options of [{ position: 2 }, { position: 20 }, { nested: true }, { hidden: true },
    { linked: true }, { timed: true }, { label: "Partnership with LinkedIn" }, { label: "Promoted to VP" }]) {
    const result = extract(options);
    assert.equal(result.adLabelVersion, 2);
    assert.equal(result.adEvidence, undefined);
  }
});

function syntheticCandidate(source, adText = null, { foreignBoundary = false, visible = true } = {}) {
  const attributes = source === "linkedin" ? { "data-view-name": "feed-full-update" } : {};
  const mainAvatar = source === "x"
    ? syntheticImage("https://pbs.twimg.com/profile_images/x-avatar.jpg", "", 40, "blob:https://x.com/avatar-placeholder")
    : syntheticImage("https://media.licdn.com/dms/image/linkedin-avatar", "View Dr. Semi Yulianto’s profile", 48);
  const socialAvatar = syntheticImage("https://media.licdn.com/dms/image/context-avatar", "", 24);
  const menuButton = { getAttribute: (name) => name === "aria-label" ? "Open control menu for post by Dr. Semi Yulianto" : null };
  const reactionButton = syntheticActionButton("Reaction button state: no reaction", "53");
  const repostButton = syntheticActionButton("Repost", "1");
  const linkedinText = { innerText: "A complete LinkedIn post body.\n\nSecond paragraph." };
  const actorHeader = {};
  const nestedCard = {};
  const adLabel = adText && {
    innerText: adText,
    getClientRects: () => visible ? [{}] : [],
    querySelector: () => null,
    closest(selector) {
      if (selector === ".update-components-actor, .feed-shared-actor") return actorHeader;
      return foreignBoundary ? nestedCard : null;
    },
  };
  const jobLogo = syntheticImage("https://media.licdn.com/dms/image/job-logo", "", 48);
  const linkedinAttachment = {
    href: "https://www.linkedin.com/jobs/view/4439405587/",
    innerText: "Management Intern (Verified job)\nManagement Intern\nKargo Technologies\nSingapore (On-site)\nView job\n10 school alumni work here",
    querySelectorAll: (selector) => selector === "img" ? [jobLogo] : [],
  };
  const quotedAvatar = syntheticImage("https://pbs.twimg.com/profile_images/ian-avatar.jpg", "", 32);
  const quotedTime = {
    getAttribute: (name) => name === "datetime" ? "2026-07-13T00:00:00.000Z" : null,
    closest: () => null,
  };
  const quotedText = {
    innerText: "A quoted post body preserved as nested source evidence.",
    querySelectorAll: () => [],
    closest: (selector) => selector === '[role="link"]' ? quotedContainer : null,
  };
  const quotedAuthorHeader = { innerText: "Ian Bremmer @ianbremmer · 18h" };
  const quotedContainer = {
    querySelector(selector) {
      if (selector === '[data-testid="tweetText"]') return quotedText;
      if (selector === '[data-testid="User-Name"]') return quotedAuthorHeader;
      if (selector === '[data-testid^="UserAvatar-Container-"] img') return quotedAvatar;
      if (selector === "time") return quotedTime;
      return null;
    },
    querySelectorAll: (selector) => selector === '[data-testid="User-Name"]' ? [quotedAuthorHeader] : [],
  };
  const mainText = {
    innerText: "Author quoted a technical update.\n\n1 First item\n2 Second item",
    querySelectorAll: () => [],
  };
  return {
    innerText: source === "x"
      ? mainText.innerText
      : "Feed post\nReza Lesmana likes this\nDr. Semi Yulianto\n• 2nd\nCybersecurity Leader | Executive\n12h · Edited ·\nFollow\nA complete LinkedIn post body.",
    parentElement: null,
    matches(selector) { return source === "linkedin" && selector.includes("feed-full-update"); },
    contains(element) { return [mainText, quotedContainer, quotedText, actorHeader, nestedCard].includes(element); },
    getAttribute(name) { return attributes[name] ?? null; },
    querySelector(selector) {
      if (source === "x" && selector === '[data-testid="tweetText"]') return mainText;
      if (source === "x" && selector.includes("quoteTweet")) return null;
      if (source === "x" && selector.includes("UserAvatar-Container")) return mainAvatar;
      if (source === "linkedin" && selector.includes("document")) return {};
      if (source === "linkedin" && selector === '[data-testid="expandable-text-box"]') return linkedinText;
      if (source === "linkedin" && selector === 'a[href*="/jobs/view/"]') return linkedinAttachment;
      return null;
    },
    querySelectorAll(selector) {
      if (source === "x" && selector.includes("UserAvatar-Container")) return [mainAvatar];
      if (source === "x" && selector === '[data-testid="tweetText"]') return [mainText, quotedText];
      if (source === "x" && selector === 'a[href*="/status/"]') return [];
      if (source === "linkedin" && selector === "button[aria-label]") return [menuButton, reactionButton, repostButton];
      if (source === "linkedin" && adLabel &&
          selector === ".update-components-actor__sub-description, .feed-shared-actor__sub-description") return [adLabel];
      if (source === "linkedin" && selector === 'button,[role="button"]') return [menuButton, reactionButton, repostButton];
      if (source === "linkedin" && selector === 'a[href] img') return [socialAvatar, mainAvatar];
      if (source === "linkedin" && selector.includes('a[href*="/in/"] img')) return [socialAvatar, mainAvatar];
      if (source === "linkedin" && selector === 'a[href]') return [linkedinAttachment];
      return [];
    },
  };
}

function syntheticActionButton(ariaLabel, innerText) {
  return {
    innerText,
    getAttribute(name) {
      if (name === "aria-label") return ariaLabel;
      return null;
    },
  };
}

function syntheticImage(src, alt, size, currentSrc = src) {
  return {
    src,
    currentSrc,
    srcset: "",
    alt,
    getAttribute(name) {
      if (name === "src") return src;
      if (name === "srcset") return "";
      return null;
    },
    getBoundingClientRect: () => ({ width: size, height: size }),
    closest: () => ({ pathname: "/in/fixture/" }),
  };
}

function socialAvatarForTest() {
  return syntheticImage("https://media.licdn.com/dms/image/context-avatar", "", 24);
}

function linkedinTextForExternalCard() {
  return { innerText: "Hi all, I am currently recruiting for this position.", contains: () => false };
}

function syntheticExternalCard() {
  const image = syntheticImage("https://media.licdn.com/dms/image/link-card-logo", "Robert Walters", 72);
  return {
    href: "https://www.linkedin.com/safety/go/?url=https%3A%2F%2Fwww.aplitrak.com%2Fjob%2Fhead-of-it",
    innerText: "Head of IT (ERP Developer)\nRobert Walters\naplitrak.com",
    getBoundingClientRect: () => ({ width: 440, height: 120 }),
    querySelectorAll: (selector) => selector === "img" ? [image] : [],
  };
}

function compactText(value) { return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : ""; }
function normalizeHttpUrl(value) {
  return /^https?:\/\//i.test(value ?? "") ? value : null;
}
function normalizeHttpsUrl(value) {
  return /^https:\/\//i.test(value ?? "") ? value : null;
}
function run(context, file) {
  if (file === "adapters/x-adapter.js" && !context.AkuCapturePrimitives) {
    vm.runInContext(fs.readFileSync(path.join(root, "capture-primitives.js"), "utf8"), context);
  }
  vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
}
