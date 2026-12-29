# AkuBridge

Current source candidate identity: **`0.9.100`** / Chrome manifest
**`0.9.100.0`** / runtime **`source-adapters-v227`**.

The source candidate is pinned by AkuBrowser/contracts/source-candidate-identity.json.
It does not qualify an installed or published release; historical release
manifests and acceptance receipts keep their recorded identities.

### LinkedIn comment observation in v218

An eligible Context request uses a separate minimized window in the Browser
capture session. It never borrows a feed, a reader tab or the app host. A
selected tab in that window is expected. Focus, restoration, a move, another
tab or a changed document ends observation and preserves the reader's tab.
Only the verified top document receives the read request. No provider call,
click, scrolling or automatic sign-in is involved.

The split response reports phase, reason, elapsed milliseconds and cleanup.
A preserved tab is intentionally left alone. Failed or pending cleanup needs
a window check. After dev activation, verify both a normal lookup and a panel
close on a post with a verified actor reference. Check the foreground window,
the Context result and any remaining tab separately.

### Instagram dialog diagnostics in v215

When a dialog blocks a feed scroll, `dialogDiagnostic` describes the blocker
on the existing selection or scroll probe. It includes a category, the evidence
used (`label` or `prompt`), a coarse focus target, role, modal attribute,
viewport geometry class, and a button count capped at eight. A box in the
viewport does not establish visibility to the user.

The probe checks a fixed English and Indonesian allowlist, up to 160 nodes
and 128 characters per label. It skips nested dialogs, articles and editable
content. Unrecognized or conflicting prompts stay `unknown`. No label, page
text, input value, identifier, URL or exception message is copied into the
diagnostic. The guard decides whether to block before classification. The
probe never clicks, dismisses or authorizes scrolling.

### Instagram notification deferral during managed capture

After the first Home snapshot, the adapter can choose **Not Now** once on
a focused, unambiguous Instagram notification prompt. It requires a new,
minimized, unfocused managed capture window, a leased first delivery with
same-tab mutation enabled, and a verified pair of English or Indonesian
buttons. Browser permission dialogs and reader tabs are outside this path.
The adapter never chooses the enable action or changes browser permissions.

