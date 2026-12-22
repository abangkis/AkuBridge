# Discovery route review for stage F

Keep automatic discovery on Home Feed. This review covers installed code
capabilities as represented by the source catalogue. It makes no claim about
unverified platform features, account access or how a platform ranks visits.

| Adapter | Existing read path | Option to evaluate only after explicit choice | Recommendation and recovery |
| --- | --- | --- | --- |
| Instagram | Home at www.instagram.com/ | Explore could diversify creators, but its grid lacks verified feed identity and continuity handling. | Evaluate late mounts on Home first. Discard a proposed alternate route and retain Home if evidence or consent is absent. |
| LinkedIn | www.linkedin.com/feed/ and the managed /feed/foryou/ redirect | Content search could target projects, but submitting a query discloses intent and requires a separate results parser. | Preserve productive initial scroll. For You is a redirect, not an independent experiment. Remain on the canonical feed. |
| X | x.com/home | Search could recover sparse topics, but queries expose interests. A different Home tab can share the same URL and change account state. | Prefer the nearby-status pilot. Do not switch tabs automatically. Revert to normal Home collection on uncertainty. |

Reader permalinks are not discovery routes. A hostname grant alone cannot
authorize a route or native action. The local route tests check examples,
not every possible URL or query. A future route requires an explicit choice
of source, purpose, query disclosure and duration, plus eligibility and
revocation checks before dispatch. Missing or revoked host permissions block
capture. Do not request replacement grants automatically. If consent for
an alternate route expires, discard its queued work. Only resume Home on
a normal authorized update with existing access.

## Feedback boundary

Timeline More and Less submit a direction and optional reason to the local
Sidecar feedback endpoint. The handler calls Engine.AddFeedback and the local
store. Neither action maps to native like, follow, hide or comment. The Bridge
collection command accepts collect_visible. Tests exercise the real local UI
handlers with a stub transport and the worker admission function with missing
and revoked permissions. They do not simulate social activity or prove what
a platform infers from normal visits. There is no evidence here that sending
native feedback improves supply. Keep native actions manual.

## Decision after the v184 rollout

Investigate Instagram Home scroll reach first. A reader seeing the same
card could be seeing the limit of our capture, even if the platform has
more to offer. We cannot infer that the account needs more native feedback.
Keep LinkedIn and X on Home. Keep More/Less local on all three platforms.

### Comparable opportunities

Use AkuSidecar's `scripts/discovery_audit.py` with `--v2` from
2026-12-22T15:25:09+07:00 through 2026-12-22T20:04:00+07:00 exclusive.
This covers v183 and v184 with New. Of 14 sessions, one continuity bypass
is excluded. The other 13 include scheduled and manual use. Failed sources
count as attempts only. Organic occurrences count a key once per run,
distinct keys once per window. Freshness comes from continuity. Selections
precede publication and do not establish reader satisfaction.

| Source | Completed | Organic occurrences | Distinct keys | Fresh | Selected | Selected first seen on continuation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Instagram | 12/13 | 17 | 4 | 1 | 1 | 0 |
| LinkedIn | 11/13 | 24 | 19 | 16 | 11 | 2 |
| X | 12/13 | 58 | 31 | 14 | 8 | 3 |

No source reported a changed resurfacing. These windows describe exposure
under the pilots. They cannot estimate the effect of an untried route.

### What would change the decision?

- **Instagram (F2).** Eight of 12 completed runs stopped with
  `no_movement`, including all three v184 runs. Across the longer window
  starting at 14:48 WIB, 12 of 19 completed runs had this stop and none
  recorded `instagramLateMount`. A late check requires prior growth.
  Inspect the scroll container, available range and deltas before and
  after the attempted scroll, before restoration. Check whether a new
  identity enters the viewport. If movement works but Home still repeats,
  consider a separately approved, read-only Explore trial. First validate
  grid identity, ad exclusion and continuity with offline fixtures.
- **LinkedIn (F3/F7).** Seven completed runs continued. No observation
  reported `repeated_frontier`. Two selections depended on continuation.
  Preserve it. On v184 two feeds became ready after moving and one was
  ready directly. None reported `layoutRetry`. Wait for a hidden feed
  before judging recovery. Readiness failure does not establish poor supply.
- **X (F4/F6).** Ten completed runs continued. At 15:36 WIB on v183,
  `unseenAhead` appeared once. The selected fresh post was already in
  the signaling observation. The next observation added 4,376 browser ms
  (15,992 minus 11,616 cumulative), one unchanged key and zero selections.
  Do not credit the signal for that earlier selection or remove all
  continuations. On v184 all eight X commands were claimed. Neither
  pending cleanup nor the offending LinkedIn route recurred, so isolation
  during that failure remains unverified in live use.

For a future trial, name the source, purpose, exact route, any disclosed
text and expiry before opt-in. Keep the same budget. Stop on unexpected
navigation, lost continuity, duplicate publication or permission changes.
Returning to Home cannot retract a disclosed query. A native action
requires a separate direct reader choice even during an authorized trial.
