# AkuBridge

[AkuBrowser](https://github.com/abangkis/AkuBrowser) / Capture extension

AkuBridge reads a limited part of a feed with the reader's permission.
For a post about a startup fund, it can supply the author, text, source
link and available media. Deciding whether another post repeats the same
announcement belongs to [AkuSidecar](https://github.com/abangkis/AkuSidecar).

Source candidate **`0.9.100`** / Chrome manifest **`0.9.100.0`** /
runtime **`source-adapters-v227`**.
The [source pin](https://github.com/abangkis/AkuBrowser/blob/main/contracts/source-candidate-identity.json)
and the [release reference](https://github.com/abangkis/AkuBrowser/blob/main/release/release-manifest.json)
serve different checks.

## Find your way

| Task | Start here |
| --- | --- |
| Install the app | [Windows guide](https://github.com/abangkis/AkuBrowser/blob/main/docs/windows-installation.md). The launcher loads the internal extension. |
| Recover a development connection | [Connect the development profile](#connect-the-development-profile) |
| Diagnose a missing or incomplete post | [Source adapters](docs/ADAPTERS.md) |
| Check authority, authentication or a wire message | [Local Bridge v2](https://github.com/abangkis/AkuBrowser/blob/main/contracts/bridge-contract-v2.md) |
| Trace a timeout, window or reload | [Read diagnostics](#read-diagnostics) |

## Connect the development profile

1. Start the development Sidecar through its Supervisor. Use its dedicated
   capture profile and load this checkout once as an unpacked extension.
   Leave personal profiles and installed app packages alone.
2. Open `http://127.0.0.1:11122` or use **Open AkuBrowser** in the popup.
   Sidecar owns setup and recovery. Verify the exact development extension
   origin, current heartbeat and [capabilities](bridge-capabilities.js).
   A second active installation can block readiness.
3. Choose a source in the app. The [permission page](source-permission.html)
   takes an explicit gesture. Check permission, dynamic script registration
   and account readiness separately. Revocation removes the persistent
   registration. The popup alone proves none of these conditions.

The [manifest](manifest.json) requests scripting, storage and alarms with
loopback hosts and optional source origins. The extension has no native
messaging permission. It cannot post, like, follow, reply or message.
Only a separate reader extension can invoke the Windows reader helper.

## Follow a capture

[Page relay](aku-browser-tab-bridge.js) or [split host](split-capture-host.js)
→ [service worker](service-worker.js) → [content runtime](content-script.js)
→ [adapter](docs/ADAPTERS.md) → Sidecar validation.

Both page and background dispatch claim durable work. The one-minute alarm,
post-capture checks and the connected split host's 20-second opportunity
while awake share the [session pump](background-session-pump.js). Sidecar
decides when a command is eligible. An extension wake grants no new work.

Check `run.captureCollector` before diagnosing a window. A mixed session
can have several owners. A `bridge` run uses extension surfaces.
`browser_quiet_hidden` and `native_pilot` belong to Sidecar workers.
`headless` remains readable in old records. A user-agent string cannot
select an owner. The [lifecycle policy](capture-surface-lifecycle-policy.js)
skips known non-Bridge runs, retires an entirely non-Bridge lease without
a window request and treats unknown ownership conservatively.

### Protect the reader's window

- **Quiet** normally shares one unfocused managed window across sources.
  A recorded inert placeholder keeps it alive between source releases.
  The multi-window trial isolates sources. The Bridge lane stays serial.
- **Adaptive fidelity** uses an eligible canonical source tab in a normal
  window. Preserve existing tabs, restore the prior tab and close a
  Bridge-created tab only while its lease and route remain valid.
  `openIfMissing` governs creation. A follow-up cannot open a replacement.
- A reader or adopted tab is user-owned. Detach a managed binding that
  becomes a native post. Preserve unrelated tabs and windows. Chrome
  focus state cannot prove which Windows application was in front.
  Losing restoration proof is a failure, never permission to take focus.

Use the session ID for a shared lease and the run ID for a standalone run.
[Journal](surface-cleanup-journal.js) every created surface. Release a
source when acquisition ends. Terminal cleanup and the alarm are idempotent
fallbacks. Reconcile on startup, reload and transfer to another lease.
When a closed window remains in inventory, bounded checks after 100, 250
and 650 ms can establish absence. An ambiguous tab stays pending. Only a
verified [receipt](surface-cleanup-receipt.js) authorizes continuation.

## Read diagnostics

Start with the affected run in Update Inbox. Correlate operation, phase,
outcome and sequence. Prefer the first failing condition over the last
message in the console.

| Symptom | Inspect | Interpretation |
| --- | --- | --- |
| No action reaches capture | [Split queue](diagnostics/split-capture.js), `capture_host` and `background_dispatch` | Worker receipt of CONNECT and host acceptance are different. Compare `pending.gap_ms` and `split_poll.gap_ms` for the same owner. A gap can include running work. |
| Surface preparation fails | [Capture decisions](diagnostics/capture-decisions.js), `surface_delivery` and `background_lease` | Read the last phase, move or decline reason, requested and observed window states, cleanup and any `worker_recovery`. |
| No candidates or links | [Readiness layout](diagnostics/readiness-layout.js), [X replies](diagnostics/x-reply.js), [LinkedIn recovery](diagnostics/linkedin-recovery.js) | Separate structural, visible, eligible and admitted evidence. A missing measurement stays unknown. |
| Content times out | [Transport](diagnostics/chrome-transport.js) and [timing](diagnostics/bridge-timing.js) | A cached phase proves progress up to that point. Missing or out-of-order events cannot prove the final cause. |

[State core](diagnostics/state-core.js) serves the Bridge [recorder](diagnostics/recorder.js)
and Node consumers. Follow the [field allowlist](diagnostics/bridge-contract.js).
Correlate extension, attempt, tab, source, top frame, document and monotonic
sequence before accepting a push or fallback read. Missing document proof
disables correlated diagnostics without stopping capture. Each producer
allows 64 sends with one in flight and one coalesced pending. Bound active
recorders to eight per world and worker cache to 32 attempts for 120 seconds.
Discard on settlement or replacement. Never send raw DOM, post text, URLs,
tokens or ownership credentials in these diagnostics. Sampling cannot
extend capture deadlines.

The [original diagnostic reference](https://github.com/abangkis/AkuBridge/blob/0414ded2a45c98ccff0440658aa9c2f1ae9c5d6e/diagnostics/README.md)
preserves the passive observation and foreground experiment procedures.
Those development-only tests need their own scope and consent. Normal
checks never require a foreground experiment.

## Test and deliver a change

Use a current Node.js with the test isolation flag. For a clean dependency
install use `npm ci` against [the lockfile](package-lock.json).

```powershell
npm run check
npm run package:verify
node ../AkuBrowser/scripts/check-runtime-identity.mjs .. --source-candidate
```

The package verifier checks local references, module imports and version
alignment, then prints a file manifest and SHA-256 fingerprint without
writing an artifact. For source-specific fixtures use [adapter checks](docs/ADAPTERS.md#test-the-boundary).

For a runtime change advance the package version, Chrome version and
runtime revision together across the package, lockfile, manifest,
capabilities, content script, Browser source pin and Sidecar expectations.
When replacing a cached worker graph, select a new thin
`service-worker-entry-vN.js` and keep logic in the shared worker.

### Reload safely

For an authorized reload use Supervisor's `bridge reload` or `bridge validate`
with the actor and a unique request ID. The [reload coordinator](reload-coordinator.js)
reserves admission before inventory. Active work, a still-running content
promise, an unproved close or failed inventory blocks reload. Keep the
fence through result acknowledgement and `runtime.reload()`. Never close
a surface to make the check pass.

After an interruption, require the same reconnected split host, matching
terminal session and runs, verified journal cleanup, no interrupted tabs,
settled requests and a clean checkpoint readback. Missing proof keeps the
operation blocked. Do not replay the command. A new extension incarnation
does not inherit ownership.

Verify the expected build in a new heartbeat and inspect the cached module
against the reviewed file. A browser restart alone cannot establish which
worker loaded. Record activation separately from a live feed result.

**Next** · [Understand the four adapters](docs/ADAPTERS.md)