The original budget must allow up to 350 ms for dismissal plus scroll
settling. The first snapshot survives failure. Only a newly verified internal
scroll root with a matching captured post can advance. A blocked or changed
context cannot fall back to window scrolling. Inspect
`instagramScrollSelection.notificationPrompt` alongside the before/after
probes and verified steps. A deferred prompt alone does not prove feed gain.
For a notification blocker, inspect the optional
[`notificationDiagnostic` fields](docs/discovery-pilot.md#instagram-notification-diagnostics)
to distinguish a skipped action, a failed control check and an unsuccessful
click. Older `unverified` records cannot establish which check failed.

For the first capture of a newly opened adaptive Instagram Home feed,
[`notificationTiming`](docs/discovery-pilot.md#instagram-notification-timing-ig9)
compares the first observed dialog and prompt with existing minimize calls
and readbacks. The passive probe runs in the isolated world and exports
only relative timing and categories. It cannot establish a painted frame
or authorize dismissal.

The [IG10 development pilot](docs/discovery-pilot.md#instagram-rendering-pilot-ig10)
can move the same managed tab once after a verified stall. It starts off.
The trial checks button eligibility without dismissing the prompt. A window
may briefly appear even when Chrome keeps keyboard focus elsewhere.

### Instagram article matching in v214

Partial Home recovery checks that the byline and post media belong to the
same article and are rendered. A hidden slide, a nested post or an asset
outside the visible article cannot establish its identity. The same bounded
scan checks later records for conflicting codes, owners, routes, promotions
and reused assets even after filling the five output slots. Conflicted posts
are dropped. Native links can still arrive during the original wait.

### Managed feed recovery in v213

LinkedIn can check a persistently hidden layout earlier after a managed
window move. Instagram can recover mounted posts whose links never hydrate
and scroll a verified vertical feed past dormant dialog elements. These
paths use the existing capture grant and do not change the ranking policy.
LinkedIn also skips text expansion and collapse controls inside links.
If a feed changes document, the last attempted control is recorded as
a category without the link, post text or document identifier.

### Structured media cleanup in v212

LinkedIn, Instagram and Facebook share dimension normalization and strict
URL parsing. Each adapter retains its own host, format and ownership rules.
See [the offline comparison](docs/adapter-cleanup.md).

### LinkedIn single-cover recovery in v211

When the public article lacks an actor wrapper, the adapter requires one
named LinkedIn profile link before the post body. Its normalized author must
match the pinned control on the live post and the stored digest below.
The adapter never follows the profile link. The bounded `publicEmbedCheck`
field identifies the last stage reached (`response`, `structure`, `activity`,
`player` or `content`) without recording the link, author or public HTML.

Only an explicit **Recapture video** request can supply a scoped
`linkedInCoverFingerprint`. The LinkedIn adapter can use it in the initial
managed background tab if the requested UGC post lacks a verified detail
permalink and an existing menu prevented ordinary recovery. The original post
element, author control and body must remain bound to the same document.
A redelivered message, source-tab retry or foreground job is ineligible.

The adapter issues at most one same-origin GET to the corresponding public
Embed. Credentials and referrer are omitted. Redirects, authentication gates,
non-HTML responses, over 2,000,000 decoded bytes or an expired budget stop
the lookup. The request has at most 4.5 seconds within the capture budget.
The HTML stays in a detached template. No nodes are inserted in the page.

One article, one player and one poster must agree with the requested card.
The metadata, player ancestry and post link must agree on the activity.
The adapter compares the complete normalized post text and author together
with the case-sensitive cover key against the scoped digest. It accepts one
or two progressive MP4 renditions of that same asset and selects the highest
declared resolution. It returns the observed activity and its proof to the
store. The original UGC identity remains unchanged. Feed capture, passive
probes and headless collection do not invoke this lookup.

Run `node --test test/linkedin-embed-video.test.mjs test/linkedin-recovery-binding.test.mjs`
for the synthetic request, response and owner checks.

### Earlier LinkedIn detail and feed behavior

For a LinkedIn detail recapture, v200 pins the top-level document and looks
for the post enclosing the interaction controls. The requested post and page
must match. An unidentified card may attempt bounded permalink recovery, but
the page URL alone never proves ownership. Feed discovery remains separate.

LinkedIn feed video acquisition in v199 carries the live, verified permalink
proof into the media lookup when the post lacks a direct anchor. The lookup
requires one owned Video.js root and rechecks the post, player and video
after the bounded request. The response stays local to the capture. Ambiguous
matches retain the original card and unresolved playback status.

Runtime v73 adds bounded background command dispatch for AkuBrowser Auto
Update. After a trusted local AkuBrowser page configures the loopback endpoint
and Bridge token, the MV3 service worker polls once per minute for a persisted
pending command. It runs the same claim/observation/failure contract as page
dispatch, clears rejected credentials, retains a managed capture lease across
bounded follow-up commands, and releases each Bridge-owned source surface when
acquisition is finished and Candidate Evaluation begins. Terminal session
cleanup remains an idempotent fallback. The same bounded poll refreshes the
authenticated capability heartbeat so a restarted Sidecar can recover Bridge
readiness without requiring an open AkuBrowser page.

Source readiness is registry-driven. Sidecar commands may tune each source's
hydration wait in whole seconds inside that source's fixed default +/- 5 second
window; AkuBridge clamps the value again before using it.

AkuBridge is the read-only Chrome extension used by AkuBrowser to collect a bounded set of visible observations from X, LinkedIn, Facebook, or Instagram.

## Installation and connection recovery

Use the [Windows installation guide](https://github.com/abangkis/AkuBrowser/blob/main/docs/windows-installation.md)
for the installed app. Its launcher loads the packaged extension. Sidecar
owns setup, provider readiness and the local API. AkuBridge communicates
over authenticated loopback and has no native messaging permission.
The dedicated UI reader extension owns article activation.

In development, load this checkout once in the dedicated capture profile.
Check the Bridge origin, heartbeat and runtime revision before requesting a
cooperative reload. If the loaded module differs from source after an upgrade,
check both the worker entry and Chrome manifest build number. A successful
feed Update is separate from software installation.

## OpenAI Build Week role

During OpenAI Build Week, AkuBridge expanded from the early X/LinkedIn
prototype into a three-source adapter registry with bounded Facebook capture,
shared quality validation, freshness recovery, media acquisition, quiet capture
surfaces, and explicit tab/window lifecycle ownership. Codex accelerated live
DOM diagnosis, contract design, implementation, and regression-test creation.

AkuBridge remains deliberately read-only. It observes and normalizes source
evidence, but it never decides relevance, calls the reasoning model, performs
social writes, or controls Timeline selection. See the
[final project story](https://github.com/abangkis/AkuBrowser/blob/main/docs/openai-build-week-submission.md)
and [Build Week evidence](https://github.com/abangkis/AkuBrowser/blob/main/BUILD_WEEK.md).

## Current source-adapter architecture

X, LinkedIn, Facebook, and Instagram DOM knowledge is separated behind one revisioned adapter
registry. The adapters are source-specific parsers, but they do not construct
or validate the complete bridge observation by themselves.

### Capture ownership and compatibility

Sidecar projects `run.captureCollector` for lifecycle decisions. The Bridge
reads that field in [capture-surface-lifecycle-policy.js](capture-surface-lifecycle-policy.js)
and [background-lease-release.js](background-lease-release.js). A session can
contain more than one collector. Known non-Bridge runs skip source cleanup.
Terminal sessions containing exclusively non-Bridge runs retire the lease
without requesting a browser window release.

| Run label | Owner and supported behavior |
| --- | --- |
| `bridge` | Browser capture uses the extension across all four sources. The Bridge visibility policy can use a managed Quiet window or an Adaptive tab. |
| `browser_quiet_hidden` | Sidecar owns the hidden Quiet worker. Its current grants allow X and Facebook, with hover evidence only on Facebook. It cannot request freshness mutations. |
| `native_pilot` | Sidecar projects this owner for native X and Instagram runs, including Daily plans. X can probe freshness. Instagram can also refresh and expand content within its granted scope. |
| `headless` | Retained for older session records, including the legacy Daily fallback. Never select a new collector from this label. |

Missing or unknown ownership keeps the conservative Browser cleanup path.
Tab ownership checks still apply. The hidden Quiet worker and the Bridge
`quiet` visibility policy have separate owners. For worker permissions see
AkuSidecar `internal/collection/workerassets/shared/capture-capabilities.mjs`.
For historical projection see `internal/store/session_read_model.go` and the
session and recapture reopen tests in `internal/store/session_compatibility_test.go`.

The `HeadlessChrome` checks in `content-script.js` describe the user agent
and client hints observed during navigation. Neither field selects a collector.
Sidecar's `shared/capture-diagnostics.mjs` reads both the older `aku.headless-*`
schemas and the current `aku.capture-*` schemas. It prefers `workerNavigation`
and falls back to `headlessNavigation` when reading historical evidence.

### Adapter contracts

The registry publishes `freshness.version` as `freshnessVersion`. Sidecar's
`shared/source-freshness-contract.mjs` reads `freshness.verification` from
the same adapter assets. The owner must separately permit each action.

| Adapter | Browser strategy | Worker verification | Pending-content reveal |
| --- | --- | --- | --- |
| X | `x-freshness-v2` | `x-worker-freshness-v1` | Yes |
| LinkedIn | `linkedin-freshness-v2` | `linkedin-worker-freshness-v1` | Yes |
| Instagram | `instagram-freshness-v2` | `instagram-worker-current-v1` | No. Uses `settled_current` |
| Facebook | `facebook-freshness-v1` | Disabled | No |

On X Home, the Windowed adapter checks up to three visible primary post IDs.
Engagement edits, reordered cards and removals do not prove that another post
arrived. A newly opened, managed feed can finish after 2.75 seconds of stable
observations. Missing or conflicting IDs, ads and unstable samples keep the
3.5-second window. A pending control still requires explicit same-tab permission
and a new post ID that remains visible after settling. Follow-ups keep their
frontier without another wake or reveal. Worker verification is unchanged.

Two adjustments use the existing half-viewport scroll plan on managed X Home.
The readiness scroll can leave more of the preceding feed visible by moving a
verified card to the middle of the viewport. Only a confirmed landing can add
the saved distance to the next scheduled step. On the first continuation,
the adapter can advance one viewport when a live anchor matches, the snapshot
is entirely repeated and a verified unseen post lies beyond the normal step.
Nearby or uncertain candidates keep the normal distance. Inspect
`readinessCandidateScroll.leadInPx`, `xContinuationStep` and `scrollDeltas`
together. Neither adjustment adds scrolls, refreshes or acquisition rounds.

Instagram Bridge can finish freshness checks early on the first round of a
new managed feed that passed readiness. The visible candidate count, nonempty
text fingerprint, scroll position and document visibility must remain stable
for 1.25 seconds across at least four probes. Missing or inconsistent evidence
keeps the 3.5-second window. Feed changes and pending signals take precedence.
The receipt records `stable_new_feed` without storing fingerprint text.

A continuously hidden, verified empty Instagram feed may move once after
1.5 seconds in a newly opened isolated window. The post-move hidden-shell
wait stays at seven seconds. A declined move retains the original deadline.
The same document and feed URL must survive the move.

On the first managed Instagram Home delivery, a complete but unlinked
feed can also qualify for the move. One to five idle articles, visible
post media and zero native links must persist for 1.5 seconds. After
another 1.5 seconds in the same pinned document, a single bounded scan
can match bootstrap records to visible articles by profile and CDN asset.
Only a unique match with a native post code and verified route can enter
the degraded snapshot. A miss leaves the remaining wait for normal links.
The scan has a one-second limit and reserves the last second for capture.

Instagram checks for dialogs before advancing the feed and again after
scroll settlement. Only a dialog under `display:none` on itself or an
ancestor can be ignored. Native modals, focused dialogs and uncertain
states block scrolling. For `owns_focus_or_feed`, two booleans distinguish
the active control from the Home container without storing DOM details.
A blocked internal feed cannot fall through to
a window scroll. An interrupted move restores its original coordinates.

LinkedIn, Instagram and Facebook structured video evidence converts positive
finite dimensions to the nearest integer and caps each at 8192. Other values
become zero. The three adapters currently implement this rule locally.
X response evidence truncates fractions before applying the same cap.
`bounded-capture-policy.js` applies a separate geometry admission check, so
a normalized dimension alone cannot establish that media is usable.

Regression coverage lives in [the registry tests](test/source-adapter-runtime.test.mjs),
[X response fixtures](test/x-response-evidence-adapter.test.mjs) and
[lease integration tests](test/capture-window-runtime.test.mjs). The paired
changes are AkuBridge `3c22709` and `de201c9` with AkuSidecar `a92fb77` and
`13200fd`. These tests use offline fixtures and do not establish live feed readiness.

### X feed markup recovery, 8 November 2026

DevTools on the Windowed capture profile showed rendered X posts under `main article`
with an immediate `role="link"` wrapper whose `data-href` held the status route.
The legacy `tweet`, `User-Name`, and `tweetText` markers were absent. Adapter
`x-dom-v24` retains the legacy selectors and recognizes the wrapped format using
a validated X status route, a matching author, and authored text or media/quote
evidence. Nested quoted posts retain their own identity and content. An empty
wrapper remains a rejected readiness candidate.

Offline validation covered both formats, nested quotes, media-only posts, and
placeholders. One live Windowed batch used `x-dom-v24`, reached `feed_ready`,
evaluated four X candidates, and stored one timeline item with smart dedup
enabled. Native X and Native Instagram were disabled. This receipt covers one
Windowed batch. Worker admission was outside that test. Sidecar accepted the
development heartbeat and reported a version warning because its release
reference still listed `x-dom-v23`.

```mermaid
flowchart LR
    V["Generic visibility orchestrator<br/>Quiet or Adaptive"] --> DOM["Rendered source DOM"]
    DOM --> XA["X adapter<br/>x-dom-v26<br/>x-freshness-v2<br/>x-media-acquisition-v2"]
    DOM --> LA["LinkedIn adapter<br/>linkedin-dom-v26<br/>linkedin-freshness-v2<br/>linkedin-media-acquisition-v3"]
    DOM --> FA["Facebook adapter<br/>facebook-dom-v19<br/>facebook-media-acquisition-v2"]
    DOM --> IA["Instagram adapter<br/>instagram-dom-v9<br/>instagram-media-acquisition-v2"]
    XA --> R["Source-adapter registry"]
    LA --> R
    FA --> R
    IA --> R
    R --> F["Generic freshness recovery<br/>wake -> reveal -> proof"]
    F --> C["Shared content runtime"]
    C --> Q["Generic evidence admission<br/>social-post-v2"]
    Q --> MP["Generic media-post processor<br/>merge poster + structured playback"]
    MP --> M["Generic media acquisition<br/>primary -> structured -> hydrate -> alternate DOM"]
    DOM --> XE["X DOM media evidence<br/>document-start watcher + MAIN-world resolver"]
    XG["Already-requested X GraphQL responses<br/>3 exact operations"] --> XR["X response evidence adapter<br/>document_start / MAIN world"]
    XE --> XC["Sanitized bounded URL cache<br/>30 min TTL / 128 posts / 4 media"]
    XR --> XC
    FJ["Facebook bounded JSON payload<br/>progressive MP4 + post identity"] --> FR["Facebook structured resolver<br/>source-specific parser"]
    FR --> MP
    LV["LinkedIn visible Video.js player<br/>progressive MP4 only"] --> LR["LinkedIn MAIN-world resolver<br/>exact player ID + native identity"]
    LR --> MP
    XR --> AC["Ephemeral avatar cache<br/>30 min TTL / 256 keys"]
    XR --> AP["Sanitized avatar fallback<br/>7 day TTL / 512 status-or-handle keys"]
    AP --> AC
    XC --> M
    XC --> AE["Async retained-item enrichment<br/>AkuBrowser relay -> Sidecar override"]
    M --> P["Bounded retry/capture policy"]
    P --> O["Canonical observation<br/>quality reports + adapterHealth"]
    AC --> O
    O --> SW["Service worker transport"]
    SW --> S["AkuSidecar validation<br/>and admission"]
```

LinkedIn video completeness requires an allowlisted progressive MP4, not only a
video cover. The adapter's optional `isComplete` hook makes cover-only videos
retryable within the existing quality retry budget, then `usable_degraded` with
an `unresolved` media audit if playback remains missing. Text and cover evidence
are retained. Photos and the other source adapters keep their existing rules.
Scoped Video.js requests share in-flight work only for the same container,
post, and player nodes. Responses are accepted only while the original page,
owner identity, and owned player membership remain current; cancellation,
deadline expiry, or container/player replacement prevents cache ingestion.
The request still has a maximum 220 ms wait and no added retry allowance.

The regression fixture for post `7525912124464857088` contains a sanitized
subset of its persisted observation: three snapshots contained the same
470×264 cover and no playback URL. No original DOM was captured. Its tests use
reconstructed DOM and separately synthetic player responses, so they prove
the capture contracts without claiming a fresh LinkedIn capture or live playback.
The detail-recapture fixture also preserves the later background and foreground
results with `contentKind: post`, empty media, and a detected video placeholder.
Quality uses the adapter's expected-kind detector when no shared observation is
available, so this state can consume the existing video retry instead of being
declared complete from text alone. The test reverses only that fallback in memory
to demonstrate the original zero-retry behavior; player responses remain synthetic.

The generic visibility orchestrator owns the capture surface before parsing:
Quiet catch-up uses a reusable, dedicated non-focused Chrome window. Adaptive
instead uses a canonical source tab in an ordinary Chrome window directly; it
preserves an existing user tab, while a missing tab opened by Bridge is tracked
under the session lease and closed when its source run finishes; terminal cleanup remains an idempotent fallback. The source adapters own page matching, feed-root and candidate discovery,
source-native text/author/presentation/relationship extraction, typed
attachments, media
selectors and exclusions, a versioned freshness strategy, and a versioned
media-acquisition capability. Each adapter also declares a `feed_post` content
family and the evidence modalities it can produce; it never decides relevance,
materiality, or Timeline selection. The shared content
runtime owns canonical block assembly, URL/date/media normalization, bounded
snapshot collection, scrolling and restoration, field-presence diagnostics,
and extension messaging. Trusted `social-post-v2` policy requires author,
one stable identity path, and at least one admitted modality: text, image,
video, typed attachment, or quoted-post evidence. There is no source-specific
minimum caption length. Forty characters remains only the bounded stable-text
identity fallback when no native platform id or permalink is available; it is
not a content-admission threshold. The policy conditionally expects media or a
primary avatar when the adapter detects that source root. The service worker
owns tab selection, readiness, leases, retries already authorized by the
capture contract, and transport.

Conditional fields have distinct impact. Missing primary media is an
evidence-level limitation and may consume the one bounded recovery attempt.
An unhydrated author avatar is a presentation-only warning: it remains
observable in the quality report but does not consume retry budget, degrade
admission, or hide otherwise complete evidence.

Each adapter declares a quality profile and detection selectors. The shared
evaluator emits explicit `complete`, `usable_degraded`, `retryable`, or
`invalid` reports with field-level reason codes. AkuSidecar pre-authorizes at
most one same-candidate, same-viewport retry; the retry cannot add scrolling,
navigation, source changes, or deadline. A final `retryable` report is not
allowed across the Bridge boundary. Invalid blocks stay in bounded quality
diagnostics but are not observation candidates. Sidecar independently rejects
identity-only blocks, non-native permalinks, and resource-limit violations. For
media-heavy evidence, the reasoning projection keeps only bounded kind,
alt-text, dimension, and provenance metadata; media URLs and any claim of
unseen visual content stay outside the prompt.

The X adapter treats an in-post `/status/.../photo/...` permalink as semantic
media evidence. This keeps a temporarily unhydrated photo inside the generic
visual-readiness and recovery path instead of incorrectly reporting that media
does not apply to the post.

X media evidence has passive DOM and response-backed paths. Live v57 validation
showed why both are needed: in a Quiet X surface, media roots were detected but
hydrated media containers and recoverable URLs remained at zero, while the same
source could hydrate after foreground visibility. In v60, the
`x-response-evidence-v2` adapter starts in the MAIN world at `document_start`
and observes only successful JSON responses that X already requested for the
exact `HomeTimeline`, `HomeLatestTimeline`, and `TweetDetail` GraphQL
operations. It neither originates nor retries a provider request.

Response payloads are parsed transiently under byte, traversal, depth,
property, candidate, and media ceilings. Raw responses, post text, React
objects, operation URLs, account state, and provider authentication never
cross into the isolated world or persistent storage. Only a normalized
`x:status:<id>` plus at most four allowlisted `pbs.twimg.com` or
`video.twimg.com` media records, dimensions, type, and
`x_response_graphql` provenance can enter the existing media cache. The owning
Tweet author's allowlisted `pbs.twimg.com/profile_images/` URL may enter a
separate presentation-only cache. The isolated-world hot cache keeps at most
256 status-or-handle keys for 30 minutes. A sanitized cross-run fallback keeps
only the same avatar URL plus normalized `x:status:<id>` and/or
`x:user:<handle>` keys in extension-local storage for seven days, capped at
512 keys. It is consulted only when the current DOM and current response
evidence do not expose the avatar. It never stores post text, raw responses,
account state, or provider authentication, and never crosses into Sidecar as
post media. The DOM watcher and bounded MAIN-world React resolver remain
complementary inputs. The sanitized post-media cache keeps at most 128 posts
for 30 minutes with four media entries each. Both stores use the existing
`storage` permission; v60 adds no permission and
never opens, activates, focuses, scrolls, or navigates a tab. It cannot affect
selection, ranking, semantic grouping, or Timeline capacity.

The active inter-process boundary is the compact
`AkuBrowser/contracts/bridge-contract-v2.md`. Adapter ownership, freshness,
quality, and media-recovery behavior are documented here beside the code that
implements them.

## Development

```powershell
npm install
npm run check
npm run package:verify
```

The AkuBridge popup has one action: **Open AkuBrowser**. It opens the Sidecar
loopback application, which owns first-run onboarding, runtime repair, provider
readiness, source intent, calibration, and Timeline state. AkuBridge no longer
hosts a setup page or simulates runtime states.

For development, start AkuSidecar through the normal local process owner, then
open `http://127.0.0.1:11122` (or `http://localhost:11122`). Load this directory
as an unpacked extension once in the dedicated development profile. Sidecar's
onboarding advances from browser connection through per-source permission and
login readiness, provider selection, and calibration; the extension-owned
`source-permission.html` broker remains the only permission prompt surface.

The popup still renders honest native-runtime status. If repair or update is
needed, it directs the user back to the Sidecar local app shell; capture and
source permissions remain independently observable and are never inferred from
the popup alone.

The adapter foundation separates X, LinkedIn, Facebook, and Instagram DOM knowledge into source adapters loaded behind a common registry and catalog. The content runtime owns bounded scrolling, restoration, evidence normalization, and messaging; each adapter owns source matching, candidate discovery, author discovery, media exclusions, and pending-content labels. Instagram is opt-in and initially uses native-post fallback for blob-backed video while image evidence remains allowlisted to Instagram CDN hosts.

During targeted Instagram recovery, a managed tab redirected to
`/reels/{shortcode}/` can be scanned only when the shortcode matches the
requested `/reel/` or `/p/` exactly, including case. A bare Reels page or
ambiguous path cannot establish ownership. The lookup keeps the original
tab, document and time limits. A matching structured Reels link maps to
the canonical `/reel/` form for the targeted post. Sidecar still validates
the owner, asset and generation before replacing a stream.

`package:verify` validates Manifest V3 references, local module imports,
product `version_name` alignment, and emits a SHA-256 file manifest plus
aggregate fingerprint. Chrome's numeric `version` remains a separate packaging
field. The command does not write a package artifact or modify the installed
extension.

Every runtime delivery must advance the extension version and runtime revision.
Synchronize `manifest.json`, `package.json`, `package-lock.json`,
`akuRuntimeRevision`/`BRIDGE_RUNTIME_REVISION`, the content runtime revision,
AkuBrowser's source candidate identity, and AkuSidecar's expected identity.
The heartbeat derives its build ID from extension version and runtime revision;
AkuSidecar rejects captures from an incompatible build.

When replacing a cached background module graph, select a new thin
`service-worker-entry-vN.js` in the manifest; keep runtime logic in the shared
worker. A Sidecar or Chrome process restart does not prove that Chrome replaced
the extension's stored module graph. After a cooperative extension reload,
verify the expected heartbeat and the cached helper source against the reviewed
file. Offline assessment-to-fallback tests and loaded-module verification are
separate delivery checks; neither substitutes for a later live qualification.

AkuSidecar associates each accepted heartbeat with its current non-persisted
`instanceEpoch`. The AkuBrowser relay requests a fresh capability handshake
before every new run and after a Sidecar replacement. AkuBridge does not need
to persist or interpret the epoch; it continues to publish only its bounded
capabilities, while Sidecar owns admission freshness.

After the one-time bootstrap, use AkuSupervisor instead of Chrome control:

```powershell
..\AkuSupervisor\target\dev\aku-supervisor.exe bridge validate `
  --actor codex --request-id <unique-id>
```

Use `bridge reload` when release-gate validation is not required, and use the
promoted stable binary instead of `target\dev` outside active Supervisor
development. Cooperative reload preserves Chrome, source tabs, profile state,
and login sessions.

AkuBridge does not like, reply, follow, message, or post. For Catch Up, the
default `quiet` policy creates one shared dedicated Chrome window with
`focused: false`. The experimental `quiet_multi_window` option creates one
dedicated window per active source while the browser capture lane remains
serial. Activating a tab inside either managed surface does not authorize
replacing the active tab in the user's working window. Managed
bindings are stored locally and revalidated after service-worker or browser
lifecycle changes. `adaptive_fidelity` does not create the
Quiet managed window first. It uses a canonical source tab in an ordinary
Chrome window directly, activating it only inside that window and restoring
the prior tab afterward. An existing user tab is preserved; a missing tab
opened by Bridge is lease-owned and closed after the session. `openIfMissing`
still controls whether either policy may create its required source tab;
`fail_fast` therefore fails when no valid source surface exists. Manual Live
may use the active page for the selected source. A follow-up round never opens
a replacement tab.

Managed ownership is limited to each source's canonical feed and its explicit
feed-only redirects. A native post is always user-owned: when a managed binding
has navigated to one, AkuBridge preserves that reader window, detaches the
shared binding, and creates a separate non-focused window for the next Quiet
update. It never resets or activates the native-post tab as capture
infrastructure.

Chrome's extension focus APIs identify the last focused Chrome window, not the
foreground desktop application. Creating or activating several managed windows
while another application is foreground can therefore make Chrome surface
itself. Multi-window Quiet remains a trial mode until AkuBridge has an
OS-aware, fail-closed focus boundary; single-window Quiet is the default because
it minimizes those window creation and activation transitions.
The fresh Standard 1x plan permits two native scrolls and three snapshots;
explicit bounded profiles may raise the contract to at most six scrolls and
seven snapshots. Computer Use is not part of this native path.

Every Bridge-created capture surface is owned through a bounded capture lease.
Standalone runs use the run ID; all source children of a unified check share
the session ID so the window remains available across that source's bounded
follow-up acquisition. The version-two surface ledger retains every managed
window and Bridge-created Adaptive tab until it has a cleanup receipt; it is
reconciled on extension start or reload and before a different lease may take
ownership. Each source surface is released as soon as Acquisition Planning can
no longer request follow-up capture and Candidate Evaluation begins. Page
dispatch requests this cleanup directly. Background Auto Update pumps the
session briefly after each observation so it can issue the same per-source
cleanup without waiting for the one-minute alarm; terminal source/session
cleanup and that alarm remain idempotent fallbacks.
Within one lease, shared Quiet collection retains its window between sources
using a recorded inert extension-owned placeholder tab. Its URL is readable with
the existing extension permissions; no broad `tabs` permission is added.
Completed source tabs are still closed;
the placeholder only prevents Chrome from closing the window with its last tab.
The next source uses that same window, and full session release closes the
remaining owned surface. Per-source isolation and forced recovery cleanup do
not retain a shared window. This reduces repeated window creation during a
batch; it does not guarantee that the first window creation cannot blink.
Media hydration and explicit foreground recapture retain their existing rules;
media quality and visible behavior still require live batch validation.
Release survives UI or service-worker restart through the ledger. AkuBridge closes the whole
window only when every remaining tab is one of its recorded source surfaces or
its verified placeholder.
An internal same-source redirect, including Facebook feed routing, remains
Bridge-owned and is reset to the canonical feed on reuse. If the user adds
another tab, navigates a managed tab outside its registered source, or otherwise
takes control of the surface, Bridge closes only the still-provable owned source
tabs and preserves the user's tab and window. Pre-existing source tabs and
working windows are never registered as owned cleanup targets.
Created or reused surfaces, cleanup requests and receipts, user-owned
preservation, reconciliation, and any focus intervention are forwarded as
bounded lifecycle telemetry to the corresponding Update Inbox source run.

Each captured evidence block may include up to four content images or video
posters for Source layout. Generic DOM candidates retain the minimum-geometry
filter and LinkedIn actor avatars remain excluded. For X only, an allowlisted
URL anchored to a trusted post-media root or structured-state record may be
accepted when background render geometry is unknown (`0x0`); this does not
relax host/path allowlists or the four-media ceiling. AkuBridge never downloads
or transforms media itself.

Structured media discovery now runs beside the DOM capture instead of before
it. The shared collector runtime gives X or Facebook resolution a 250 ms hard
budget, records completion/timeout duration telemetry, and delivers the
media-only envelope to a bounded content-script inbox. The generic media-post
processor joins it to captured blocks before the observation leaves the tab.
Timeout, delivery failure, or an unmatched platform identity remains
poster/native-post fallback and never creates a durable post-capture job.

Source cards may also emit up to three typed `attachments`. The first
LinkedIn implementation covers native job cards and external link previews,
including the destination URL, title, subtitle, domain, and optional rendered
thumbnail. Attachments remain separate from post media so a logo or external
artifact is not misreported as an authored image. Destination and thumbnail
URLs must be HTTPS; a non-HTTPS presentation card is omitted without rejecting
the otherwise valid post.

Facebook feed-post admission is adapter-owned and layered rather than tied to
caption length. An explicit post action anchor is strongest; otherwise a
stable post permalink plus author evidence and at least one post modality
(text, media, or timestamp) is sufficient. A hydrated two-action cluster is
also accepted. Stories, Reels, nested article cards, identity-less blocks, and
author-less blocks are rejected before the generic evidence contract. This
keeps media-heavy feed posts admissible without teaching the shared runtime
Facebook DOM structure.

An empty Facebook observation receives at most one managed-tab reload only
while readiness evidence is still incomplete—for example, selectors exist but
none are visible yet. If the feed explicitly reports `feed_empty`, or it is
`feed_ready` with visible structural candidates but none satisfy the adapter's
evidence contract, the command fails immediately with bounded diagnostics.
Reloading the same stable DOM in that state adds latency without improving
admission accuracy.

LinkedIn `presentation.socialContext` preserves the source-native reason a post
entered the feed, including compact forms such as `Mohamad Ramzy commented` as
well as `Reza Lesmana likes this`. The optional small context avatar is kept
separate from the post author's identity and is presentation evidence only.

LinkedIn direct comment context supports both legacy comment markup and SDUI
`replaceableComment_urn:li:comment:` roots. It reads the comment's own
`expandable-text-box` and matches the feed actor by a linked profile identity;
mentions inside comment text do not establish authorship. Missing, hidden, or
ambiguous comments remain reference-only. A native post detail page may show
comments without the feed activity banner: those comments alone cannot identify
which interaction caused the post to enter the feed. This is passive capture of
loaded content; it does not open comment threads or recover old missing bodies
retroactively.

When a rendered media root remains empty, the generic Media Acquisition Engine
tries source-exposed structured state, then uses at most one pre-authorized
background hydration attempt and the adapter's alternate DOM extractor. The
alternate extractor reads every bounded image source candidate, including
lazy `srcset` values and computed backgrounds on descendants of the declared
media root; it does not expand beyond that post-local root. X
quiet recapture exhausts those bounded paths before declaring that foreground
visibility is required. The engine never navigates, downloads, screenshots,
or uses OCR. Each block
reports a `mediaRecovery` acquisition audit for the stable observation
transport; coverage aggregates outcomes, expected media kinds, foreground
requirements, and marks
`fallbackUsed` only after successful recovery. Candidate diagnostics distinguish
missing URLs from host rejection, geometry rejection, duplicates, and trusted
unknown-geometry acceptance without retaining post text. Exhausted media is transported
as explicitly degraded evidence. Source layout keeps Open native post and adds
an item-scoped Recapture action. Recapture first opens only the canonical native
post in the unfocused managed window and performs one zero-scroll capture. If
media remains unavailable, the page may offer a separate foreground job; it is
valid only with explicit per-item consent and a completed unavailable quiet
attempt. The authorization is one-time and never changes the persisted Quiet
setting. The temporary tab and managed surface are released on every terminal
path. The audit also records the bounded extraction stages (`initial_dom`,
`structured_state`, `primary_hydration`, `alternate_dom`, and terminal outcome).
An async evidence override records `passive_cache` and
`async_evidence_cache`, while response-derived media retains
`x_response_graphql` provenance, so an unavailable URL can be located without
replaying or exposing post content.

If the passive X cache later contains evidence for a retained item whose media
was unavailable, AkuBrowser may apply it asynchronously through a
Bridge-authenticated, item-scoped Sidecar endpoint. This passive enrichment
creates no browser job, consumes no Timeline capacity or reasoning call, and
does not change ranking. It records a completed provenance row and replaces
only that item's local presentation evidence through
`passive-x-media-enrichment-v2`. Foreground recapture remains a separate,
explicit consent fallback after passive and quiet acquisition are exhausted.

LinkedIn keeps the visible relative timestamp text. When the source exposes a
valid relative time but no native `datetime`, AkuBridge records a deterministic
UTC-bucket estimate plus explicit source, estimated, and precision metadata.
Promoted posts with no exposed time remain `publishedAt: null`. LinkedIn also
uses a stricter eight-block-per-snapshot runtime ceiling inside the global
20-block capture contract.

LinkedIn permalink recovery remains DOM/URN-first. Menu recovery is a bounded
fallback with a five-second snapshot budget and a 1.2-second ceiling per menu
candidate, so one slow virtualized card cannot consume the entire recovery
window or starve later candidates. If the current menu exposes only an
`Embed this post` action, the adapter opens its dialog, reads a source-owned URN
from bounded modal evidence, and closes the dialog again. It never invokes
`Copy link to post` or reads/writes the user's clipboard.

Capture settling uses a bounded service-worker delay so tabs left in the
background are not dependent on Chrome's throttled page timers. A timeout may
read a content-only progress marker containing revision, stage, snapshot/block
index, and counts; it never includes captured post content. Runtime and adapter
registry generations are revision-aware, so reinjection replaces stale source
listeners and adapters in reused tabs.

Source adapters also emit bounded health diagnostics, source-native content/relationship semantics, passive source events, and a final acquisition frontier. These are observation-only fields: they do not expand scrolling, ranking, notification, or mutation authority. Synthetic DOM conformance fixtures protect the adapter contract between live Chrome validations.

Tabs opened by AkuBridge are distinguished from shared user tabs. Both are preserved by default. The lifecycle contract can close only an explicitly managed tab opened by the same successful acquisition; it never closes a pre-existing user tab.

Before Gate 0B.2 capture, the generic freshness engine activates the source tab
inside the selected capture surface, waits through the adapter-declared wake window,
and handles either an automatically changed feed or one allowlisted visible
`New posts`/`Show posts` control. The revealed latest feed becomes the new
scroll-restoration baseline, and `coverage.sourceFreshness` records the state,
proof, wait, activation, and mutation without exposing raw fingerprints.

Gate 0B.3 may perform one additional bounded capture from a round-one frontier supplied by AkuSidecar. The first follow-up snapshot must match a prior permalink or normalized-text anchor; fresh-content activation is disabled and the pre-follow-up position is restored. For LinkedIn's virtualized feed, AkuSidecar resumes from the preceding observed overlap checkpoint before advancing beyond the prior frontier.

A newly opened isolated LinkedIn feed may move once after 750 ms of
readiness polling if at least three matching fully suppressed, idle probes
span 500 ms or more. A gap over 500 ms resets the streak. The existing
1.5-second gate handles other qualifying hidden redirects. Neither gate
changes focus policy, the 300 ms paint window or the total readiness budget.

After a confirmed move of a new isolated LinkedIn tab, one negative paint
sample and unchanged, fully suppressed candidates can end the readiness
wait after 7 seconds total and 3 seconds of stable post-move probes.
On a pinned first adaptive v2 delivery, two negative paint samples and
at least five identical full-layout probes spanning 1.5 seconds with
gaps of at most 500 ms allow an earlier layout check. The pinned document
can receive one synthetic resize request and two follow-up probes within
750 ms. Early failure requires acknowledgement and the same hidden layout
on all three replies. Progress or inconclusive evidence returns to normal
readiness polling within the remaining budget. `linkedInPaint.layoutEvidence`
records bounded timings, states, replies and dispatch acknowledgement.
Missing replies, rejection, changed state and continued suppression are
distinct outcomes. No post content is retained in these diagnostics.

LinkedIn keeps the same managed tab through the move and resize probes.
The fresh-tab pilot (`hiddenFeedReplacement`) stays disabled. If all three
layout replies still show a fully suppressed redirect from `/feed/` to
`/feed/foryou/` after resize, the worker can reload that final URL once.

X can reload `/home` when every visible article lacks an identifiable
author, text and permalink, at least one article has competing status IDs,
and no verified offscreen article can be revealed. At least five matching
samples must span 1.5 seconds after the page loads, with a four-second
minimum wait and no gap over 500 ms. Conflicting IDs remain ineligible.

Both recoveries require a newly opened Adaptive feed, an unspent first
v2 delivery with same-tab mutation enabled, and a single active tab in a
minimized, unfocused managed window. The worker rechecks the stall in the
pinned document, checks permission and ownership, and leaves two seconds
for capture. At least five seconds must remain for recovery inside the
original readiness and delivery budgets. A new document must prove a reload
at the same URL and pass normal feed and media readiness before extraction.
The `managedFeedReload` receipt records the trigger, outcome, elapsed time
and optional reason without URLs, post content or document IDs. Ordinary
session cleanup still owns the tab.

LinkedIn capture still uses a bounded feed-readiness probe because a completed
page shell may contain no rendered feed. Freshness is a separate generic stage:
both X and LinkedIn now wake stale background tabs and support adapter-owned
pending-content reveal. Reveal failure stops at `source_freshness`; it is never
retried as detect-only capture. Quiet coverage reports `managed_window` plus
separate ownership and focus signals. `workingTabPreserved` is guaranteed by
using only the Bridge-owned surface; it is not inferred from an unchanged focus
snapshot. If Chrome focuses that managed surface during capture, Bridge restores
the prior working focus and records `workingFocusRestored`. A user's later tab
or window choice remains authoritative and is never rolled back. Failure to
prepare the managed surface without taking focus still fails with
`visible_recovery_required`. Adaptive coverage reports `same_window` and
distinguishes user-owned tabs from Bridge-created tabs scheduled for
`close_after_session`.

For `visible_recovery_required` with `details.reason=managed_binding_changed`,
inspect `bindingPhase` (continuation or background_recovery) and
`bindingReason`. The first failed check identifies a state, ledger, journal,
window, tab or navigation condition. `tab_absent` requires a successful tab
inventory. `window_unavailable` only indicates a failed window lookup or a
different window ID. Neither identifies who closed a surface. These fields
contain fixed codes only. A pending journal still raises `cleanup_pending`.
The continuation never falls back to a user's feed on a binding failure.

Each observation also records a privacy-bounded capture-surface snapshot:
window state/type/focus/dimensions and tab active/discarded/load status, without
persisting Chrome window or tab identifiers. Combined with document visibility
and visual-hydration counts, this distinguishes a minimized or inactive surface
from a normal unfocused window where the source itself declined to hydrate
media.

If Chrome invalidates a tab between discovery and initial capture, AkuBridge may discard that stale reference and perform exactly one fresh source-tab discovery. The normal `openIfMissing` policy still applies, and coverage records the recovery. Provider-directed follow-up never rebinds because its evidence frontier belongs to the original tab.

Every capture now binds a short-lived source-tab lease and revalidates the tab before and after collection. The lease permits navigation within the same approved source but fails closed if the tab is closed, replaced, moved to another window, or navigated outside the source. Structured failures include a stable code and stage. A runtime command guard prevents duplicate terminal results within one MV3 service-worker generation; AkuSidecar remains the durable owner of command claiming across worker restarts.

The local AkuBrowser page receives a read-only capability handshake containing the extension and bridge-contract versions, supported sources/actions, authority, and bounded capture limits. It contains no DOM, login state, cookies, or account data.

## Boundary

AkuBridge communicates only with AkuSidecar at `http://127.0.0.1:11122` or
`http://localhost:11122` through the versioned local bridge contract. The
numeric loopback address remains the canonical launcher origin; `localhost` is
supported as an equivalent alias. AkuBridge does not import AkuSidecar source
code.
