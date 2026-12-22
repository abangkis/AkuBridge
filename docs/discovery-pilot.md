# Local discovery pilot

Development candidate v181 enables only Instagram on Home. Restore an empty
discoveryTrialSource in bounded-capture-policy.js for baseline behavior.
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
