# Adapter cleanup verification | development candidate v212

## Reference

The paired v211 inputs are AkuBridge f72fe0d and AkuSidecar 484fce8. Use sibling repositories and Node 24.16.0. The pre-change comparison passed 61 Bridge and 35 worker checks. The Bridge suite also passed 1,171 checks with the optional Facebook DOM fixture disabled. Three additional structured URL tests passed against the original adapter implementations before the move. The comparison uses synthetic evidence and does not measure live playback or installed behavior.

From AkuBridge, run

```powershell
node --test --test-isolation=none test/adapter-results.test.mjs test/source-adapter-conformance.test.mjs test/capture-quality-policy.test.mjs test/bounded-capture-policy.test.mjs test/source-adapter-runtime.test.mjs
```

From AkuSidecar/internal/collection/workerassets/shared/test, run

```powershell
node --test --test-isolation=none --test-skip-pattern='actual X DOM observer' linkedin-capability-parity.test.mjs instagram-capability-parity.test.mjs x-candidate-quality-parity.test.mjs
```

## Boundaries

| Source | Compare before and after | Keep source-specific |
| --- | --- | --- |
| X | Authored text, quoted media, unresolved media and conflicting video IDs | Poster identity, MP4 and HLS selection |
| LinkedIn | Matching cover, mismatched asset, missing stream, delayed evidence and card replacement | Exact hosts and playlist paths, independent owner checks |
| Instagram | Stable caption, partial refresh, unresolved slides and recovered media | Instagram CDN hosts, HEIC and slide order |
| Facebook | Original text with missing video, comments and unrelated clips excluded | Facebook hosts and image formats, Browser only |

The three structured adapters share finite positive rounding and the 8192 cap. The bounded policy independently filters small or unknown geometry and is also loaded without the registry for X. Preserve those entry points. Structured URLs require HTTPS with no credentials or non-default port. Fragments are removed and query serialization is preserved. Generic DOM URL handling has a different admission contract. Passing URL checks alone cannot prove ownership.

Browser owns retries. Compare its terminal decision with the worker at zero remaining retries. The worker re-evaluates normalized facts after recovery. The LinkedIn deferred fixture covers retry budgets zero and one and checks replay against a recycled card. Compare the snapshot report, original report, attempt count and remaining limitations. Preserve valid text even when a stream is missing.

For the full offline regression run, use `node --test --test-isolation=none` in AkuBridge and `node --test --test-isolation=none "internal/collection/workerassets/**/*.test.mjs"` in AkuSidecar. Real DOM fixtures are opt-in with AKU_OFFLINE_CHROME. The owned playback fixture requires AKU_TEST_CHROME_PATH. Use only Google Chrome headless with a fresh isolated profile, bounded lifetime and verified cleanup. These browser fixtures require no live account.
