# Local discovery pilot

The v181 baseline enables only Instagram Home. This candidate also enables
the LinkedIn continuation check. In bounded-capture-policy.js set
linkedInRepeatedFrontier to false for v181 behavior. Leave discoveryTrialSource
at "instagram" to retain its late mount check. An empty string disables it.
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
