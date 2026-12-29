# Local discovery pilot

The v182 baseline enables Instagram Home and LinkedIn. This candidate adds
X Home. In bounded-capture-policy.js set xUnseenAhead to false to return to
v182. Keep linkedInRepeatedFrontier true and discoveryTrialSource set to
"instagram" to preserve both earlier pilots.
A recorded observation frontier.instagramLateMount contains requestedMs,
elapsedMs and found only when a wait ran. Count each observation separately.
A missing record alone cannot prove a skipped wait on older builds.
A detected card is an opportunity, not a selection or a delivered item.
Never use the pilot to request permissions, change routes or emit feedback.

The reference is the 108-session v2 subset in AkuSidecar scripts/discovery_audit.md.
A new identity means a key first observed within that run. Only continuity
records can establish cross-run freshness. Counts are observational.

## Instagram

Of 106 completed runs, 32 stopped without movement, 5 used structured fallback,
57 ended with no new final candidate and 12 had final growth without a known
successor. Only the last group can qualify for a late DOM check, subject to
remaining time and restoration. A single 120 ms wait (350 ms while busy)
would request at most 4.2 seconds across these runs, excluding DOM work
and any productive continuation. No extra scroll or capture on speculation.
The late check requires a newly mounted, identified, unseen post beyond
the viewport. Expiry or a changed feed stops it. Existing restoration remains
in the capture finally block. The comparison baseline is 0 continuations,
60 distinct organic identities and 32 selections. Fixtures distinguish a
late mount from no gain. Historical snapshots cannot reveal future mounts.

### Instagram first-scroll recovery (F8)

The first managed Home scroll records `coverage.instagramScroll` on an
eligible v2 capture. Compare `remaining`, `beforeSettleDelta`, `initialDelta`
and `remainingAfter` (pixels). A return to zero after initial movement differs
from a page that never moved. A positive `nestedRange` is evidence of an
alternative scrollable ancestor only. Never infer a selector failure from
a missing sample. Separate structured fallback and runs without a scroll.

On a stalled first attempt the adapter can retry once on the same hidden
document in the minimized managed window. The step uses instant scrolling
only when document range remains. The retry must fit the command's remaining
browser allowance, delivery expiry and operation deadline with the existing
reserve. It cannot move a tab, change focus, switch roots or start a new
capture. Set `instagramScrollRecovery` to false to keep measurement only.

For F8c, compare equivalent v184 Home runs grouped by readiness recovery
and supply. Count `attempted`, `outcome`, `immediateDelta` after the retry,
settled `delta`, browser time, restoration and focus changes. Verify additional
fresh identities and selections from subsequent snapshots separately. A
recovered scroll alone does not demonstrate better discovery.

### Instagram internal feed (F8d)

When the document has no vertical range, a hidden managed Home capture
may use a single scrollable ancestor of visible, identified feed articles.
Exclude dialogs, carousels, side panels and ambiguous roots. Require a
captured identity before moving. Each step uses the original scroll count,
settle time and remaining browser budget. Accept another snapshot only if
the anchor keeps its identity and its displacement agrees with scrollTop.
Restore the original element offset in the capture cleanup path.

For `scrollContainer=instagram_feed`, compare `instagramScroll.verifiedSteps`,
`outcome`, `restored`, elapsed browser time and fresh identities first seen
after the initial viewport. Check whether focus was preserved. Element
coordinates are local to this command. The window continuation mechanism
must receive no anchor and no progress signal from this path. Disable
`instagramInternalScroll` to restore v185 behavior independently of the
document recovery switch.

The local fixtures reproduce a 917 px viewport with 2,306 px remaining.
They test the target and restoration mechanics. Only a subsequent live
comparison can measure additional useful posts or layout compatibility.

### Instagram target selection (F8e)

Read `coverage.instagramScrollSelection` separately from
`coverage.instagramScroll`. The former records the target decision. The
latter records movement on the chosen root. A legacy `nested_scroll` outcome
only establishes that the window had no range and a scrollable ancestor
was observed later. It cannot identify the original rejection.

- `before` describes the check before snapshot zero. `after` describes
  the revalidation of a selected root, one new check for a transient
  layout, or why no check ran. `atMs` is relative to capture start.
- For each check, inspect `reason` first. Available numeric fields describe
  the document range, viewport, article counts, candidate root size and
  remaining range in CSS pixels. Missing measurements are unknown.
  `probe_error` contains no exception message, URL or DOM identifier.
