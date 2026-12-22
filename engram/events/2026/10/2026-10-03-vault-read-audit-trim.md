> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Vault read and resolve audit rows are trimmed after 72 hours: lane {vaulttrim} for {a80}

Date: 2026-10-03. Branch `lane/vaulttrim`, cut from `origin/lane/rc-286` (`d5949b8cf`), for v0.3.286.

## The ruling and why

Operator ruling (via {a80}): vault READ audit records are trimmed after 72 hours, by a background schedule about every 6 hours. dev-host's `vault.db` was 508 MB with 2.06 million `vault_audit` rows (about 32,000 a day) and nothing ever deleted one. Most are `integration_use` rows: every secrets refresh resolves each provider item every agent's auth store names, one synchronous audit row per resolve (lane/logpriv2 `053a77904` cuts how many are written; this lane removes the old ones).

## What is trimmed, what stays

- Table: `vault_audit` only (`runtime/src/vault/store.ts`). `vault_access_events` (sharing history) is untouched.
- Trimmed: rows with outcome `allowed` whose action is in `VAULT_READ_AUDIT_ACTIONS` or starts with `capability_use:` (`isVaultReadAudit` in `runtime/src/vault/types.ts`), older than 72 hours. The set: `integration_use`, `get_use`, `get_read`, `lease_consume`, `session_authorize`, `migration_recovery_read`, `credential_validation_read`, `access_check_use`, `access_check_read`, `binding_available`, `item_get`, `item_list`, `search`, `grant_list`, `binding_list`, `session_list`, `access_request_list`, `access_request_own_list`, `access_history`, `reference_list`, `audit_list`.
- Kept for good, as before: every `denied` or `error` row whatever its action, and every write, deletion, sharing or grant change and administrative action (`create`, `replace`, `enable`, `disable`, `delete`, `grant`, `revoke`, `access_mode`, `access_request*`, `capability_grant*`, `capability_request*`, `use_request`, `binding_create`, `binding_revoke`, `session_open|release|revoke`, `key_rewrap`, `migration_deduplicate`, `backup_export|import`, `integration_replace`, `metadata_update`, `credential_validation_link`).
- It is an allowlist: an action added later is kept until someone classifies it. `audit-retention.test.ts` reads `service.ts` and fails if a name in the set is no longer an action the service writes (a rename would otherwise end the trim silently).
- The classification lives in `types.ts`, not a module of its own: a new module imported by `store.ts` put the vault plugin-SDK seam at 3,542 modules against its budget of 3,541 (`src/plugin-sdk/plugin-graph-budget.test.ts`).

## How the trim runs

- `runtime/src/vault/audit-trim-sweep.ts`, started in `runtime/src/gateway/player-one-registrations/install.ts` (`bootRun("vault:audit-trim")`, only a timer). Self-rescheduling `setTimeout` like the backup applied-staging sweep, each tick through `runPeriodicTask("vault-audit-trim", ...)`. First wait 30 minutes plus up to 30 drawn afresh, later waits 6 hours plus up to 30; a tick skips its pass until `gatewayReadySinceMs()` is at least 30 minutes old. The first pass is 30 to 60 minutes after start, not 6 hours, because dev-host restarts several times a day and a 6-hour first wait would never be reached.
- `VaultStore.trimReadAuditBatch({ after, before, limit })` walks the EXISTING `idx_vault_audit_timestamp` by (timestamp, rowid) keyset, reads the next `limit` rows older than the cutoff, and deletes the read rows among them in one `BEGIN IMMEDIATE` (the DELETE re-checks `outcome = 'allowed' AND timestamp < cutoff` in SQL), then runs `PRAGMA wal_checkpoint(PASSIVE)`. With nothing to delete it neither commits nor checkpoints.
- Batches are sized by time: about 20 ms each including the checkpoint, between 50 and 1,000 rows, a 10 ms pause between batches, and the pass checks between batches whether the sweep was stopped.
- The sweep keeps the cutoff of its last completed pass in memory, per store, so the next pass reads only the rows that crossed the 72-hour line since: one indexed query when there is nothing to do. After a restart the first pass walks the older kept rows once (51k rows: 0.6 s wall in 2 ms steps).
- `runVaultAuditTrimSweep` uses `getOpenVaultStoreForMaintenance()` (`runtime/src/vault/runtime.ts`): it never opens a vault, so a gateway that never touched its vault does not get a `vault.db` created by maintenance.

