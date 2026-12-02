(() => {
  function isPromotedPost(lines) {
    return lines.some((line) => /\bPromoted\b/i.test(line));
  }

  function sidebarPromotionMismatch(menu, dialogSelector) {
    // LinkedIn renders these inline promotions with menu semantics. Only the
    // verified single-link wrappers in the feed sidebar can be skipped.
    if (!menu.matches?.('div:not([id], [aria-labelledby], [aria-controls], [aria-owns])')) return "wrapper";
    if (!menu.closest('main aside[aria-label="Sidebar"]')) return "sidebar_scope";
    if (menu.closest(`nav, article, [role="article"], [role="listitem"], [popover], ${dialogSelector}`) ||
        menu.parentElement?.closest('[role="menu"]')) return "interactive_context";

    const actions = menu.querySelectorAll('a, button, input, select, textarea, summary, [role^="menuitem"], ' +
      '[role="option"], [role="link"], [role="button"], [role="menu"], [popover], [contenteditable="true"], [tabindex]');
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

  globalThis.AkuLinkedInPromotionPolicy = Object.freeze({ isPromotedPost, sidebarPromotionMismatch });
})();
