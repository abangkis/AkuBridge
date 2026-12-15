# Internal JavaScript diagnostics

These local modules align with AI4UDiagnostics and AkuSidecar's internal recorder
semantics. They are not an external JavaScript package or an addition to the Go
library. Capture, cancellation, deadlines and resource ownership remain with the
controllers.

- `state-core.js` is the canonical shared state mechanism: current/completed
  phase, first observed failure, independent cleanup/delivery and sticky
  incompleteness. It reads no clock, DOM, storage or network and owns no sequence,
  budget, validation or operation authority.
- `recorder.js` is the Bridge adapter. It retains operation/phase validation,
  explicit knownness, advance-only sequence and read-only snapshots. The caller
  supplies elapsed observations; the current content projection keeps elapsed
  unknown and supplies a separate wall-clock `updatedAt` label.
- `bridge-contract.js` owns the Bridge stage/field vocabulary and privacy limits.
  Its projection retains the existing `runtimeRevision`, `adapterRuntimeRevision`,
  `stage`, allowed detail fields and `updatedAt` response. Unknown is not zero.
- `chrome-transport.js` owns best-effort sampling, bounded push delivery and a
  volatile receiver cache. It has no capture, retry, navigation or cleanup API.
- `split-capture.js` projects CONNECT, poll and action observations from the
  worker client to the local console under `capture_activity`. A client has one
  sequence across retries. Measured durations appear as `elapsed_ms`; the
  Sidecar-generated `actionId` correlates claims with the Sidecar poll record.
- `bridge-timing.js` uses the shared recorder for Bridge–Sidecar traffic.
  Console events use `bridge_activity` and operation `bridge_communication`.
  `startedAt` is Unix time in milliseconds. `elapsed_ms` uses the monotonic
  clock through fetch settlement (headers) or the corresponding JSON body read.
  A split poll's `gap_ms` starts at the previous poll settlement and includes
  body processing, scheduling and retry delays. Compare it with Sidecar's
  server-side poll time. HTTP status and transport failures are separate.
  No URLs, tokens, payloads or raw errors enter the timing rows.
  Session storage keeps at most 32 in-flight and 16 recent completions under
  `akuBridgeCommunicationV1`. Writes coalesce without blocking requests. A
  `pending` row means no settlement was saved, even if the server replied.
  During verified same-host batch reconciliation the `reconciled` event with
  outcome `worker_interruption` carries up to 24 previous-worker rows, pending
  first, then newest completions. Missing or stale evidence cannot authorize
  cleanup, replay or admission.
- `x-reply.js` owns X response-observer counters and the per-candidate reply
  report. Bridge and Sidecar workers with passive X evidence enabled use
  the same report projection and shared recorder. The observer envelope
  retains its existing fields. The Bridge
  summary separately counts accepted reply candidates, including reply-only
  candidates and repeat deliveries.
- `linkedin-recovery.js` owns the bounded pre-recovery menu and dialog sample.
  It reports allowlisted component and action codes, trigger relations and
  target hit tests. The adapter retains every recovery decision and effect.
- `readiness-layout.js` samples up to six structural candidates on unsuccessful
  capture readiness probes, prioritizing visible candidates. Bridge failures
  retain the last probe at `error.details.readiness.layout` in the run.
  Compare viewport size, document and container scroll offsets, candidate bounds
  (CSS pixels), structural hints and missing fields. Each sample includes the
  computed display category and the number of direct children visible in the
  capture scroll context among the first eight. On X articles, `permalinkWrapper`
  reports the nearest recognized status-link wrapper within eight ancestors,
  stopping at a post or quote boundary. Depth one means the parent. This field
  never contains the URL or establishes post ownership. For invisible candidates
  with zero width or height, `layoutAncestors` checks up to 32 parents and
  records box and CSS visibility observations, stopping at a layout-suppressing
  style or the root. On X, `articleLinks` groups the first 24 descendant links
  by route shape, DOM region, element type and presence of a time element.
  Distinct status IDs outside recognized body, quote and nested article regions
  are counted in the sample. Only counts and categories leave the document.
  Older traces omit these additive fields. An absent layout means no sample was
  available. A busy marker is an observation, not proof of a placeholder.