## Measured (dev box, synthetic data shaped like dev-host's; never dev-host's vault)

Synthetic DB: 2.06 million rows over 64 days, 481 MB, built by `.local/vaulttrim/bench-schema.mjs`; real-code bench `.local/vaulttrim/bench-real.mts`.

- First pass with the shipped code: 1,914,181 rows deleted in 9,182 batches, **4.7 minutes wall** (189 s of database time), batches p50 19.7 ms, p95 25.8 ms, max 119 ms; event-loop delay p99 39 ms, max 125 ms. 145,819 rows left.
- Idle pass from the watermark: one batch. Restart pass: 50,879 kept rows walked in 52 batches, 0.6 s wall, nothing written.

## Rejected, with numbers

- **A new index on (action, outcome, timestamp) via a migration**: building it over 2.06 million rows took 2.8 s in one synchronous statement at boot, the freeze the ruling exists to avoid. The keyset walk plus the in-memory watermark make the idle pass one indexed query without it. No schema change, `SCHEMA_VERSION` stays 8.
- **5,000-row batches** (the ruling's example): 150 to 460 ms each, because a delete costs about 40 us a row here (`secure_delete = ON` zeroes freed content, and the UUID primary key's autoindex is updated at random).
- **Leaving WAL checkpoints to SQLite**: the first version (no explicit checkpoint) finished in 2.1 minutes but every few hundred batches one commit ran the auto-checkpoint over about 8 MB of WAL and held the loop 135 to 800 ms (max batch 466 ms in the full run, loop delay max 472 ms). A passive checkpoint after each deleting batch costs about 7.5 ms and doubles the total time, and removes those stalls. Smoothness was chosen over total time.
- **A rowid-ordered scan without a tiebreak**: rows sharing a millisecond across a batch boundary are either skipped (`timestamp > ?`) or re-read forever when more kept rows share it than a batch holds; pinned by "trims every row of a millisecond that spans batches".

## Disk space

