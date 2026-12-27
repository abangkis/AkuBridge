import { AkuBridgeError, createTabLease } from "./bridge-runtime-policy.js";
import { suppressedLinkedInSignature } from "./managed-load-recovery-policy.js";
import { sourceAccessGranted } from "./source-access-policy.js";

// One attempt on a newly opened, owned Adaptive feed. The first delivery
// includes navigation and readiness. Keep the last two seconds for capture.
const minimumReloadMs = 5_000;
export function planFeedReload(payload, now = Date.now()) {
  const { source, adapterGrant: grant, adapterDelivery: frame } = payload;
  if (!["linkedin", "x"].includes(source) || payload.mode !== "catch_up" ||
      payload.captureVisibilityPolicy !== "adaptive_fidelity" || !payload.captureLeaseId ||
      payload.acquisitionRound !== 1 || payload.targetUrl || payload.foregroundAuthorized ||
      payload.sameTabMutationAllowed !== true || grant?.source !== source || grant.version !== 2 ||
      frame?.seq !== 1 || frame.final !== false || frame.usedKeys !== 0 || frame.usedMs !== 0 ||
      !(frame.remainingKeys > 0 && frame.remainingKeys <= grant.maxKeys) ||
      ![grant.browserMs, grant.deadlineMs, frame.expiresAtMs].every(Number.isSafeInteger)) return null;
  const until = Math.min(now + grant.browserMs, grant.deadlineMs, frame.expiresAtMs) - 2_000;
  return until - now >= minimumReloadMs ? { source, leaseId: payload.captureLeaseId, until } : null;
}

// This is evidence of a stalled view, never evidence of post ownership.
// A usable offscreen candidate belongs to the existing bounded reveal path.
function unidentifiedXSignature(r, page) {
  const n = r.visibleStructuralCandidateCount;
  const rejects = r.candidateRejections;
  if (r.state !== "feed_hydrating" || r.diagnosis !== "post_evidence_unhydrated" ||
      r.documentReadyState !== "complete" || r.feedRootPresent !== true || r.loadingIndicator !== false ||
      r.availability || r.recoveryHint || r.selectorCandidateCount !== 0 ||
      r.visibleSelectorCandidateCount !== 0 || r.windowVisibleSelectorCandidateCount !== 0 ||
      page?.complete !== true || page.route !== "feed" || page.notice ||
      page.documentNavigation?.httpStatus !== 200 || page.documentNavigation.matchesCurrent !== true ||
      page.documentNavigation.route !== "feed" || !(n > 0) || rejects?.visibleRejected !== n ||
      rejects.missingAuthor !== n || rejects.missingText !== n || rejects.missingPermalink !== n) return null;
  if (!Array.isArray(r.layout?.samples)) return null;
  const visible = r.layout.samples.filter(s => s?.visible === true);
  if (visible.length !== n || visible.some(s => s.tag !== "article" || s.busy !== false || s.hasTime !== false) ||
      !visible.some(s => s.articleLinks?.complete && s.articleLinks.distinctArticleStatusIDs > 1)) return null;
  return JSON.stringify([r.structuralCandidateCount, n, rejects.missingMediaOrQuote,
    visible.map(s => [s.childElementCount, s.articleLinks?.distinctArticleStatusIDs, s.hasMedia])]);
}

function signature(source, sample) {
  const page = sample.pageSample ?? sample.pageContext?.end;
  if (source === "x") return unidentifiedXSignature(sample, page);
  if (source !== "linkedin" || page?.documentNavigation?.matchesCurrent !== false ||
      sample.layout?.samples?.length !== sample.selectorCandidateCount) return null;
  return suppressedLinkedInSignature({ ...sample, pageContext: { end: page } });
}

export function xFeedStallProbe(startedAt, deadline) {
  let previous, since, last, samples = 0;
  return (sample, now) => {
    const current = signature("x", sample);
    if (!current || previous !== current || now < last || now - last > 500) {
      since = now;
      samples = 0;
    }
    previous = current;
    last = now;
    if (!current || deadline - now < minimumReloadMs) return null;
    samples++;
    if (now - startedAt >= 4_000 && samples >= 5 && now - since >= 1_500) {
      return { reason: "persistent_missing_identity", samples, stableMs: now - since };
    }
    return null;
  };
}

// Executed in Chrome's isolated world, in the pinned top document only.
// Do not navigate a user tab or change the current feed route.
function reloadIfStillHidden(url, latestStart) {
  if (window !== window.top || location.href !== url || document.readyState !== "complete" ||
      document.visibilityState !== "hidden" || document.hasFocus() ||
      [...document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], input[type="password"]')]
        .some(node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) ||
      Date.now() >= latestStart) return false;
  location.reload();
  return true;
}

