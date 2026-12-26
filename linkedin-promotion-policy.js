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
  function staticLink(node) {
    if (!node.matches('a[href][role="menuitem"][tabindex="0"]')) return false;
    const label = (node.innerText || "").trim();
    if (!label || /account|manage|settings|sign[ -]?out|log[ -]?out|akun|kelola|pengaturan|keluar/i.test(label)) return false;
    const url = new URL(node.href);
    if (url.origin !== "https://www.linkedin.com" || url.username || url.password || url.hash) return false;
    if (!/^\/(?:jobs\/|learning\/|events\/|groups\/|search\/results\/|business\/|advice\/|showcase\/|products\/|services\/|ads\/|li\/tscp\/sct(?:\/|$))/.test(url.pathname)) return false;
    return !/account|settings|admin|manage|auth|logout|urn:li:|\/feed\/update\/|\/posts\/|redirect|returnurl|destinationurl/i
      .test(decodeURIComponent(url.pathname + url.search));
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

  globalThis.AkuLinkedInPromotionPolicy = Object.freeze({ sidebarPromotionMismatch, countSidebarShape, pinDetailSidebar });
})();
