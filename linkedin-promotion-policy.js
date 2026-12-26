(() => {
  const actionSelector = 'a, button, input, select, textarea, summary, [role^="menuitem"], ' +
      '[role="option"], [role="link"], [role="button"], [role="menu"], [popover], [contenteditable="true"], [tabindex]';

  // Counters are for diagnosis only. Neither URLs, labels nor page-derived keys leave this function.
  function countSidebarShape(menu, counts) {
    const count = key => { counts[key] = Math.min(32, (counts[key] ?? 0) + 1); };
    const controls = menu.querySelectorAll(actionSelector);
    if (controls.length === 0) count("emptyControls");
    if (controls.length > 24) count("truncatedControls");
    if (menu.matches('[aria-expanded], [aria-haspopup], [tabindex], [aria-label]')) count("namedOrFocusable");
    if (menu.querySelector('iframe')) count("framePresent");
    if (menu.querySelector('img')) count("imagePresent");
    if (menu.closest('[data-view-name*="promo" i], [data-testid*="promo" i]')) count("promotionMarker");
    if (menu.closest('[data-view-name*="footer" i], footer')) count("footerMarker");
    if (menu.closest('[data-view-name*="advert" i], [data-testid*="advert" i]')) count("advertisingMarker");
    if (menu.closest('[data-view-name*="premium" i], [data-testid*="premium" i]')) count("premiumMarker");
    if (menu.querySelector('[aria-expanded="true"], [aria-controls], [aria-owns], [aria-haspopup], [popovertarget]')) {
      count("interactiveRefs");
    }
    for (const node of Array.prototype.slice.call(controls, 0, 24)) {
      count("controls");
      if (node.matches('[role="menuitem"]')) count("menuItems");
      if (node.matches('button, [role="button"]')) count("buttons");
      if (node.matches('div[tabindex="-1"], span[tabindex="-1"]')) count("negativeTabIndex");
      if (node.matches('div[role="menuitem"], span[role="menuitem"]')) count("wrappedMenuItem");
      if (node.matches('[tabindex="0"]')) count("focusable");
      if (node.matches('[role="link"]')) count("roleLinks");
      if (node.matches('input, select, textarea, summary, [role="option"], [contenteditable="true"]')) count("formControls");
      const label = (node.getAttribute("aria-label") || node.innerText || "").trim().slice(0, 96);
      if (label === "Advertise on LinkedIn") count("advertiseLabel");
      else if (/advertis|promot|pasang iklan|beriklan/i.test(label)) count("promotionLabel");
      else if (/premium|free trial|try for|coba gratis/i.test(label)) count("premiumLabel");
      else if (/manage|account|settings|kelola|akun/i.test(label)) count("accountLabel");
      else if (/privacy|terms|help center|about|accessibility/i.test(label)) count("footerLabel");
      else if (/^follow|^connect|^show all|^see all/i.test(label)) count("recommendationLabel");
      else if (/dismiss|close|not interested/i.test(label)) count("dismissLabel");
      else count(label ? "otherLabel" : "noLabel");
      if (!node.matches("a[href]")) {
        if (node.closest("a[href]")) count("insideLink");
        if (node.querySelector("a[href]")) count("aroundLink");
        continue;
      }
      count("links");
      let url;
      try { url = new URL(node.href); } catch { count("invalidLinks"); continue; }
      if (url.origin !== "https://www.linkedin.com" || url.username || url.password) count("externalLinks");
      else if (url.pathname === "/campaignmanager/accounts/") count("campaignAccounts");
      else if (url.pathname === "/campaignmanager/claim-promo/") count("claimPromo");
      else if (url.pathname === "/premium/products/") count("premiumProducts");
      else if (url.pathname.startsWith("/premium/")) count("otherPremium");
      else if (url.pathname.startsWith("/campaignmanager/")) count("otherCampaign");
      else if (/^\/(?:in|company|school)\//.test(url.pathname)) count("profileLinks");
      else if (/^\/(?:feed|posts|pulse|news)\//.test(url.pathname)) count("contentLinks");
      else if (/^\/(?:help|legal|accessibility)\//.test(url.pathname)) count("footerLinks");
      else {
        count("otherLinks");
        if (staticLink(node)) count("staticLinks");
        if (url.pathname.startsWith("/li/tscp/")) count("sponsoredLinks");
        else if (url.pathname.startsWith("/jobs/")) count("jobLinks");
        else if (url.pathname.startsWith("/learning/")) count("learningLinks");
        else if (url.pathname.startsWith("/redir/")) count("redirectLinks");
        else if (url.pathname.startsWith("/search/")) count("searchLinks");
        else if (url.pathname.startsWith("/mynetwork/")) count("networkLinks");
        else if (url.pathname.startsWith("/talent/")) count("talentLinks");
        else if (url.pathname.startsWith("/sales/")) count("salesLinks");
        else if (url.pathname.startsWith("/settings/")) count("settingsLinks");
        else if (url.pathname.startsWith("/notifications/")) count("notificationLinks");
      }
    }
  }

  // This independent sidebar is never a source of post evidence. Only known navigation
  // destinations qualify, and a new or modified link invalidates the whole exception.
  function linkRejection(node) {
    if (!node.matches('a[href][role="menuitem"][tabindex="0"]')) return "role";
    const label = (node.innerText || "").trim();
    if (!label || /account|manage|settings|sign[ -]?out|log[ -]?out|akun|kelola|pengaturan|keluar/i.test(label)) return label ? "account_label" : "empty_label";
    const url = new URL(node.href);
    if (url.origin !== "https://www.linkedin.com" || url.username || url.password || url.hash) return url.hash ? "fragment" : "origin";
    if (!/^\/(?:jobs\/|learning\/|events\/|groups\/|search\/results\/|business\/|advice\/|showcase\/|products\/|services\/|ads\/|li\/tscp\/sct(?:\/|$))/.test(url.pathname)) return "path";
    return /account|settings|admin|manage|auth|logout|urn:li:|\/feed\/update\/|\/posts\/|redirect|returnurl|destinationurl/i
      .test(decodeURIComponent(url.pathname + url.search)) ? "unsafe_destination" : null;
  }

  function staticLink(node) {
    return linkRejection(node) === null;
  }

  // This taxonomy is diagnostic only. Never emit a path segment, query key or label.
  function routeCategory(url) {
    if (!url) return "invalid";
    if (url.origin !== "https://www.linkedin.com" || url.username || url.password) return "external";
    const path = url.pathname.toLowerCase();
    if (path === "/") return url.hash ? "root_fragment" : url.search ? "root_query" : "root";
    if (/^\/li\/tscp\/sct(?:\/|$)/.test(path)) return "sponsored";
    if (/^\/(?:redir|redirect|adredirect|slink|li\/(?:track|tscp)|safety\/go)(?:\/|$)/.test(path)) return "redirect";
    if (/^\/(?:login|logout|authwall|checkpoint|uas|signup|psettings|mypreferences|mysettings|settings|account|accounts|me|manage|admin|notifications|messaging|mynetwork)(?:\/|$)/.test(path)) return "account";
    if (/^\/(?:in|school|company|pub|people)(?:\/|$)/.test(path)) return "profile";
    if (/^\/(?:feed|posts|pulse|news|video|newsletter|newsletters|comm|embed|preload)(?:\/|$)/.test(path)) return "content";
    if (/^\/(?:help|legal|accessibility|about|safety|transparency)(?:\/|$)/.test(path)) return "footer";
    const first = path.split("/", 2)[1];
    for (const category of ["jobs", "learning", "events", "groups", "search", "business", "advice",
      "showcase", "products", "services", "ads", "advertising", "ad", "ad-library", "campaignmanager",
      "sales", "talent", "premium", "li", "company-beta", "dashboard", "my-items", "games", "today",
      "recommendations", "skills", "marketplace", "directory", "home", "hiring", "recruiter", "voyager",
      "flagship-web", "opportunities", "post-a-job", "job-posting", "enterprise", "marketing", "content-hub"]) {
      if (first === category) return category;
    }
    if (/^\/(?:ad[-_]|ads|advert|sponsor|promot)/.test(path)) return "advertising_family";
    if (/^\/(?:job|career|hire|recruit)/.test(path)) return "employment_family";
    return "unknown";
  }

  function describeLink(node) {
    let url = null;
    try { if (node.matches("a[href]")) url = new URL(node.href); } catch { /* invalid */ }
    let rejection = "malformed";
    try { rejection = linkRejection(node) ?? "none"; } catch { /* keep closed */ }
    const flags = {
      role: node.matches('a[href][role="menuitem"][tabindex="0"]'),
      query: !!url?.search, fragment: !!url?.hash, slash: !!url?.pathname.endsWith("/"),
      depth: Math.min(6, url?.pathname.split("/").filter(Boolean).length ?? 0),
      redirect: /(?:redirect|returnurl|destination|[?&](?:url|target|next|continue|dest|link|to)=|https?(?:%3a|:))/i.test(url?.search ?? ""),
      account: /account|settings|admin|manage|auth|logout|sign[ -]?out|akun|kelola|pengaturan|keluar/i.test(
        [node.innerText, node.getAttribute("aria-label"), url?.pathname, url?.search].join(" ")),
      post: /urn(?::|%3a)li|\/feed\/update\/|\/posts\//i.test((url?.pathname ?? "") + (url?.search ?? "")),
    };
    return { route: routeCategory(url), rejection, ...flags };
  }

  async function probeSidebar(owner, visible) {
    const dialog = '[role="dialog"], [data-test-modal], .artdeco-modal';
    const sample = () => {
      const container = owner();
      const menus = [...document.querySelectorAll('[role="menu"]')].filter(node =>
        visible(node) && sidebarPromotionMismatch(node, dialog));
      const candidates = menus.filter(node => node.closest('main aside[aria-label="Sidebar"]'));
      const menu = candidates.length === 1 ? candidates[0] : null;
      const aside = menu?.closest('main aside[aria-label="Sidebar"]');
      const controls = menu?.querySelectorAll(actionSelector) ?? [];
      const nodes = Array.prototype.slice.call(controls, 0, 2);
      const separate = !!(aside && container && !aside.contains(container) && !container.contains(aside));
      const wrapper = !menu ? "ambiguous_or_missing" : !menu.isConnected ? "detached"
        : sidebarPromotionMismatch(menu, dialog) !== "action_shape" ? "unexpected_wrapper"
        : menu.matches('[aria-expanded], [aria-haspopup], [tabindex], [aria-label]') ? "named_or_focusable"
        : menu.querySelector('[aria-expanded], [aria-controls], [aria-owns], [aria-haspopup], [popovertarget], iframe, [onclick]') ? "interactive"
        : menu.contains(document.activeElement) ? "focused" : !container ? "owner_missing" : !separate ? "overlap"
        : controls.length !== 2 ? "control_count" : "none";
      const facts = {
        wrapper, separate, menus: Math.min(8, menus.length), controls: Math.min(8, controls.length),
        dialog: [...document.querySelectorAll(dialog)].some(node => visible(node)), links: nodes.map(describeLink),
      };
      return { facts, menu, aside, container, nodes,
        values: nodes.map(node => [node.href, node.innerText, node.getAttribute("aria-label")]) };
    };
    const a = sample();
    await new Promise(resolve => setTimeout(resolve, 160));
    const b = sample();
    const links = a.facts.links.map((link, i) => ({ ...link,
      stable: a.nodes[i] === b.nodes[i] && a.values[i].every((value, k) => value === b.values[i][k]) &&
        JSON.stringify(link) === JSON.stringify(b.facts.links[i]),
    }));
    return { ...a.facts, links,
      ownerStable: !!a.container && a.container === b.container,
      wrapperStable: !!a.menu && a.menu === b.menu && a.aside === b.aside &&
        a.facts.wrapper === b.facts.wrapper && a.facts.menus === b.facts.menus && a.facts.dialog === b.facts.dialog,
      pairStable: a.facts.controls === 2 && b.facts.controls === 2 && links.every(link => link.stable),
    };
  }

  function pinDetailSidebar(menu, container, dialogSelector) {
    const read = () => {
      if (!menu.isConnected || sidebarPromotionMismatch(menu, dialogSelector) !== "action_shape" ||
          menu.matches('[aria-expanded], [aria-haspopup], [tabindex], [aria-label]') ||
          menu.querySelector('[aria-expanded], [aria-controls], [aria-owns], [aria-haspopup], [popovertarget], iframe, [onclick]') ||
          menu.contains(document.activeElement)) return null;
      const aside = menu.closest('main aside[aria-label="Sidebar"]');
      if (!aside || aside.contains(container) || container.contains(aside)) return null;
      const links = menu.querySelectorAll(actionSelector);
      if (links.length !== 2 || !Array.prototype.every.call(links, staticLink)) return null;
      return { aside, links: [...links], hrefs: [...links].map(link => link.href) };
    };
    try {
      const initial = read();
      if (!initial) return null;
      return () => {
        try {
          const next = read();
          return next?.aside === initial.aside && next.links.every((node, i) =>
            node === initial.links[i] && node.href === initial.hrefs[i]);
        } catch { return false; }
      };
    } catch { return null; }
  }

  function sidebarPromotionMismatch(menu, dialogSelector) {
    // LinkedIn renders these inline promotions with menu semantics. Only the
    // verified single-link wrappers in the feed sidebar can be skipped.
    if (!menu.matches?.('div:not([id], [aria-labelledby], [aria-controls], [aria-owns])')) return "wrapper";
    if (!menu.closest('main aside[aria-label="Sidebar"]')) return "sidebar_scope";
    if (menu.closest(`nav, article, [role="article"], [role="listitem"], [popover], ${dialogSelector}`) ||
        menu.parentElement?.closest('[role="menu"]')) return "interactive_context";

    const actions = menu.querySelectorAll(actionSelector);
    if (actions.length !== 1 || !actions[0].matches('a[href]')) return "action_shape";
    try {
      const url = new URL(actions[0].href);
      if (url.origin !== "https://www.linkedin.com" || url.username || url.password) return "link_origin";
      if (url.pathname === "/campaignmanager/accounts/") {
        // Account management can share this path with the sidebar advertising CTA.
        const link = actions[0];
        return link.matches('[role="menuitem"]') && link.innerText.trim() === "Advertise on LinkedIn"
          ? null : "action_shape";
      }
      if (url.pathname !== "/campaignmanager/claim-promo/" && url.pathname !== "/premium/products/") return "link_path";
      return null;
    } catch {
      return "invalid_link";
    }
  }

  globalThis.AkuLinkedInPromotionPolicy = Object.freeze({ sidebarPromotionMismatch, countSidebarShape, pinDetailSidebar, probeSidebar });
})();