- `dialogState=hidden` means every detected dialog has a `display:none`
  ancestor or is itself hidden that way. A native modal, a dialog owning
  focus or the feed, an unproven state, or a potentially blocking subtree
  stops the scroll. `dialogInViewport` describes only the bounding box of
  a blocking dialog. An empty box cannot authorize a scroll because a
  descendant or backdrop may still be visible.
- A transient layout can qualify for one immediate recheck, without a
  timer or new grant. Ambiguous roots, excluded panels, focus changes,
  and errors cannot authorize an internal scroll. `switchedAfterSnapshot`
  means the initial snapshot used window coordinates. Further offsets
  belong to the element. No element anchor is sent for window continuation.
- `selected` alone does not establish progress. Inspect the latest
  `instagramScroll.validation`, `outcome`, `verifiedSteps`, any
  `verifyReason` or `errorPhase`, and `restored`. Attribute fresh identities
  and selections to the earliest snapshot containing their evidence keys.

### Instagram notification diagnostics

For the first managed Home snapshot, inspect
`coverage.instagramScrollSelection.notificationDiagnostic`. In a multi-round
run use the first round's coverage. The existing `notificationPrompt` outcome
is unchanged. An absent diagnostic means unknown. v219 and earlier cannot
distinguish the causes of `unverified`.

Version 1 records one terminal `phase`, a `reason` and `clickAttempted`.
An attempt means the adapter reached the click call. It does not prove
dispatch, dismissal or scrolling. The report contains only fixed codes
and a boolean. It never includes DOM text, accessible names, identifiers,
URLs, coordinates or exception messages.

| Phase | What to check |
| --- | --- |
| `eligibility` | No action ran. Check quota, time, focus and permission to mutate this capture tab. |
| `context`, `before_click` | Inspect `context` for a lost tab, route, surface, focus, feed or cancelled operation. The button may also be detached or the time remaining insufficient. |
| `dialog` | Compare the original `before.dialogDiagnostic` with the current dialog count, ownership and prompt checks. For `protected_content`, `protectedKind` identifies a link, form, frame, feed or another interactive element. |
| `prompt` | Check for missing, duplicate, hidden or nested text, or a traversal limit. |
| `controls` | Two controls can include a role-only button. `non_native_button` means a control was not an HTML button. Form ownership, disabled or bound controls and rendering have separate reasons. |
| `labels` | For `pair_unverified`, inspect `deferLabel` and `enableLabel`. Only failed matches are reported. Values are `unrecognized`, `text_mismatch`, `aria_mismatch` or `indirect_label`. |
| `hit_test` | Distinguish empty bounds, no target and an occluded center point. |
| `click`, `settle` | An operation failed, the context changed, a dialog still blocks the feed, or the guard cleared. Check `after.reason`, verified steps and restoration separately. |

In v220, `prompt / not_rendered` combines failed visibility and missing
layout. The updated prompt check reports `hidden_style` for hidden visibility
or zero opacity on the text parent, `no_box` for missing layout and
`not_rendered` for remaining visibility failures on ordinary elements.

The optional `promptLayout: "contents"` marks a text parent with
`display: contents`. It can appear even when a later control check fails.
The adapter checks up to eight consecutive wrappers and the first ancestor
with a box (`wrapper_limit`, `hidden_wrapper`, `hidden_ancestor`). It requires
nonempty text rectangles inside both the dialog and viewport. Each rectangle's
center must hit the text's immediate parent. Failures are `no_text_bounds`,
`text_outside` or `text_obscured`. A range alone can include transparent text.
All button, label, ownership, budget and final hit checks still apply.

#### Instagram notification visibility (IG2 and IG3)

On a prompt visibility failure, `notificationDiagnostic.obstruction` reports
the nearest observed blocker. Depth zero is the element containing the text.
The walk includes the dialog and stops after 16 elements. The reasons are
`transparent`, `display_none`, `visibility_hidden` and `content_hidden`.
`path_incomplete`, `unavailable` and `unexplained` leave the cause open.
This field describes the failed check, even if there were no earlier samples.

The optional sibling `instagramScrollSelection.notificationVisibility`
summarizes existing freshness probes and one sample after the first snapshot.
Only the first leased, mutation-eligible managed Home capture in a minimized
window requests this observation. No extra poll, delay or action is scheduled.
The page keeps weak references for comparison. The report excludes raw text,
URLs, CSS, animation names and identifiers.

- `probes` counts freshness checks (at most eight). `samples` counts matched
  prompt observations including the snapshot check. `spanMs` measures time
  between matched observations, not time since the popup appeared.
