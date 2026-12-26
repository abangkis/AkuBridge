# Adapter verification for AkuBrowser

## Original offline baseline

Local evidence for DE run `e726cfce-737b-4285-8c71-001bab416916` on 2026-12-26. Node v24.16.0 ran against isolated working copies. The local source baselines were AkuBridge `9ebf1fdc6757e5d778f6cef734ab8bbe323178ee` and AkuSidecar `71f3fae3687bccd91a82b67b5eef40445cdba5ed`. Remote freshness was not established. These results predate integration. They do not establish installed behavior.

## Reader outcomes and source boundaries

B denotes `AkuBridge/test/` and W denotes `AkuSidecar/internal/collection/workerassets/shared/test/`. Suite names below omit `.test.mjs`. All observations use local fixtures. Browser means the Bridge code running against fixture DOMs. Headless means the owned worker code with fixture page methods. Neither represents a live session.

| Source and paths | Before | After | Evidence and remaining limits |
| --- | --- | --- | --- |
| X · Browser and Headless | The unrelated video pair was already separate. Quote metadata and recapture matching depended on the shared controller. | A1 preserves both videos. C2 routes target checks, quote annotation and probing through X. The worker tests cover the shared verdict and distinct observation status. | B adapter-results, x-source-readiness, x-hls-capture, W x-capture-parity and x-candidate-quality-parity. Real Chrome DOM parity skipped. No live X navigation. |
| LinkedIn · Browser and Headless | One poster could receive a different stream. A nested avatar and a self-link could become primary facts. An accepted MP4 could leave a degraded report. | A1–A4 keep two assets, filter nested metadata, require a distinct repost parent and re-evaluate saved facts. D2 also retains immediate recovery at zero retries. Every video needs a safe stream. | B adapter-results, linkedin-cover-recovery, linkedin-permalink-policy and W linkedin-capability-parity. No authenticated feed, playback or live timing measurement. |
| Instagram · Browser and Headless | A partial refresh of B dropped A. Distinct bound slides could collide on a poster or move during partial updates. | A1 and A5 preserve distinct assets and independent expiries. D1 keeps slide order and ignores exact replays. Conflicting or complete new cache evidence replaces the old list. | B adapter-results, instagram-adapter, instagram-main-world-media-resolver, W additional-source-media, instagram-capability-parity and instagram-video-recovery. No live carousel or expiring CDN test. |
| Facebook · Browser | The unrelated video pair collapsed. Comments and related clips could count as primary media roots. | A1 and C4 separate videos and use the same ownership filter for extraction and quality. Conflicting owners cannot identify a stream. The reader retains text and an unresolved reason. | B adapter-results, facebook-adapter and facebook-main-world-media-resolver. Facebook Headless remains outside supported production scope. Worker photo and dialog fixtures do not qualify a new mode. See AkuSidecar/docs/collection-modes-roadmap.md. |

## Controller and evidence checks

| Area | Observed outcome | Repeatable evidence |
| --- | --- | --- |
| B1–B2 · Ownership | A missing owner or provenance cannot yield a verified asset. A changed card cannot receive recovery for its previous owner. A deferred lookup uses the captured ID and saved facts. | B adapter-results, linkedin-cover-recovery, source-adapter-conformance |
| B3 · Authority | The controller bounds scroll, slot and time allowances. It handles aborts and refuses unknown actions. Source strategies cannot extend permission. | B linkedin-continuation, bounded-capture-policy, media-recovery-runtime |
| C1 · LinkedIn | The four simulations below have identical stop reasons, discovery counts, scrolls and elapsed time before and after extraction of the continuation strategy. Deadline and abort prevent late ingest. | B linkedin-continuation, linkedin-cover-recovery |
| C2 · X | Remaining slots and anchor continuity constrain probing. A wrong target is rejected. Expansion skips quoted controls and respects expiry. | B linkedin-continuation, x-source-readiness, capture-primitives, W bounded-expansion-parity |
| C3 · Instagram | Only verified feed movement counts. Wrong anchors, changed context and budget exhaustion preserve the original result. Restoration after exceptions and failures to restore are tested separately. | B linkedin-continuation, source-catalog, W instagram-video-recovery |
| C4 · Facebook | The fixture checks primary owner, comment, related clip, conflicting links and bounded resolver traversal. No live scrolling, cancellation or position restoration was exercised specifically on Facebook. | B facebook-adapter, facebook-main-world-media-resolver, adapter-results |
| D1 · Consumers | Equal text with separate native IDs stays separate. Repeated input yields one post per identical record in a snapshot and no extra recovery credit. The Timeline helper preserves two bound slides and one unbound entry. | B adapter-results, W additional-source-media and AkuSidecar/test/timeline-media-carousel. No Go ingestion or database round trip. |
| D2 · Publication | Both LinkedIn controllers accept direct and in-budget late streams. Missing and expired streams remain unresolved. A second stream cannot clear the first poster's issue. The worker reports observed URLs as playback unverified and never grants admission through assessment. | B adapter-results calls collectBoundedObservation. W linkedin-capability-parity calls captureIsolated. Both inspect the emitted block, snapshot and coverage without a manual assessment pass. The four timing cases were not repeated end to end for the other sources. |