- `readinessCandidateScroll` in capture coverage (or `readiness.candidateScroll`
  in failure details) records one optional reveal attempt. It uses
  `AkuDiagnosticRecorder` and reports candidate and rejection counts before
  scrolling. `requested` means the page requested movement. Only the next
  readiness probe can establish success. A lost response (`unconfirmed`)
  conservatively spends one scroll, as does `requested`. A rejected ownership
  check (`not_authorized`) or no eligible target (`no_target`) spends none.
  Sources opt in through `readiness.revealCandidate`. The first catch-up round
  may move a single unfocused managed feed once within its existing deadline.
  The default cap is two viewport heights. X allows four when two cannot
  expose the nearest eligible target. The result includes a bounded reason
  (guard, deadline, state change, invalid viewport, detached, hidden, outside
  the downward path, too far or requested). When available, targetTopPx
  measures the target top relative to the viewport (capped at 65535),
  viewportHeightPx gives the reference height, and
  distancePx records requested movement, not confirmed displacement. Subsequent rounds and shared tabs never use
  this recovery.

The same classic-script files load in isolated content worlds and are imported
for their initialization by the MV3 worker. Source registration and dynamic
injection use one script list. No extra build generator or duplicate package is
required. The last prepared v131 development candidate predates this shared-core
increment. This source change has not been built or activated; release identity,
module-graph refresh and live qualification remain separate.

## Service worker and capture host

In the extension service-worker console, filter for `bridge_activity`. The
`service_worker` operation reports a bounded phase, reason, original severity
and worker-local sequence. A deferred background poll can include its failed
step. Unknown causes use `unavailable`. The adapter emits on the issue paths
and reads no message text, tab URL, tokens or stack trace. Split capture
continues to use `capture_activity` and its existing action correlation.

### Capture decisions

Filter the extension service-worker console for `bridge_activity` and inspect
`operation`. The three components use `capture-decisions.js`, backed by
`AkuDiagnosticRecorder` and the shared state core.

| Operation | What to inspect | Scope of sequence |
| --- | --- | --- |
| `x_post_roots` | `post_root` explains why the Home row or its article was selected. `quote_root` identifies the first matching quote shape or `none`. | One document. Each distinct shape or fallback is sampled once. |
| `background_lease` | `inspect` records the session check. `decision` records the selected action. `source_cleanup` and `terminal_cleanup` report local validation. | One active lease in a worker instance. |
| `surface_delivery` | `feed_recovery` records a move or the first failed condition. `preparation` records the phase that failed. `receipt` records cleanup delivery, including one bounded retry of the same event IDs while ownership holds. | One worker instance. Only transitions are logged. |
| `background_dispatch` | `wake` identifies the trigger. `admission` records the queue decision. `command` records execution or Sidecar's dispatch state. A legacy 204 means `unavailable`. `retry` records scheduling within the pump budget or deferral until a later wake. | One worker instance. Only transitions are logged. |
| `capture_host` | `worker_receipt=received` means the worker received CONNECT. `connect=accepted` means the host received a positive response. Failures distinguish timeout, message failure and missing acknowledgement. `retry` records scheduling, exhaustion or recovery. | One capture-host document, including retries. |

The host, lease and dispatch reporters suppress repeated outcomes within each phase.

When tab preparation fails, inspect the run's capture surface events in order.
`preparation_failed` preserves the last phase, the recovery outcome and a bounded
surface sample. The original readiness error retains the page and layout evidence.
`hidden_feed_window_declined` records a bounded reason and the observed window state.
An unknown state means the guard stopped before a window could be verified.
The diagnostic contains no URL, tab ID, document ID or page content.
`hidden_feed_window_moved` records the previous and returned window states, the requested paint
wait, the state at the subsequent check and whether Bridge requested minimization.
A wait does not prove the page painted. Check visible candidates separately.

The content scripts forward events to the worker on a best-effort basis.
When delivery fails or the worker declines the event, inspect the originating
tab's console using the same filter. The receiver checks the sending extension,
top-level tab and allowed origin for the operation. It projects only
`operation`, `phase`, `outcome` and `sequence`. The console trace is volatile.

For a missing heartbeat, compare capture startup, worker receipt and the
Sidecar connection phase. A document can load even when the extension worker
has not connected. Reader activation diagnostics belong to the separate UI
broker and do not establish capture readiness.

## Native Node adapter

Sidecar's `worker/vendor/diagnostic-state-core.js` carries byte-identical runtime
bytes from `state-core.js`, keeping worker staging and sealed native imports
project-local. Update that runtime copy with the canonical source. The native
package builder checks equality before writing a package and fails closed on
drift. Workspace parity tests compare the two copies and both consumers without
building packages or opening a browser. This is one implementation with two
runtime assets, not an extracted shared package.