- `comparison` is `changed` or `unchanged` for observed visibility and opacity.
  A different text node, wrapper path or disappearing dialog interrupts
  comparison. Missing probes and bounded traversal failures are incomplete.
  Fewer than two matching samples are insufficient.
- `first` and `last` describe the text at each end. `rendered` means the
  visibility check passed. Button and ownership checks are separate.
  `opacity` reports the direction across matching wrappers. `varied` means
  both increases and decreases occurred.
- `firstAnimation` and `lastAnimation` describe animation state on that path.
  `mixed` marks different simultaneous states.
  Up to eight animations per element are considered. `clock` compares the
  same animation object on the same element in consecutive samples. A moving clock alone does
  not prove a fade. A stationary clock cannot establish a permanent stall.

For example, a transparent wrapper at depth one with unchanged opacity and
a moving clock warrants checking which property was animated. A change from
transparent to rendered provides evidence of a visibility transition. Only
the existing live checks can authorize deferral. Never retry using this report.

#### Transparent ancestor clocks (IG7 passive)

Look under `notificationVisibility.rendering` for a complete comparison with
the same transparent blocker at every matched observation. This field is
absent on older builds, missing or interrupted comparisons, and when the
blocker clears or changes depth. Check the probe count, sample count, span
and final `notificationDiagnostic.obstruction` before comparing runs.

- `depth` uses the same zero-based wrapper path as the obstruction.
- `documentClock` compares finite `document.timeline.currentTime` values.
  A missing reading makes the result `unknown` for the entire series.
- `opacityAnimation=running` requires one direct effect with differing
  explicit opacity keyframes on that element, the document timeline, a
  nonzero finite playback rate, and the same running animation and effect
  objects throughout. Pseudo-elements and effects on other wrappers do not
  count. A constant or implicit endpoint is `indeterminate`. More than one
  opacity effect is `multiple`. Other outcomes are `none`, `pending`, `paused`,
  `inactive`, `zero_rate`, `other_timeline`, `unavailable` and `changed`.
  Each effect is checked for at most 64 keyframes. Longer lists yield
  `unavailable`. No keyframe values or animation identifiers are reported.
- `animationClock` compares that running animation's time independently of
  the path-wide `clock`. Other states return `unknown`. Both clocks report
  `moved` for any observed difference and `unchanged` for equal readings.

For a hidden document, a sustained transparent blocker with a running
opacity effect and both clocks unchanged over a nonzero span matches the
IG5/IG6 stalled fixture signature. This does not identify a pending frame
callback, prove causation, or establish that the animation cannot resume.
The sampler adds no callbacks, timers, probes, focus changes or actions.

`operation_failed` identifies an exception in the recorded phase. Never
retry a click from this evidence. A later capture must independently
verify its own window, document, prompt, controls and budget.

#### Compare a stalled notification with the isolated reveal (IG8)

Read `coverage.instagramScrollSelection.notificationVisibility.rendering.profile`
on the same capture as the obstruction. The optional profile requires a
running opacity animation and unchanged animation and document clocks
throughout the comparison. A missing profile is inconclusive. Older traces,
moving clocks, ambiguous opacity effects and interrupted samples cannot
establish a match. Inspect the IG7 fields first.

| Field | Meaning |
| --- | --- |
| `kind` | `css_animation`, `css_transition`, `other_animation` or `unknown` from browser object types. |
| `effects`, `properties` | One or several effects on the blocking element. The opacity effect is `opacity_only` or `mixed`. |
| `path` | `rise` requires 2–8 keyframes with explicit endpoints and nondecreasing opacity from zero to one. Other outcomes include `implicit`, `other_endpoints`, `non_monotonic`, `over_limit` and `unknown`. |
| `duration`, `delay` | A positive duration up to 500 ms, longer, zero or unknown. Delay includes the start and end. |
| `direction`, `fill`, `iterations`, `rate` | Fixed categories for direction, fill mode, repetition and playback rate. |
| `shape` | `match` describes one opacity-only CSS animation with a rise, a positive duration up to 500 ms, no delays, normal direction, fill `both`, a single iteration from zero and rate one. Other outcomes are `different`, `unknown` and `changed`. A change in the observed categories drops the individual fields. |
| `controls` | `inside` requires the same two native button nodes in order under the blocker at every observation. Other outcomes are `outside`, `not_native_pair`, `unknown` and `changed`. A transient replacement or reorder stays changed. |

