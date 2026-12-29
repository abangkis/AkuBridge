# Source adapters

[AkuBridge](../README.md) / Evidence and recovery

When a post is missing, first find the last thing the browser could prove.
An article on the page can lack a usable identity. A usable post can lack
a video. A captured post can be passed over later by Sidecar. These outcomes
need different fixes.

## Pick the right boundary

| Question | Owner |
| --- | --- |
| Which pages and permissions are eligible? | [Feed routes](../source-feed-routes.js), [access policy](../source-access-policy.js) and [catalog](../source-catalog.js) |
| Is the page ready and current? | [Navigation](../navigation-readiness-policy.js), [readiness](../capture-readiness-policy.js) and [freshness](../source-freshness-runtime.js) |
| Which article, author, words and assets belong together? | [Adapter registry](../source-adapter-runtime.js) and the source implementations below |
| How much can we observe? | [Bounded capture](../bounded-capture-policy.js), [quality](../capture-quality-policy.js) and the [v2 contract](https://github.com/abangkis/AkuBrowser/blob/main/contracts/bridge-contract-v2.md) |
| Is recovery permitted? | [Managed load policy](../managed-load-recovery-policy.js), [window ownership](../README.md#protect-the-readers-window) and remaining Sidecar grant |

Capture uses the existing feed route. A topic preference grants no search,
query submission, route change or additional source permission. Consult the
[route review](https://github.com/abangkis/AkuBridge/blob/0414ded2a45c98ccff0440658aa9c2f1ae9c5d6e/docs/discovery-route-review.md) for the reasons behind that limit.

| Source and entry | Hydration default (range) | Browser freshness | Worker verification |
| --- | --- | --- | --- |
| [X Home](../adapters/x-adapter.js) | 12 s (7–17) | `x-freshness-v2`, pending reveal | `x-worker-freshness-v1` |
| [LinkedIn feed](../adapters/linkedin-adapter.js) | 18 s (13–23) | `linkedin-freshness-v2`, pending reveal | `linkedin-worker-freshness-v1` |
| [Facebook Home](../adapters/facebook-adapter.js) | 25 s (20–30) | `facebook-freshness-v1` | Disabled |
| [Instagram Home](../adapters/instagram-adapter.js) | 15 s (10–20) | `instagram-freshness-v2`, settled current | `instagram-worker-current-v1` |

Sidecar accepts whole seconds within each range. Bridge clamps again.
Verification support describes a capability. Each owner must still grant
the action. On X and LinkedIn, a failed pending-content reveal stops at
`source_freshness`. A follow-up keeps its frontier and needs a matching
anchor. Never substitute the user's feed when a binding fails.

All four catalog entries declare one managed load recovery. Before replacing
a qualifying timed-out surface verify ownership and safe cleanup. Missing
proof, a second timeout or a user surface stops recovery. A same-tab
[managed feed reload](../managed-feed-reload.js) is a different operation.
On X and LinkedIn it needs a new, minimized, unfocused Adaptive feed, one
active managed tab, an eligible first delivery and explicit same-tab mutation.
Recheck permission, pinned document, stall and remaining time. Allow at least
five seconds for recovery and reserve two for capture. Require the same URL
in a newly proved document and run readiness again.

## X

1. Check `x_post_roots` for the outer row, article and quoted subtree.
   Support wrapped and legacy markup. Keep the author's own text, quote,
   reply cues and each object's media distinct. Conflicting status IDs
   cannot establish ownership.
2. Home freshness compares up to three visible primary IDs. Reordering,
   removal and engagement changes cannot prove a new post. A new managed
   feed can settle after 2.75 seconds of stable evidence. Missing IDs,
   advertisements or unstable observations keep the full check.
3. Inspect `readinessCandidateScroll.leadInPx`, `xContinuationStep` and
   `scrollDeltas` together. A verified landing can preserve the original
   endpoint even when snapshot zero becomes empty. A longer first
   continuation needs a matched live anchor, a **nonempty** repeated
   snapshot and a verified unseen post beyond the normal half step.
   Neither adjustment grants another scroll.
4. Reload Home only for the proved all-unidentified stall with competing
   IDs and no revealable offscreen post. Require five matching observations
   over 1.5 seconds, at least four seconds elapsed and no gap above 500 ms.

### Passive media

The DOM watcher, bounded page resolver and [response observer](../x-response-evidence-adapter.js)
can supply media for an exact `x:status:<id>`. Inspect only X's already
issued timeline and detail responses. Never initiate, replay or modify
those requests. Keep raw responses, operation URLs, post text, cookies and
account state out of the media channel. Revalidate identity, host, path and
limits at each boundary. Trusted post-root evidence may tolerate unknown
geometry. A URL alone is insufficient.

[Post media](../x-media-evidence-store.js) uses `pbs.twimg.com` or
`video.twimg.com`, up to 128 posts, four records per post, 30 minutes and
64 identities per lookup. This cache has a smaller limit than the 20 media
per captured block. [Avatar fallback](../x-avatar-evidence-store.js) keeps
only an allowed profile image and normalized status or handle keys for
seven days, up to 512 keys. Treat avatars as presentation only. Inspect
`x_response_graphql` and `passive_cache` when a missing item improves later.
Keep the exact status ID through MP4 and HLS recovery.

## LinkedIn

**Readiness.** Use one hydration budget across background observation and
activation. Distinguish a preload frame from a top-level `/feed/foryou/`
redirect. A stable, fully suppressed idle layout can permit a single
isolated move. Compare `linkedInReadiness` with `linkedInPaint.layoutEvidence`.
After a move, the bounded resize probe needs a pinned document. Only a
persistently suppressed redirect with three matching replies can proceed
to the one same-tab reload. Fresh-tab replacement stays disabled. Never
expand text through a control nested inside a link.

**Identity.** Prefer DOM links and source URNs. Revalidate the live post,
control and menu before reading a link or a bounded Embed dialog. Close
only the owned dialog. Never use Copy link or the clipboard. A verified
link may be reused from the immediately previous snapshot when the same
control has moved above both roots. Never chain reuse. The detail page
URL alone does not identify its article. Keep displayed relative times and
mark estimated UTC buckets with precision. Unknown publication stays null.

**Replies and Context.** Keep feed labels and avatars separate from the
author. `matchBasis=actor_profile` means the linked account matches.
It cannot identify which interaction caused feed placement. Preserve
observed comment/reply ancestry, prioritize usable bodies within eight
relations and record omitted matches on the first. Conflicts stay
references. Inspect `captureReason`, `commentReadErrorCount` and
`directContextStatus` independently of the underlying post.

A separately eligible Context request uses a new minimized observation
window in the capture session. Verify the top document. Never click,
scroll, sign in, invoke a model or borrow a reader tab. Stop on focus,
restoration, a move, another tab or document change. Preserve an adopted
tab. Check the result, cancellation, foreground and cleanup independently.

**Video.** Bind the verified permalink, one Video.js root, the live card
and the same asset before and after a request. For explicit **Recapture
video**, [single-cover recovery](../adapters/linkedin-embed-video.js)
can use a scoped `linkedInCoverFingerprint` on the first eligible background
delivery only. A blocked UGC permalink requires the same document, author
control and body. Allow one same-origin public Embed GET within 4.5 seconds
and 2,000,000 decoded bytes, without credentials, referrer, redirects or
live markup insertion. Reject authentication, ambiguous articles, changed
author, body, activity, player or case-sensitive cover. Choose the highest
declared resolution of one or two matching MP4s. Preserve the UGC identity.
See `publicEmbedCheck` for the last verified step.

**Timing.** In `linkedInTiming` use this command's duration. Readiness,
freshness, content and residual worker time are separate. Snapshot time
already includes permalink work. A `same_card` stop needs the next strip
covered by a complete captured card. A `repeated_frontier` continuation
also needs a matching position, ordered identity, author, text, kind and
time with no new card or loading. Missing spans stay unknown.

## Facebook

Prefer an explicit action anchor. Otherwise require a stable post link,
author and content. Reject nested stories, unrelated clips and comments
as primary content. Permit one managed empty-observation reload only while
readiness is incomplete. A verified empty feed or stable visible feed with
no admissible candidates stops immediately. Keep `/home.php` handling inside
the managed feed route.

Structured playback needs the same Facebook identity, poster and progressive
MP4 on an allowed `fbcdn.net` or `fbsbx.com` host. Bound script count,
bytes, depth, nodes and candidates. An unrelated playable URL cannot repair
a missing stream.

## Instagram

**Establish the article.** On a new ready managed Home feed, four stable
probes over 1.25 seconds can finish freshness early. Require the same visible
count, nonempty text fingerprint, position and visibility. Otherwise use the
3.5-second window. A verified hidden empty shell can move once after
1.5 seconds with up to seven seconds after the move. Keep the same document.

For one to five unlinked idle articles, require rendered media and a stable
stall. After the move, a bounded bootstrap scan can match a rendered byline
and asset to one native code and route. Check later records for reused
assets, owners, promotions and conflicting codes even after filling the
output. Hidden slides, nested posts and nonmatching owners cannot establish
a post. Keep degraded evidence explicit. In targeted recovery, accept
`/reels/{code}/` only for the exact case-sensitive requested shortcode.
Preserve carousel order and unresolved slides.

**Verify movement.** Compare `instagramScrollSelection` before and after
snapshot zero with `instagramScroll` deltas, validation, verified steps
and restoration. A scrollable ancestor does not establish the selected
root. Distinguish no movement from movement that returned to zero. A
bounded retry must keep the same document and scope. A blocked internal
root cannot fall through to window scrolling. A late mount check needs
remaining time and an identified, unseen post to justify continuation.

**Treat dialogs conservatively.** A dialog hidden by `display:none` can be
ignored. Native modals, focus ownership or uncertain visibility block the
scroll. After snapshot zero, only a newly managed, minimized, unfocused
first delivery with mutation authority may choose **Not Now** once for
an unambiguous notification prompt. Require both recognized English or
Indonesian controls, prompt focus, 350 ms plus settling time and revalidation
of the internal feed against a captured post. Never enable notifications
or interact with browser permission prompts. Preserve the first snapshot
on failure.

Read `dialogDiagnostic`, `notificationDiagnostic` and `notificationTiming`
as categories and relative times. Geometry, opacity and animation progress
cannot prove what appeared on the desktop.

**Rendering pilot (IG10).** Off by default. Only a supervised unpacked
development profile can arm it once. The grant expires after ten minutes
or host loss and is consumed by the first qualifying capture even on a miss.
It suppresses dismissal and tests at most one late move of the same tab.
Cancel before use or finish containment of a move already submitted. Check
`notificationRenderPilot` separately for transfer, rendering, hit testing,
focus and cleanup. Stop on interruption, focus change, lost document or
uncertain cleanup. An eligible button proves neither dismissal nor gain.
The [pilot procedure and diagnostic fields](https://github.com/abangkis/AkuBridge/blob/0414ded2a45c98ccff0440658aa9c2f1ae9c5d6e/docs/discovery-pilot.md)
preserve the full thresholds and comparison method.

## Test the boundary

Structured resolution runs alongside capture after freshness with a default
250 ms budget. Match by source identity in the [shared media processor](../media-post-processor.js).
Require HTTPS without credentials or a non-default port. Preserve signed
query serialization and drop fragments. Structured dimensions round positive
finite values up or down to the nearest integer and cap at 8192. X response
dimensions truncate. Check geometry separately. On failure preserve the
poster or native link. A single authorized hydration reread and post-local
alternate extractor cannot grant navigation, OCR or foreground access.

[SharedDOMEngine](../shared-dom-engine/) evaluates normalized observations.
Adapters gather data and controllers own sampling and storage. Change scope
on document, route, policy, adapter or measurement changes. Increase
`sampleSequence` within a scope. Bind quote fields to quote identities.
Use `probeFailed` at the failing level. Export only `result.diagnostic`.
Run `npm test` and `npm run build` inside that module for the matching
Node and browser artifacts and their hash manifest. See the
[complete example](https://github.com/abangkis/AkuBridge/blob/0414ded2a45c98ccff0440658aa9c2f1ae9c5d6e/shared-dom-engine/README.md).

From AkuBridge, run offline checks against ordinary, empty, degraded,
changed-identity and conflicting-ownership fixtures.

```powershell
node --test --test-isolation=none test/adapter-results.test.mjs test/source-adapter-conformance.test.mjs test/capture-quality-policy.test.mjs test/bounded-capture-policy.test.mjs test/source-adapter-runtime.test.mjs
node --test --test-isolation=none test/x-source-readiness.test.mjs test/linkedin-continuation.test.mjs test/linkedin-embed-video.test.mjs test/linkedin-recovery-binding.test.mjs
```

Compare with [the paired Sidecar fixtures](https://github.com/abangkis/AkuBridge/blob/0414ded2a45c98ccff0440658aa9c2f1ae9c5d6e/docs/adapter-cleanup.md).
For a live comparison use equivalent authorized runs. Measure added organic
keys, first selections on continuation, incremental time and cleanup separately.
A first observation within a run cannot establish cross-run freshness.

**Back** · [Capture diagnostics](../README.md#read-diagnostics) · [Prior verification](https://github.com/abangkis/AkuBridge/blob/0414ded2a45c98ccff0440658aa9c2f1ae9c5d6e/docs/adapter-verification.md)