- Every vault.db made before this lane has `auto_vacuum = NONE` (never set). Freed pages go on the freelist and are reused by new rows; the file does not shrink (the synthetic copy stays 481 MB with 435 MB free after the trim).
- New vault files are created with `PRAGMA auto_vacuum = INCREMENTAL` (it must be the first pragma, before `journal_mode = WAL` writes the header; it is ignored on an existing file). In that mode the pass gives free pages back after a deleting pass in steps of 256 pages, keeping 1,024 for new rows (`VaultStore.reclaimFreePages`).
- Operator ruling (2026-10-03, via {a80}, follow-up on the same branch): every existing instance converts ONCE, automatically, in the background sweep, never at boot. After a complete pass, if the file is `NONE` and at least half of it and at least 50 MB is free and no more than 64 MB is in use (`VAULT_AUTO_VACUUM_CONVERSION`), `VaultStore.convertToIncrementalAutoVacuum` runs `PRAGMA auto_vacuum = INCREMENTAL`, one `VACUUM` and a passive checkpoint, and the sweep logs the duration and the sizes before and after. A failure (disk full, no temporary space) is logged and not tried again until a restart. A file over the in-use cap is logged once per process and keeps reusing its pages.
- One-off VACUUM measured with the lane code on post-trim synthetic copies (`.local/vaulttrim/bench-vacuum.mts`, 3 runs each; the pause is the duration, the statement is synchronous): 6 MB in use (70 MB file) 48-63 ms; dev-host-shaped 2.06M rows (481 MB, 46 MB in use) 292-325 ms, to 31 MB; 63 MB in use 383-491 ms; 87 MB in use 571-674 ms. About 7 ms per MB in use, so 1 s is near 140 MB on this box; the 64 MB cap keeps the worst conversion near half a second with room for a slower disk. End to end through a sweep pass on the dev-host-shaped copy: 285 ms, 481 MB to 31.2 MB (on disk 482 MB to 62.6 MB with the WAL, 39.6 MB once the next write restarts the WAL under the new `journal_size_limit` of 8 MB).
- Why not the safer-sounding alternatives: the measured pause is under the 1 s line with the cap, so the extra machinery buys nothing and adds failure modes. A VACUUM in a worker thread keeps reads going, but every secret resolve writes an audit row, which waits on the rewrite's write lock synchronously (busy_timeout 5 s) and fails the resolve if the rewrite outlasts it. `VACUUM INTO` a new file and a swap would lose any write made during the copy unless writes are held for the copy's length (the same pause), and the swap has to close and reopen the store's only connection while other processes (the CLI, a backup snapshot) may hold the old inode. "Only when no secret resolve is in flight" is already true: the store is synchronous, so nothing else runs on the vault connection during the statement.
- Safety: SQLite runs VACUUM as one transaction. Pinned by a crash test: a child process runs the same statements on a ~60 MB vault and is SIGKILLed once the rewrite is pouring into the WAL (> 2 MB); reopened, the file passes `integrity_check`, is still `NONE`, has every audit row and decrypts the item; converting it afterwards works. Repeated 6 times, caught mid-way every time. VACUUM may renumber rowids of tables without an INTEGER PRIMARY KEY (`vault_audit` has `id TEXT PRIMARY KEY`); the trim's cursor lives only inside one pass and the watermark uses rowid MIN, so nothing depends on them.
- Backups: `1p backup create` snapshots vault.db with the backup API (`createVaultDatabaseSnapshot`), which copies pages and keeps the mode; Admin backups export items through the service and never copy the file. Pinned: a converted vault snapshots, passes the snapshot's quick_check, and the snapshot put in place of a vault opens and decrypts the item.

## Tests

`runtime/src/vault/audit-retention.test.ts` (4), `runtime/src/vault/audit-trim-sweep.test.ts` (16) and `runtime/src/vault/auto-vacuum-conversion.test.ts` (6: never at boot, once after a pass with pages returned, thresholds and no commit when skipped, no retry after a failure, a crash mid-rewrite, backup and restore of a converted vault). 18 mutations, all killed (`.local/vaulttrim/mutate.py`, log `mutate.log`): outcome ignored, no cutoff, no ready check, no jitter, first wait 6 h, no pause, reclaim on an idle pass, batch limit ignored, no time sizing, stop ignored, never reclaims, opens the vault, no watermark, not started at boot, no incremental auto_vacuum, renamed read action, strict timestamp after the cursor, no rowid tiebreak. The conversion: 7 more mutations, all killed (`.local/vaulttrim/mutate2.py`, `mutate2.log`): free ratio ignored, 50 MB floor ignored, in-use cap ignored, never converts after a pass, retries after a failure, converts at boot, failure not caught. Not pinned by a unit test: the explicit `PRAGMA auto_vacuum = INCREMENTAL` inside the conversion (the constructor already sets it on every connection, so removing one survives) and the per-batch passive checkpoint (performance only) and the SQL re-check in the DELETE (unreachable defence in depth).

Test trap found on the way: a test that runs a `setImmediate` loop to observe event-loop turns must stop it in a `finally`; when an assertion inside the pass threw, the loop kept going and broke later fake-timer tests in the same file (advanceTimersByTimeAsync hit the timer limit), reading as unrelated schedule failures.

## Current retrieval

- an internal note (audit rows: volume, 72-hour trim and file size)
