(() => {
  if (globalThis.AkuXReplyDiagnostics) return;

  const domOutcomes = new Set(["not_checked", "missing", "marker_only", "ambiguous", "parent_found", "error"]);
  const lookupOutcomes = new Set(["not_checked", "unavailable", "miss", "expired", "hit", "error", "deadline"]);
  const observerFlags = ["observerReady", "fetchHookActive", "xhrHookActive"];
  const observerCounts = ["graphqlResponseCount", "filteredOperationCount", "unsuccessfulResponseCount"];
  const responseCounts = ["observedResponseCount", "parsedResponseCount", "rejectedResponseCount"];
  const countKeys = [...observerCounts, ...responseCounts];
  const emptyCounts = () => Object.fromEntries(countKeys.map(key => [key, 0]));

  function createObserver() {
    const value = {
      ...Object.fromEntries(observerFlags.map(key => [key, false])),
      ...emptyCounts(),
      messagesReceived: 0, messagesRejected: 0,
      acceptedCandidateCount: 0, acceptedAvatarCandidateCount: 0, acceptedPersistentAvatarCount: 0,
      acceptedReplyCandidateCount: 0, lastCandidateCount: 0, lastMediaCount: 0, lastAvatarCount: 0,
      lastTraversedNodeCount: 0, lastBounded: false,
    };
    return Object.freeze({
      rejected() {
        value.messagesReceived++;
        value.messagesRejected++;
      },
      accepted(diagnostics, { media, avatars, replies }) {
        value.messagesReceived++;
        for (const key of [...observerFlags, ...observerCounts]) {
          if (Object.hasOwn(diagnostics, key)) value[key] = diagnostics[key];
        }
        for (const key of responseCounts) value[key] = diagnostics[key] ?? 0;
        value.lastCandidateCount = diagnostics.candidateCount ?? 0;
        value.lastMediaCount = diagnostics.mediaCount ?? 0;
        value.lastAvatarCount = diagnostics.avatarCount ?? 0;
        value.lastTraversedNodeCount = diagnostics.traversedNodeCount ?? 0;
        value.lastBounded = diagnostics.bounded === true;
        value.acceptedCandidateCount += media;
        value.acceptedAvatarCandidateCount += avatars;
        value.acceptedReplyCandidateCount += replies;
      },
      persistentAvatars(count) { value.acceptedPersistentAvatarCount += count; },
      snapshot: runtimeRevision => Object.freeze({ runtimeRevision, ...value }),
    });
  }

  function lookup(runtime, candidateId) {
    try {
      if (typeof runtime?.lookupReplyTarget === "function") return runtime.lookupReplyTarget(candidateId);
      if (typeof runtime?.lookupReplyTo !== "function") return { status: "unavailable", parentId: null };
      const parentId = runtime.lookupReplyTo(candidateId);
      return { status: parentId ? "hit" : "miss", parentId };
    } catch {
      return { status: "error", parentId: null };
    }
  }

  function mergeOutcome(post) {
    if (post?.presentation?.directContextStatus === "ambiguous") return "ambiguous";
    const relations = Array.isArray(post?.directContext) ? post.directContext : [];
    const replies = relations.filter(relation => relation?.kind === "replies_to");
    const exact = replies.find(relation => relation.target?.kind === "post" && /^\d{5,30}$/.test(relation.target.id));
    if (exact?.provenance === "observed_dom") return "retained_dom";
    if (exact?.provenance === "observed_response") return "retained_response";
    return replies.length ? "unresolved" : "no_relation";
  }

  function createReport() {
    const recorder = globalThis.AkuDiagnosticRecorder?.create("x_reply_capture");
    if (!recorder) return null;
    const candidates = [];
    return Object.freeze({
      record({ snapshotIndex, id, dom, lookupStatus, post, budgetSkipped = false }) {
        if (candidates.length === 64) {
          recorder.incomplete();
          return;
        }
        recorder.advance("candidate_outcome");
        candidates.push(Object.freeze({
          snapshotIndex, candidateId: "x:status:" + id,
          dom: domOutcomes.has(dom) ? dom : "not_checked",
          lookup: lookupOutcomes.has(lookupStatus) ? lookupStatus : "not_checked",
          merge: budgetSkipped ? "budget_skipped" : mergeOutcome(post),
        }));
      },
      snapshot() {
        if (!candidates.length) return null;
        recorder.completed("candidate_outcome");
        return { schema: "aku.x.reply-diagnostics.v1", complete: recorder.snapshot().complete, candidates: candidates.slice() };
      },
    });
  }

  function serializeBridgeRequest(payload) {
    const body = JSON.stringify(payload);
    const observation = payload.observation;
    const coverage = observation?.coverage;
    // Match the existing Sidecar JSON reader. The optional report gives way
    // whenever including it would take the request beyond the reader's limit.
    const maxBytes = 1_000_001;
    if (!coverage?.xReplyDiagnostics || body.length * 3 <= maxBytes ||
        new TextEncoder().encode(body).byteLength <= maxBytes) return body;
    const { xReplyDiagnostics: _omitted, ...rest } = coverage;
    return JSON.stringify({ ...payload, observation: { ...observation, coverage: rest } });
  }

  globalThis.AkuXReplyDiagnostics = Object.freeze({ createObserver, createReport, lookup, serializeBridgeRequest });
})();
