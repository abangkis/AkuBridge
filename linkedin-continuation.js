// Isolated-world state belongs to one live feed document. No post text or
// identifiers are sent to the worker as recovery diagnostics.
(() => {
  if (globalThis.AkuLinkedInContinuation) return;
  const linkedInIdentity = block => globalThis.AkuBoundedCapturePolicy.linkedInIdentity(block);
  const compatiblePosts = (a, b) => globalThis.AkuBoundedCapturePolicy.compatiblePosts(a, b);
  let checkpoint;
  let expiry;

  function remember(payload, snapshots, url, root, keyOf, history = []) {
    clearTimeout(expiry);
    const grant = payload.adapterGrant;
    checkpoint = {
      grant: grant.grantId, lease: payload.captureLeaseId, root, url,
      nextSeq: payload.adapterDelivery.seq + 1, history,
      finalY: snapshots.at(-1)?.scrollY,
      finalCount: snapshots.at(-1)?.blocks.length,
      finalHasAd: snapshots.at(-1)?.blocks.some(block => block.presentation?.adEvidence),
      entries: snapshots.flatMap(snapshot => snapshot.blocks.map(block => ({
        y: snapshot.scrollY, key: keyOf(block), id: linkedInIdentity(block),
      }))),
    };
    expiry = setTimeout(() => { checkpoint = null; }, Math.max(0, Math.min(95000, grant.deadlineMs - Date.now())));
  }

  // Only a unique, exact author + substantial text match can bridge a loss
  // of native identity. A different native ID is never a fallback match.
  function match(anchors, history, blocks) {
    const observed = blocks.map(linkedInIdentity);
    for (const a of anchors) {
      if (a.native && observed.some(b => b.native === a.native)) return "native";
    }
    for (const a of anchors) {
      const matches = observed.filter(b => compatiblePosts(a, b));
      if (matches.length !== 1 || (a.native && matches[0].native)) continue;
      const ids = new Set([...history, ...observed].filter(b => compatiblePosts(a, b))
        .map(b => b.native).filter(Boolean));
      if (ids.size <= 1) return "author_text";
    }
    return null;
  }

  function begin(payload, plan, io) {
    const saved = checkpoint;
    checkpoint = null;
    clearTimeout(expiry);
    const { startScrollY = null, anchorKeys = [], settleMs } = plan.continuation ?? {};
    const trace = { requestedY: startScrollY, reachedY: null, ready: false,
      candidates: 0, native: 0, textOnly: 0, probes: 0, adjustments: 0, match: null, reason: null };
    const fail = reason => {
      trace.reason = reason;
      const error = new Error("The linkedin follow-up frontier no longer matched the prior observation.");
      error.continuation = { ...trace };
      throw error;
    };
    function guard() {
      if (!saved || saved.grant !== payload.adapterGrant.grantId || saved.lease !== payload.captureLeaseId)
        fail("checkpoint_missing");
      if (saved.nextSeq !== payload.adapterDelivery.seq) fail("sequence_mismatch");
      if (!io.sameFeed(saved.url, saved.root)) fail("feed_changed");
      if (io.now() >= io.deadline) fail("deadline");
    }
    guard();
    const history = saved.history.concat(saved.entries.map(e => e.id));
    const anchors = saved.entries.filter(e => {
      if (e.y !== startScrollY) return false;
      if (anchorKeys.includes(e.key)) return true;
      // Sidecar may have promoted a text-only block during reconciliation.
      // Never substitute a different native ID on the strength of text.
      if (e.id.native) return false;
      const aliases = new Set(history.filter(id => id.native && compatiblePosts(e.id, id)).map(id => id.native));
      return aliases.size === 1 && anchorKeys.includes([...aliases][0]);
    }).map(e => e.id);
    if (!anchors.length) fail("unbound_anchor");

    function inspect(blocks) {
      guard();
      trace.reachedY = Math.round(io.position());
      trace.ready = io.ready();
      trace.candidates = blocks.length;
      trace.native = blocks.filter(b => b.platformId || b.permalink).length;
      trace.textOnly = blocks.length - trace.native;
      trace.match = match(anchors, history, blocks);
      return trace.match;
    }

    // Passive checks never trigger permalink recovery, expansion or model
    // work. Reserve the normal snapshot for definitive verification.
    async function seek() {
      if (io.now() + 250 >= io.deadline) fail("deadline");
      const offset = Math.max(1, Math.round(io.height() * 0.35));
      const positions = [...new Set([startScrollY, Math.max(0, startScrollY - offset), startScrollY + offset])];
      const until = Math.min(io.deadline - 250, io.now() + settleMs + 900);
      for (const [i, y] of positions.entries()) {
        guard();
        if (i && (io.now() + 200 >= until || trace.adjustments >= plan.scrolls)) break;
        if (i) trace.adjustments++;
        io.scroll(y);
        const end = Math.min(until, io.now() + (i ? 420 : settleMs));
        for (let poll = 0; poll < 5 && io.now() < end; poll++) {
          await io.sleep(Math.min(180, end - io.now()));
          guard();
          trace.probes++;
          if (inspect(io.peek()) && trace.ready) {
            if (io.now() + 250 >= io.deadline) fail("deadline");
            return;
          }
        }
      }
      guard();
      // A collapsed post can need the normal extraction at the original
      // checkpoint. Never accept an adjacent viewport without proof.
      if (trace.adjustments) {
        io.scroll(startScrollY);
        if (io.now() + 430 >= io.deadline) fail("deadline");
        await io.sleep(180);
        guard();
      }
    }

    return {
      seek, guard, trace, history,
      repeatedFrontier(snapshot) {
        guard();
        if (trace.reason !== "verified" || !io.ready() || !snapshot.blocks.length) return false;
        const lastY = saved.finalY;
        if (saved.finalHasAd || snapshot.blocks.length !== saved.finalCount) return false;
        const previous = saved.entries.slice(-saved.finalCount);
        if (!Number.isFinite(lastY) || Math.abs(snapshot.scrollY - lastY) > 2 ||
            Math.abs(io.position() - lastY) > 2) return false;
        return snapshot.blocks.every((block, index) => {
          const id = linkedInIdentity(block);
          const prior = previous[index].id;
          return id.native && id.strong && !block.presentation?.adEvidence &&
            prior.native === id.native && prior.fallback === id.fallback &&
            prior.kind === id.kind && prior.published === id.published;
        });
      },
      verify(blocks) {
        if (!inspect(blocks) || !trace.ready)
          fail(!trace.ready ? "not_ready" : blocks.length ? "identity_mismatch" : "no_candidates");
        trace.reason = "verified";
      },
    };
  }
  globalThis.AkuLinkedInContinuation = Object.freeze({ remember, begin });
})();