`native-pilot/diagnostic-trace.mjs` delegates state recording to this core. It
retains injected monotonic elapsed-time sampling, rounding and bounds, budget
observation, snapshot-driven sequence, bounded progress and terminal flush,
native wire projection and validation, and sticky uncertain-cleanup evidence.
The Instagram adapter still owns its closed catalog and frozen document context.
Recording completeness and transport delivery completeness remain independent;
neither one proves operation success, cleanup or capture authority.

From AkuSidecar in the normal sibling workspace, run:

    node --test scripts/shared-diagnostic-recorder-parity.test.mjs

## Attempt and document correlation

The worker generates a random attempt identifier for each content capture. A
read-only scripting result supplies the expected top-frame Chrome `documentId`.
Missing proof leaves diagnostics unavailable and does not stop capture. Pushed
messages must match the extension, attempt, tab, source, top frame and document.
Sequence numbers reject duplicate/older updates. Pull fallback also targets the
proved document and requires the same attempt. The legacy uncorrelated diagnostic
request remains available for compatible callers.

Each producer sends at most 64 messages, with one request in flight and at most
one coalesced pending update. Each content world retains at most eight active
correlated recorders. The worker retains at most 32 attempts for 120 seconds,
disposes them at controller settlement and loses the cache on worker replacement.
It never emits raw DOM, text, URLs, tokens or ownership capabilities. Correlation
identifiers remain private transport metadata, outside the legacy projection.

The receiver starts with unknown delivery completeness. Gaps cannot establish a
complete stream, even if a terminal stage arrives. A cached stage means **last
observed progress**, not a proven failure cause or successful capture. Producer
recording completeness and receiver delivery completeness are distinct.

The controller's timer rejects independently of silent diagnostics. Optional
sampling cannot extend that deadline. The reload activity guard continues to
track the underlying content promise after the controller stops waiting.

## Reload boundary

`reload-coordinator.js` provides one fence for direct and split reload. Source
dispatch, source/reader opening, underlying content work and managed ownership
operations enter before asynchronous work. A reload reserves the fence before
awaiting inventory and rejects active or unproved work. It never auto-closes a
surface. Journal inspection only retires records after successful absence proof;
live bindings, pending records and inventory failure reject reload.

The fence lasts through result acknowledgment and `runtime.reload()`. A known
pre-reload failure cancels only its matching preparation. Interrupted reloads,
legacy counters and unclassified operations stay blocked after worker restart.

For a recorded batch, the background lease check can reopen admission after
the same split host reconnects. It requires a matching terminal session and
runs, verified cleanup through the existing ownership journal, absence of
interrupted content tabs, and settlement of retained split requests. It never
replays a command. A previously acknowledged result can already be gone.
The clean session checkpoint is read back before admitting new work.
Missing proof keeps admission closed. An extension lifecycle reset establishes
a new incarnation and does not transfer old surface ownership.

Background lease diagnostics report `worker_recovery` as `blocked` or `verified`.

The verified split-host heartbeat offers a dispatch check every 20 seconds
while the worker is awake. Alarms and post-capture checks share one session
pump. Compare `pending.gap_ms` with the independent `split_poll.gap_ms` for
the same owner. A gap includes time spent running commands or checking the
lease. It cannot establish that the worker was suspended.

When a successful close still appears in Chrome's inventory, the journal
checks again after 100, 250 and 650 ms at most. The reconciled event carries
`detail.closeVerification` with the retry count and outcome. Only the verified
cleanup receipt permits continuation. An ambiguous tab remains pending.

Recovery cleanup events include `interruptedOperations` and `interruptedKinds`
without request payloads, URLs or credentials. These identify outstanding work
at the last checkpoint, not the cause of worker termination.

Offline tests cover both reload callers, admission races, failed acknowledgment,
worker restart, unverified cleanup, missing diagnostics, correlation, bounds,
late progress and preservation of the capture response deadline. The Instagram
DOM fixture runner separately verifies real content entry points and sanitized
push progress without authenticated browsing or live capture.

## Passive capture in development

With a development bridge and an idle split runtime, send an authenticated
`POST /api/split-capture/actions` with `type` set to `open_source`, a catalog
`source`, and a fresh `requestId` of `passive_capture_` followed by 32 lowercase
hex digits. Allow at least 45 seconds. Use existing source permissions only.
The reserved marker is honored only in development. Ordinary Open Source
requests retain their previous behavior.

