# Gateway close now owns the background jobs its boot starts (2026-10-19)

Lane `lane/boot-writers-close`, from `fc37d8a2a9`. Follows `engram/inbox/2026-10-19-v409-battery-flakes.md`, which found that `tools-denied` from one gateway test's boot wrote the next test's config after its gateway had closed. That note's test-side fix (`cdc730a741`) stays; this is the runtime fix.

## The rule now

Every background job a gateway boot starts and does not await is registered with the boot's owner, `runtime/src/gateway/boot-jobs.ts` (`createBootJobs`, one per `startOwnedGatewayServer`), through `bootJobs.start(name, (signal) => ...)`. Close stops the owner first: no job starts from then on, the signal aborts, and the close handler (`gateway/server-close.ts`) waits for the jobs before it stops sessions, channels and the rest, bounded by `BOOT_JOBS_STOP_TIMEOUT_MS` (5 s) through `infra/timeout.ts`. Past the deadline one line is logged, `[boot-jobs] lvl=warn evt=boot-jobs-stop-timed-out count= names= timeoutMs=`, and close carries on. Other events: `boot-jobs-stopping` (info, the jobs signalled), `boot-job-refused` (info, a start after close began), `boot-job-failed` (warn, a job's own failure; a job stopped by close is not one). The names are exported as `BOOT_JOB_EVENTS`.

A job honours the signal between its steps, never inside a locked write: `signal.throwIfAborted()` between steps, `sleepWithAbort(ms, signal)` for delays, and `mutateConfigFile(..., { signal })`, which checks the signal on entry, once the lock is held and before each CAS re-run, and never once the mutator or write has begun. A catch-all `catch` in a job rethrows when `signal.aborted`, so a stopped job logs no false failure.

A new detached boot job goes through `bootJobs.start`. `runPlayerOneBootSequence`, `installPlayerOneRegistrations`, `startGatewaySidecars`, `ensureGatewayStartupAuth` and `scheduleGatewayAuthPersistRetry` take the owner.

## Inventory at fc37d8a2a9 (what writes, atomic, locked)

Config writes all go through `mutateConfigFile` or `writeConfigFile`, so they are atomic (temp file plus rename in `config/io.ts`) and under the config write lock.

Owned now, with what they write:

- `server.impl.ts` legacy-link sweep (minimal boot too): bindings in 1p.json (locked, atomic), `main-chat-links.json` (atomic, unlocked), session store SQLite.
- Startup-auth persist retry (minimal boot too, only when the boot's own write lost): `gateway.auth` (locked, atomic).
- `vault:fold-credentials`: removes `fold.token` (locked, atomic) and edits state `.env` (temp plus rename).
- `config-reconcilers`: dev-fake agents in 1p.json (locked, atomic), `routing.set` over the loopback RPC on every boot, then `cleanup-legacy-model-keys` (locked, atomic).
- `skills-sync`: `skills.*` config (locked, atomic); `SKILL.md` and companion files with plain `writeFile` (not atomic); manifest (atomic).
- `sandbox-cli`: `/usr/local/bin/sandbox-agent` (sudo install then `mv`).
- `agent-profile-hydration`: `profile.json` (plain `writeFile`, not atomic).
- `core-agents:provision`: agents config (locked, atomic); `prompt-config.json`, voice config, Engram `profile.json` (not atomic); create-only workspace files; then `plugin-data-migration` (1p.json locked and atomic; `plugin-state.json`, now atomic through `writeFileAtomic`), workspace, project-link, Fold-attach and updates rows.
- Default workspace, session index, memory-systems workspace: SQLite.
- `auth-profile:prepare`: auth stores under their own path locks; single-store marker (not atomic).
- Delayed passes: core memory provision and `RECALL.md` (500 ms, not atomic), context-sources and memory_systems DB (3 s), fold-heal `heal-db.json` (10 s then Fold, not atomic), fold-captures marker (30 s, not atomic), prompt-capture cleanup deletes and marker (45 s, not atomic).
- Update gate: `update-db.json` (not atomic), `AGENTS.md` (temp plus rename).
- `tools-denied`, `branding:reconcile` (atomic), `backup:restore-reconcile`; `server.impl.ts` provider notices (transcript append), delivery recovery (queue files, atomic); `server-startup.ts` ACP identity reconcile, qmd memory init, restart sentinel wake, lineage backfill (chat-catalog DB and marker, after 60 s).

The non-atomic writers are safe under cancellation, which happens only between steps, but a hard exit past the deadline can still cut one mid-write. Making them atomic is open.

Not owned, on purpose (process-scoped by their own once-per-process gate, so no single boot's to cancel): warm-up readiness files, flow-run rehydration, sandbox users reconcile, durable wake reload, A2A pending-exchange sweep, subagent orphan recovery (5 s timer in `initSubagentRegistry`), eager skill catalogue. Also outside: plugin `gateway_start` hooks and the internal startup hook, `cron.start()` (its `stop()` does not cancel a start still running, which can persist and arm a timer after stop), recurring timers without a close-time stop (dispatcher sweep, flow cron, staging sweep, vault audit trim, backup TTL), and the detached `checkAndFixModelRouting` a catalogue change starts (`catalog/catalogue-gateway.ts`).

## The straggler measured

The dev-fake routing reconcile (`dev-fake/routing.ts`) retries the loopback `routing.get`/`routing.set` six times a second apart because the router is not up at boot. Still retrying when its gateway closed, it went on for up to five seconds against whichever gateway listened next on `PLAYER_ONE_GATEWAY_PORT`. Once close waited for it, three `server.reload.test.ts` tests took about 5.3 s each (traced with `appendFileSync`: `config-reconcilers` settled 4.8 to 5.0 s after the stop). With the signal checked between attempts they run under a second, and the suite is faster than at the base, where two tests a run took 4 to 5 s.

## Verification

- 62 gateway suites that boot a server (`vitest.gateway.config.ts`, `--maxWorkers=2`): 63 files, 543 tests passed, 308 s.
- New pins, each seen failing with its fix removed: `gateway/boot-jobs.test.ts`, the close test in `gateway/server-close.test.ts`, `gateway/server.boot-writers-close.test.ts` (fails at the base: the writer gets no signal), the boot-sequence stop test in `gateway/player-one-boot.test.ts`, the signal tests in `config/mutate.test.ts`, the dev-fake routing stop in `platform-tests/unit/dev-fake-routing-reconcile.test.ts`.
- `platform-tests` unit files that import `runtime/dist` through the alias exceptions need a built `runtime/dist`; in a lane worktree, symlink it from the main checkout for the run.

## Curation follow-up

Related: `engram/inbox/2026-10-19-v409-battery-flakes.md` (its "any gateway test that writes config can meet the same straggler" now holds only for the unowned process-scoped jobs above), `engram/concepts/projects/config-write-transaction.md` (the new `signal` option), `dev-skills/logging/SKILL.md` (new evt names), `dev-skills/testing-isolation/SKILL.md`.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