### LinkedIn continuation simulation

| Case | Discovered keys before / after | Scrolls before / after | Simulated ms before / after | Stop reason |
| --- | --- | --- | --- | --- |
| Covered card | 1 / 1 | 1 / 1 | 1400 / 1400 | covered_by_captured_card |
| Incoming post | 2 / 2 | 2 / 2 | 2800 / 2800 | budget_exhausted |
| Loading | 1 / 1 | 2 / 2 | 2800 / 2800 | budget_exhausted |
| Repeated frontier | 0 / 0 | 1 / 1 | 1580 / 1580 | repeated_frontier |

The B linkedin-continuation fixture uses projectedScroll with default options, incoming, loading, and short plus repeated. The clock is synthetic. No live performance conclusion follows.

## Results and reproduction

The new B adapter-results suite was also evaluated against the unchanged local Bridge tree. One X control passed. Eleven behavioral checks failed and the ownership contract was absent. All 13 checks pass on the candidate. This count includes several checks for the same underlying issue. The comparison group below passed 162 tests on the original tree and 163 on the candidate, including a new strategy cancellation check.

| Final offline selection | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Bridge | 1055 | 0 | 0 |
| Shared worker | 330 | 0 | 1 |
| Timeline | 17 | 0 | 0 |
| Total | 1402 | 0 | 1 |

The comparison runs are excluded from the final total. No unresolved regression was observed within this selection. The real X DOM test requires a separate Chrome run. Browser launchers, extension packaging, other omitted suites, Go persistence, authenticated pages, visual playback, deployment and live cancellation remain unverified. The original fixture run left active extension versions and capabilities unchanged.

Run the following commands in a fresh PowerShell process from the directory containing both complete source trees with the candidate files applied. The local verification used the unchanged sibling Timeline sources. The explicit selection avoids starting a browser.

```powershell
$files = Get-ChildItem -LiteralPath AkuBridge/test -File -Filter '*.test.mjs' | Where-Object { $_.Name -notin 'facebook-video-ownership.test.mjs','extension-package.test.mjs' } | ForEach-Object { $_.FullName }
node --test --test-isolation=none --test-reporter=spec $files
$env:AKU_OFFLINE_CHROME=''
$files = Get-ChildItem -LiteralPath AkuSidecar/internal/collection/workerassets/shared/test -File -Filter '*.test.mjs' | Where-Object { $_.Name -notin 'borrowed.test.mjs','adapter-extract.test.mjs','linkedin-card-ownership.test.mjs','instagram-dom-shadow.test.mjs','linkedin-dom-shadow.test.mjs','worker-diagnostics.test.mjs','x-passive-evidence.test.mjs','x-full-text-parity.test.mjs','instagram-caption-expansion.test.mjs' } | ForEach-Object { $_.FullName }
node --test --test-isolation=none --test-reporter=spec $files
node --test --test-isolation=none --test-reporter=spec AkuSidecar/test/timeline-media-carousel.test.mjs AkuSidecar/test/timeline-video-quality.test.mjs AkuSidecar/test/timeline-media-layout.test.mjs
```

To compare controller behavior, run the same group on each tree.

```powershell
node --test --test-isolation=none --test-reporter=spec AkuBridge/test/linkedin-continuation.test.mjs AkuBridge/test/linkedin-cover-recovery.test.mjs AkuBridge/test/x-source-readiness.test.mjs AkuBridge/test/media-recovery-runtime.test.mjs AkuBridge/test/facebook-adapter.test.mjs AkuBridge/test/facebook-main-world-media-resolver.test.mjs AkuBridge/test/instagram-adapter.test.mjs AkuBridge/test/source-adapter-conformance.test.mjs
```

## Integration follow-up for 0.9.69 / v196

The integration candidate synchronizes the Bridge manifest, background entry point, Sidecar expectations and AkuBrowser source candidate contract. In real headless Chrome with local HTML, the previous Facebook test assumed that preview.jpg and a different structured thumbnail represented the same video. Run B facebook-video-ownership with isolated Chrome to check both variants. An exact poster match resolves playback. A mismatched poster stays separate and unresolved even when another valid stream is available. Both sets of checks passed under Chrome 159.0.8154.108. This evidence concerns DOM behavior only.
