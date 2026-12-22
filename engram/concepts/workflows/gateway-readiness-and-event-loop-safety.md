---
created: 2026-09-13
updated: 2026-10-19
---

# Gateway readiness and event-loop safety

Readiness is a user-visible latency and availability contract. A synchronous SQLite call with `busy_timeout`, a whole-transcript/session scan, or a command queue drain can block timers, sockets and Kubernetes readiness at once. Do not conclude that a named operation caused a stall merely because it preceded the warning: the 0.3.193--0.3.196 investigation ultimately found the command queue's drain, superseding the earlier SQLite-only attribution.

## Cold boot attribution

The September fixes separate three scans: ACP startup now uses schema v7's partial ACP index; compaction-report repair scans at most 256 keys per slice; the history locator checks a covering `chat_history_index(schemaVersion)` index before its cold pick and indexes `session_locator_state(state)`. The multi-second native `get` was initially misattributed to report repair: the later deployed chunk identified `selectColdCatchupCandidate`. The report fix was useful independently.

Native SQLite/fs self-time must be charged to its application caller. The profiler also prints repository frames when dependencies dominate. Use `PLAYER_ONE_BOOT_MARKS=1` for core/preflight/first-plugin-build spans; `PLAYER_ONE_BOOT_TRACE` is the separate module-load firehose. A step's process-wide CPU during a config-lock wait is not that step's cost.

An empty jiti cache can mean compiled plugins needed no transpilation, while `jitiRequire` still spends time resolving a cold module graph. A configured TypeScript source plugin is different: a replaced install directory loses its transform cache each deploy. Match plugin paths and storage temperature before generalising a development-host measurement.

## Current boot phases and readiness

Readiness now waits for boot tasks after catalogue load, capped at 60 seconds. A longer start-to-ready number after that change is not by itself a regression: work formerly running after the marker is now honestly inside it. Compare the seven sequential `[boot] phases` (`node`, `modules`, `core`, `plugins`, `listen`, `warm-up`, `boot-steps`), which add to ready, then `boot-steps held by`. Nested span CPU is process-wide and overlapping spans are not additive. The two `[core-boot]` window summaries account for the otherwise silent pre-main and core periods; individual marks remain separately gated.

`cli-subcli(gateway)` imports the eager gateway graph. Its measured September 28 cost was mostly module loading, resolution and compilation, not the catalogue warm-up's older evaluation-bound finding. Bundled compiled plugins load natively; a `jitiRequire` attribution can mean Node work below the application frame, not transpilation. A TypeScript config-path extension can create a second graph even in a dist deployment.

Structural cuts defer WhatsApp, LINE, Slack, backup/zip, MCP-client and sandbox-browser subgraphs; protocol AJV validators compile on first call and retain their `schema`/`errors` contract. The isolated import probe measured roughly 26% improvement; that is not a full-boot benchmark. Configured channels may pay their SDK cost later. `gateway-eager-graph.test.ts` and the ineffective-dynamic-import build guard prevent a static edge undoing a deferral. Discord/Telegram synchronous surfaces and the Vertex dual-package identity hazard remain reasons not to defer blindly. Import probes are not effect-free: HTTP route installation opens stores, so use a throwaway home and converged database fixture.

Skills sync now names `skills:index-merge`, parallelises independent stats/reads and retains row precedence. Core provisioning reconciles each prompt config in one read/at-most-one-write pass with bounded concurrency, replacing a separate `prompt-mode:enforce` step. Warm-up alone is not the whole readiness boundary. A later 0.3.274 live reading measured about 22 seconds to ready versus about 39 seconds on 0.3.269; retain machine/load context in the dated evidence rather than promising that duration everywhere.

Config leases cover commit work, not runtime refresh; ordered refresh runs after release and reports persisted-but-not-live failures. Model routing plans outside the lock and rechecks the fresh config before writing. Superseded pin/chain migration is awaited before plugin/listener startup. See an internal note and an internal note. Unfinished optimisation ideas remain follow-ups, not authority to deploy or start another tuning round.

Production logging disables tslog's per-call stack-position capture, and the boot summary is emitted as one multiline record rather than many separately formatted log calls. Logger self-time is real boot work; moving other imports cannot remove it. The CPU-ceiling probe and phase totals distinguish that cost from lock waiting.

## Current safeguards

- Database writes on an event-loop path use the async/write-queue seam; do not
  add a synchronous busy-retrying connection. The write census and tests exist because one omitted writer reopens the class.
- Avoid full-store or full-transcript reads on request, timer or boot paths.
  Use bounded/indexed reads, tail-safe transcript appends, and explicitly instrument any unavoidable whole read with its reason.
- Exercise the real shape: a booted gateway, concurrent turns and frequent
  `/readyz` polling. A timing test that only counts expected ticks can pass while liveness is lost; assert maximum probe gap against a control instead.
- The readiness read must not race a timeout timer against an asynchronous file
  read: after an event-loop stall Node may run the timer before delivering an already-complete read. Treat actual read failure as failure, not timer order.
- Work that starts after readiness is still liveness work: `/healthz` is answered on the main thread, so a multi-second walk or crawl that begins after the startup probe passes can get the gateway killed repeatedly. The workspace watch is bounded for this reason; see an internal note (the workspace watcher is bounded) for the incident and the open design question.
- A config write runs secrets preparation twice, and an awaited chain of already-resolved promises does not yield to timers. See [[config-write-transaction]] for what a write costs.
- A bare `UPDATE` takes the WAL write lock even when it matches nothing, and on `busy_timeout = 5000` it waits inside the C call. The orchestration dispatcher's 10 s sweep ran `clearRetainedAskEventsOfEndedRuns` that way, so a cross-process holder of the write lock blocked the event loop for 1.6 to 2.2 s at 1% CPU while an indexed read answered in 5 ms (`runtime-concurrency`, red 6 of 6 locally, but phase-dependent against the case's 3 s holder so a tag run passed). Read first, and write through `runOrchestrationWrite` only when something is due; the sweep's other writes (`markAskTimedOut`, `revokeWebhook`, the wake events) are still synchronous but run only when due. `pending-asks.contended.test.ts` pins it (a 1.5 s block on the old code). To find such a block, take an inspector CPU profile around the window, at 50 ms sampling: the default 1 ms makes SIGPROF cut SQLite's busy-handler sleeps short and the failure vanishes ([changed-files battery](changed-files-battery.md)).
- Slow fsync shows up as this class too: on storage where every commit fsyncs for hundreds of milliseconds, tests whose server and client share one loop fail with `ECONNRESET` after their own keep-alive timers were starved (an internal note).
- Config locks survive pod replacement. Same-host locks use PID proof; remote
  owners heartbeat and become reclaimable only after the extended stale window, so a late writer fails ownership rather than corrupting the config.

Memory and performance incidents are retained as evidence, but not as current architecture. Re-measure the live seam and record the named holder, CPU versus wall time, readiness loss and memory footprint before proposing another fix. See an internal note and the September event records.

Evidence: an internal note, an internal note, [CPU-ceiling and logger measurements](../../events/2026/09/2026-09-25-boot-blocks-824-ci-measurement.md), an internal note, and an internal note.