For a like-for-like comparison with the v223 incident, check the managed,
minimized, unfocused Home window, hidden document, dialog focus, final
`prompt/not_rendered` refusal, transparent depth 5, six probes and seven
matching observations over at least 1,250 ms. Record `shape` and `controls`
separately. An effect can match while the button pair changes. A different
depth or sampling window needs separate review.

The sampler reuses the bounded dialog walk and keyframes. It reads computed
timing without requesting a frame, changing playback or extending the wait.
The profile compares categories only. It cannot establish exact timing
within a duration band, button labels, hit targets, painted pixels or a
working scroll. No DOM content, CSS names, raw keyframes or exact effect
times are exported. No profile authorizes an action.

#### Instagram notification timing (IG9)

Use `coverage.instagramScrollSelection.notificationTiming` to answer whether
the notification prompt was present in the DOM before, during or after
minimization. This field is optional. Compare only the first delivery in the
first adaptive round on a newly opened, managed, unfocused Home tab. An
unfocused normal window is eligible for timing even if the scroll guard
rejects it. The IG7 sampler and existing click rules stay unchanged.

The optional Instagram grant registers a top-frame, isolated-world script
for the exact `https://www.instagram.com/` Home URL at `document_start`.
Ownership is unknown this early. The observer sees structural changes on a
background Home navigation and records no text, layout, CSS or animation
data. It has a 15 s deadline, 256 mutation deliveries, a shared budget of
4,096 records and changed nodes, and at most 16,384 element checks. Focus,
navigation or a conflicting modal invalidates the measurement. An idle
injection cannot reconstruct a missing start.

The worker uses the existing capture progress binding to supply transient
clock readings only for a matching tab and window lease. The document must
have started between window creation and lease binding. A moved feed must
also retain its pinned document ID. The adapter confirms one exact
notification prompt in the original dialog on the same attempt. It checks
the insertion times of the surviving text node and its ancestors so a
late prompt does not inherit the timestamp of an empty shell. The probe
adds no tab messages, window actions, rendering requests or waits to capture.

| Field when `status=observed` | Interpretation |
| --- | --- |
| `startMs`, `dialogMs`, `promptMs` | Observer start, first matching dialog and first observation of the surviving prompt, relative to the original window creation call. |
| `documentHidden` | Document visibility at the prompt sample. A hidden document alone cannot establish a minimized window. |
| `first`, optional `moved` | Original and reparented windows are compared separately against the same prompt. |
| `phase` | `before` precedes the explicit minimize request. `during` includes either millisecond boundary through the first verified minimized, unfocused readback. `after` follows that readback. |
| `requestMs`, `confirmedMs` | Offsets for the existing window update and verified readback. The actual transition lies somewhere within the interval. |
| `fromRequestMs`, `fromConfirmationMs` | Signed prompt offsets. Negative values mean the prompt was observed earlier. |
| `already_minimized`, `not_requested`, `unverified` | No dated transition. Creation asked for a minimized window. It was already minimized, there was no separate update, or the request lacked reliable confirmation. Optional `seenMinimizedMs` dates a readback only. |
| `moved.paint` | Position of the prompt relative to the nominal 300 ms paint allowance when requested. This does not prove rendering occurred. |

Other statuses carry no timings. Keep missing or inconclusive observations
separate from confirmed ones. `not_observed` means no matching modal was
observed by the cutoff. `unconfirmed`, `ambiguous`, `dialog_changed` and
`text_changed` indicate uncertain identity. Document, clock, lifecycle,
resource and delivery failures also produce status-only results.

For a live comparison with v224, group by initial window state, explicit
minimize and move. Compare the IG7 obstruction and IG8 animation fields
alongside timing. A mutation callback dates detection. It cannot establish
the exact insertion time, visibility to a user or a safe click. Do not infer
the transition from a later lifecycle event or change the capture allowance
from this evidence alone.

#### Instagram rendering pilot (IG10)

This experiment checks whether a single late move lets Chrome finish a
stalled entrance animation. Run it only in a supervised, unpacked development
capture profile. A background window may cover the desktop briefly. Check
Windows foreground, keyboard focus and overlap independently of Chrome.

1. With the capture host connected, open the extension popup and expand
   **Instagram rendering test · Dev**. Select **Arm once**. No capture starts.
   **Cancel test** revokes permission. A move already submitted to Chrome
   must finish containment and cleanup.