function reloadedDocument(url) {
  return window === window.top && location.href === url && document.readyState === "complete" &&
    document.visibilityState === "hidden" && !document.hasFocus() &&
    performance.getEntriesByType("navigation")[0]?.type === "reload";
}

// Never issue a second request on a missing acknowledgement. A new, complete
// top document must independently prove a reload of the same URL.
export async function reloadStalledFeed({ chrome, managed, plan, lease, readiness, deadline, delay }) {
  const { source, leaseId } = plan;
  const { tabId, boundUrl, feedDocumentId } = lease;
  const start = Date.now();
  const latestStart = deadline - minimumReloadMs;
  const trigger = source === "linkedin" ? "persistent_hidden_feed" : "persistent_missing_identity";
  const evidence = { trigger, outcome: "skipped", elapsedMs: 0 };
  const skip = reason => ({ evidence: { ...evidence, reason, elapsedMs: Date.now() - start } });
  const initial = signature(source, readiness);
  const exact = source === "x" ? /^https:\/\/x\.com\/home(?:[?#]|$)/
    : /^https:\/\/www\.linkedin\.com\/feed\/foryou\/?(?:[?#]|$)/;
  if (!initial || readiness.earlyReturn?.reason !== trigger || !lease.opened || lease.source !== source ||
      !feedDocumentId || !exact.test(boundUrl)) {
    return skip("ineligible");
  }
  if (!Number.isSafeInteger(deadline) || deadline > plan.until || start >= latestStart) return skip("budget");
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("reload_deadline")), deadline - start);
  });
  const owned = operation => managed.withManagedFeed(source, leaseId, tabId, async tab => {
    if (tab.id !== tabId || tab.windowId !== lease.windowId || tab.url !== boundUrl ||
        tab.status !== "complete" || tab.pendingUrl || tab.discarded || !tab.active) return null;
    // A lost browser reply must not hold the serialized cleanup queue.
    return Promise.race([operation(tab), timeout]);
  }, { minimizedOnly: true });
  const fail = reason => {
    throw new AkuBridgeError("source_readiness_failed", "readiness",
      "The refreshed managed feed could not be verified.", { source,
        managedFeedReload: { ...evidence, outcome: "failed", reason, elapsedMs: Date.now() - start } });
  };
  let sent = false;
  async function perform() {
    if (!await sourceAccessGranted(chrome, source)) return skip("permission");
    if (Date.now() >= latestStart) return skip("budget");
    const response = await chrome.tabs.sendMessage(tabId, {
      type: "AKU_BROWSER_PROBE_SOURCE_READY", source, captureLayout: true,
    }, { documentId: feedDocumentId });
    const live = response?.readiness;
    if (!response?.ok || live?.source !== source || live.runtimeRevision !== readiness.runtimeRevision ||
        live.adapterVersion !== readiness.adapterVersion || signature(source, live) !== initial) {
      return skip("state_changed");
    }
    if (Date.now() >= latestStart) return skip("budget");
    const accepted = await owned(async () => {
      if (!await sourceAccessGranted(chrome, source) || Date.now() >= latestStart) return false;
      sent = true;
      const [ack] = await chrome.scripting.executeScript({
        target: { tabId, documentIds: [feedDocumentId] }, func: reloadIfStillHidden,
        args: [boundUrl, latestStart],
      }).catch(() => []);
      if (ack?.documentId === feedDocumentId && ack.frameId === 0 && ack.result === false) {
        sent = false;
        return false;
      }
      return true;
    });
    if (!accepted) return skip("guard");
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.windowId !== lease.windowId || tab.url !== boundUrl || tab.discarded || !tab.active ||
          (tab.pendingUrl && tab.pendingUrl !== boundUrl)) return fail("binding_changed");
      if (tab.status === "complete" && !tab.pendingUrl) {
        const [frame] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] }, func: reloadedDocument, args: [boundUrl],
        }).catch(() => []);
        if (frame?.frameId === 0 && frame.documentId && frame.documentId !== feedDocumentId) {
          if (frame.result !== true) return fail("unexpected_navigation");
          const fresh = await owned(current => current);
          if (!fresh || !await sourceAccessGranted(chrome, source)) return fail("owner_changed");
          if (Date.now() >= deadline) break;
          return { tab: fresh, lease: Object.freeze({ ...createTabLease(fresh, source, true, true),
            feedDocumentId: frame.documentId }), evidence: { ...evidence, outcome: "reloaded", elapsedMs: Date.now() - start } };
        }
      }
      await delay(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    return fail("document_timeout");
  }
  try {
    return await Promise.race([perform(), timeout]);
  } catch (error) {
    if (error instanceof AkuBridgeError) throw error;
    return sent ? fail("unverified") : skip("unavailable");
  } finally {
    clearTimeout(timer);
  }
}