Restore the new minimized window manually for a foreground comparison. Leave
it untouched until the response arrives, then close only the test window.
`result.diagnostic` contains relative times, top-level route categories,
focus, page signals, and counts from up to eight viewport candidates per
sample. A preload iframe is separate from a top-level route change. The probe
does not click, scroll, recover links, collect media, or submit Timeline items.
A direct link count of zero does not indicate failure of interactive recovery.
The observation budget is 35 seconds, sampled roughly every 500 ms.

### Foreground experiments

In development, replace the passive prefix with `freshness_capture_` or
`permalinks_capture_` for one experiment per fresh window. These windows open
in the foreground. Each experiment waits up to 25 seconds for an active, visible and
focused feed with `feed_ready`. Freshness runs the new-tab wake policy
and may reveal pending content. Permalink recovery may open the adapter's
menus and embed dialogs on up to eight visible cards with missing links.
Neither stage runs the other. Sampling pauses during the stage, while tab
route events and synthetic click categories remain observable. Check
`execution` for the outcome and elapsed timestamps, including interruptions.
No execution means the foreground readiness gate was never satisfied.

Use `combined_capture_` for the explicit sequence of freshness, permalink
recovery, and text expansion with restoration in one window. Each step
rechecks focus. Expansion is restricted to the same visible DOM cards
observed during recovery. Inspect `execution.stages` for per-step timing,
clicks and outcomes. A completed step can have zero eligible cards or no
collapsed text. The experiment never scrolls or writes Timeline items.

Use `expansion_capture_` to isolate text expansion without freshness or
permalink recovery. This diagnostic observes control availability for four
seconds and waits up to seven seconds if no control appears. The
`controlWait` times are relative to the beginning of that observation.
The shared `text-expansion.js` recorder samples before
and after the normal adapter check, after 750 ms on failure when the budget
allows, and after restoration on success. Per-card times are relative to
the start of that card. DOM, inner and adapter counts are code points.
Geometry estimates non-whitespace code points outside CSS clipping and
inside the viewport using character range centers. It excludes controls,
caps work at 128 text nodes and 4096 code points, and cannot detect
occluding overlays. Check completeness and truncation before comparing
samples. No text, selectors, URLs or rectangles are included in the report.

## LinkedIn adapter v2 capture timing

Successful observations carry numeric `coverage.linkedInTiming` version 1 per
delivery. Use the current command duration, never cumulative adapterFrame.browserMs.
The command starts before tab preparation and ends before observation submission.
Queueing and Sidecar processing are outside this interval.

- commandMs = sourceReadinessWaitMs + sourceFreshness.waitMs + elapsedMs + otherWorkerMs.
  The three existing fields are siblings in coverage. The residual includes tab
  lifecycle, transport and any earlier recovery work. Missing or inconsistent
  spans leave otherWorkerMs null.
- elapsedMs = sum(snapshotMs) + settleMs + otherContentMs. Settle time measures
  actual delays after scroll requests. The remaining content time includes
  setup, continuation handling and restoration.
- snapshots follow capture order. Each snapshotMs **includes** permalinkMs.
  permalinkCandidates counts recovery inputs. newCandidates counts newly
  discovered keys before Sidecar continuity filtering. No post data is copied.

Readiness failures before an observation retain the existing failure details.

For LinkedIn v2, a snapshot may report reusedPermalinks within permalinkCandidates.
Only the immediately preceding snapshot of this command may supply a verified
link when the same control has moved above both the window and scroll root.
The proof is revalidated and never serialized. A reused link does not carry
old menu diagnostics or seed another reuse.

LinkedIn v2 reports linkedInScrollDecision when checking the final scroll
of an initial delivery after at least one scroll. Only same_card stops early
(scrollStopReason = covered_by_captured_card). The measured next strip must
be covered by an already captured, complete card with a verified identity.
A new candidate, loading, ambiguous geometry or incomplete evidence keeps
the planned scroll. Early stops do not advertise a continuation checkpoint.

## LinkedIn readiness timing

Read linkedInReadiness version 1 from observation coverage or the readiness
object of a source_readiness_failed error. beforeMs + moveMs + activationMs
+ afterMs equals sourceReadinessWaitMs (waitMs on failure). Direct paths
charge the entire wait to beforeMs. The moved and declined paths count
document checks and the recovery attempt in moveMs. The activation path
measures the retry activation separately. The trigger is stable_hidden or
standard. samples and stableMs describe the matching pre-move streak.

linkedInPaint.lastSampleMs and firstVisibleMs are response offsets from
the start of the paint window, already included in moveMs. Missing samples
do not prove invisibility. Paint cannot authorize capture. The outcome
retains the final readiness state or persistent_hidden_feed on early exit.
No URL, DOM content, signature or tab identifier is added.