2. The grant expires after ten minutes or on loss of the host identity.
   A worker wake can reuse the same extension session. The first qualifying
   capture consumes the grant before collection, even if no popup matches.
   There is no automatic rearm. A feed recovery earlier in that capture
   excludes a second move.
3. Use a fresh minimized, unfocused, isolated Adaptive Home tab on the first
   delivery. Keep snapshot zero. The trial suppresses prompt dismissal even
   if the button is already visible. A late move requires the IG9
   `first.after` timing, stable hidden prompt, unchanged clocks for at least
   one second, the depth-five mixed CSS reveal and both original buttons.
   The existing move requests an unfocused minimized window for the same tab.
   If Chrome returns a normal unfocused window, the existing 300 ms interval
   allows rendering before minimization. No additional interval is requested.
4. Inspect `coverage.instagramScrollSelection.notificationRenderPilot` and
   the surface lifecycle. The pilot emits bounded results without page text,
   account or browser identifiers. `moved` records a completed transfer.
   `elapsedMs` covers the guarded attempt. `focusEvent` records an observed
   Chrome focus change or mismatch. Chrome cannot prove desktop invisibility.

| Status | Meaning |
|---|---|
| `not_matched` | Incomplete binding, prior scroll or unmatched stall. |
| `cancelled`, `declined` | Timing, authority, identity or another precondition prevented the check. |
| `no_paint_interval` | Chrome did not provide the normal background interval. |
| `still_hidden` | The prompt still has a visibility blocker. |
| `unverified` | The same document could not prove completion and eligibility. |
| `rendered_ineligible` | The animation completed but control validation or hit testing failed. |
| `eligible` | Same controls, trusted animation completion, two advancing frames, visible prompt and both hit targets verified. |
| `focus_changed` | Focus changed during verification. Treat the run as unsafe. |

Stop on any focus change, visible interruption, lost document or uncertain
cleanup. Check release of the moved surface in the capture journal. A failed
transfer can end the capture with a lifecycle error before there is a report.
Keep the pilot off until review. No result proves dismissal, scrolling or
additional Timeline items.

## LinkedIn

Keep the initial scroll. It accounted for 32 of 39 selections in the F1
window. Of 29 continuations, 26 returned no additional key. Their combined
cost across all 29 was 151,752 browser ms. One productive continuation first
found a new key on the last scroll.

Skip the final scroll only on a verified continuation with no new identities.
Require the same final position (within two pixels), block count, ordered
identities, substantial text, author, kind and publication metadata. Exclude
labeled ads. Require a complete snapshot and a captured card overlapping the
projected strip. Loading, an incoming card or uncertain layout keeps the
normal scroll. Existing same_card decisions remain independent.

Offline replay on the same observations reconstructed anchors from the
previous capture at the observed start position. Nine continuations matched
the repeat checks and had a prior unknown layout decision. Historical
snapshots cannot establish live overlap. This is a candidate count only.
The fixture saves one 1,400 ms settle and preserves the new key when a card
enters on the final scroll. The fixture clock does not measure live savings.

For a live comparison, count coverage.linkedInScrollDecision equal to
repeated_frontier on later observations. Compare incremental browserMs,
new organic keys and selections first found on continuation per comparable
run. Keep same_card stops separate and count cumulative browserMs only once.

## X

F1 measured 76 distinct organic keys, 66 decisions, 26 selections and
175.564 seconds of additional browser time across 33 continuations.
Of the 15 continuations with no initial evaluation, four items were
selected later. Keep these opportunities. A repeated final snapshot
can also signal an opportunity if an unseen primary status is mounted
within one step below the viewport. Never count that prediction as a
capture. Require previous actual identity gain in the command, a real
anchor, movement, complete evidence, time and remaining slots.
The fixture changes no_gain to progress for this case alone. Repeats,
distant nodes and partial evidence still stop. No historical offscreen
DOM is available to estimate additional selections or elapsed time.

Of 103 completed F1 runs, 48 initial observations stopped with no_gain
after movement and actual identity gain, a complete capture, a repeated
final snapshot and a usable anchor. Of those 48, 32 had no evaluation
and 43 had no selection. Median browser time in that subset was 9,153 ms.
These are prerequisites only. Mounted candidates and remaining time
must be verified live.

Count coverage.frontier.unseenAhead separately from adapterFrame.stop
and actual follow-up observations. The signal carries no post contents
or predicted identifier. Exclude confirmed ads from the probe. Compare
additional organic keys, selections, empty runs and cumulative browser
time against F1. A failed DOM probe preserves the existing capture.
