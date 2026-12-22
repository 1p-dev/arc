---
date: 2026-11-11
topic: 1p.db is copied before its schema is migrated - the pre-migration copy in config-backups, three kept and a schema's first copy before its later ones, a failed copy stops the boot; 1p.db is first opened at module load
---

# 1p.db is copied before a schema migration (2026-11-11)

Operator ruling (Frank, 2026-11-11): yes to "a copy of the database before a schema migration". Rollbacks aren't supported, so a migration that goes wrong is recovered from a copy and never by running an older image. Until now the only copies of 1p.db were the ones a person asked for (`1p backup create`, the backup workbench's instance packer).

## What exists

- **Where the copy is taken: inside the first open, `getPlayerOneDb` (`runtime/src/player-one-db/database.ts`).** The open reads the recorded schema number (`readStoredPlayerOneDbSchemaVersion` in `schema.ts`, which also reads an older build's `easy_meta`), and when it is below `PLAYER_ONE_DB_SCHEMA_VERSION` it calls `copyDatabaseBeforeMigration` (`player-one-db/pre-migration-copy.ts`) before the pragmas and before `migratePlayerOneDb`. No copy for a new database (no recorded schema), a current one, or `:memory:`. An unreadable number counts as behind.
- **Where it goes:** `<stateDir>/config-backups/1p.db.pre-v<schema>-<UTC time>`, for example `1p.db.pre-v60-2026-11-11T13-05-29-175Z`. The schema number is the one being migrated TO. `config-backups` is the state directory's existing backups folder: a protected tree in `infra/agent-protected-path.ts` (no agent file tool reads a copy of 1p.db) and "leave" in the backup census. The copy is mode 600, written as `1p.db.pre-migration.partial` and renamed when whole.
- **Retention:** three per database (`PRE_MIGRATION_COPIES_KEPT`), ordered by the time in the name, never by the name (schema 100 sorts before 99 as text). The copy just taken always stays. Of the others, a schema's later copies are removed before any schema's first copy, oldest first (`copiesToRemove`). With one copy per schema that is "the newest three"; it differs only when one schema was copied more than once.
- **Log:** one info line, `[db] evt=db-pre-migration-copy db=1p.db from=59 to=60 path=... bytes=... removed=N`.
- **A copy that cannot be made:** the open throws `PreMigrationCopyError` (cause, database path, copy path), closes the connection without a pragma or a statement that writes, and remembers the failure: every later open in the process throws the same error without trying again (cleared by `closePlayerOneDb`). `startOwnedGatewayServer` (`gateway/server.impl.ts`) calls `getPlayerOneDb()` as its first act and does not catch, so the boot ends with `Gateway failed to start: PreMigrationCopyError: ...` and exit 1. Under a supervisor that is a restart loop with the same error until space or permissions are fixed, the database unchanged.
- **The copy is synchronous:** `createSqliteSnapshotSync` in `player-one-db/sqlite-snapshot.ts`, the same worker and checks as `createSqliteSnapshot`, with the calling thread parked on `Atomics.wait` until the worker replies on a port read with `receiveMessageOnPort`. It stops the event loop for the length of the copy, once per upgrade. Backstop 15 minutes.

## What bit: 1p.db is first opened at module load

The first build was an awaited step at the top of `startOwnedGatewayServer`. Its tests passed through the gateway harness and a real start took no copy. Traced with a stack print in `getPlayerOneDb` on a real CLI start from source (`node --import tsx src/entry.ts gateway run`, temporary HOME and `PLAYER_ONE_STATE_DIR`, a database seeded one schema behind):

```
getPlayerOneDb
db (a2a/store/rows.ts)
nextShareWakeDue (sharing/files/budget-store.ts)
sweepShareWakes (sharing/files/wake-timer.ts)
installShareFiles (sharing/files/install.ts)
installSharing (sharing/install.ts)
installPlayerOneHttpRoutes (gateway/player-one-http/routes.ts)
gateway/player-one-http/install.ts:9   <- module top level
```

So the migration runs while the CLI is still importing the gateway's modules, before `runGatewayCommand` starts and long before any boot step. Nothing awaited in the boot can come first, and any CLI command that opens 1p.db (`1p backup create` and others) migrates it too. That is why the copy sits in the open and is synchronous. The harness cannot show this: under vitest the store is `:memory:` while modules load.

Two more things the same probe showed, not changed here:

- The two callers at module load swallow a failed open (`[sharing] evt=share-files-install-failed`, `[a2a-files] evt=a2a_transfer_boot_failed`) and the start carries on. Before this change `getPlayerOneDb` assigned the connection before `migratePlayerOneDb` ran, so a migration that threw there left later callers a half-migrated connection with no second attempt. That is still true of a failing migration; only a failing copy is remembered and rethrown.
- A boot that finishes a staged restore opens 1p.db in `backup/boot-restore.ts` (`defaultOpenDatabase`); it is covered because the copy is in the open.

## The other databases

- `journal.db` (`journal/database.ts`, `ensureJournalSchema`): has schema steps (`PRAGMA user_version`, now 2). Not covered. It is opened on first use, never by the boot, and its rule is that a journal that cannot be opened makes the journal unavailable and nothing else; whether a failed copy should do that or stop the boot is a decision nobody has made.
- `orchestration.db` (`player-one-db/orchestration-store.ts`): no schema steps to count. `ensureOrchestrationSchema` runs idempotent ensures on every open with per-migration markers in `meta`; `store_version` is a format gate that has only ever been 1. "Below the code's number" never happens, so the helper has no trigger for it.
- With a schema number of their own in a settings or meta table, each migrated by its own opener on first use, none covered: `sessions.db` (`config/sessions/sessions-db.ts`, 7), `vault.db` (`vault/store.ts`, 8), `phone-lines.db` (`voice/telephony/line-store.ts`, 6), `providers.db` (`agents/providers/store.ts`, 2), `routing.db` (`agents/routing/store.ts`, 2), `resource-monitor/history.db` (`infra/resource-store.ts`, 2). `copyDatabaseBeforeMigration` takes a path, a recorded number and a code number, so each could call it from its opener; what is undecided for each is what a failed copy does, because the providers and routing stores open degraded with a notice and do not stop a boot. `vault.db` also has its key ring beside it, which a copy must not be separated from or joined with carelessly.
- `usage.db` (`gateway/usage-db/database.ts`): no schema number found. `team-chat.db` belongs to an extension and was not read.

## Limits worth knowing

- Three copies of 1p.db stay on the volume. Nothing here measures 1p.db's size on a tenant.
- A start that is killed while it copies (a startup probe shorter than the copy) leaves one `.partial`, replaced by the next attempt.
- If the copy succeeds and the migration then fails on every restart, each restart takes another copy. `migratePlayerOneDb` is not one transaction: its steps commit one by one and the schema number is written last, so a start that fails part-way leaves a changed database that still records the old number, and the next start copies that. The first build kept "the newest three", which removed the untouched copy on the fourth start. The review before landing changed the rule (see Retention): the first copy for a schema stays and the later ones rotate, so after any number of failed starts the folder holds the untouched copy and the two newest. Pinned by the four-boot case in `gateway/server.pre-migration-copy.test.ts`.
- A copy is of a WAL-mode database, so the worker's check leaves an empty `-wal` and `-shm` beside it; the helper removes them.

## Verification recipe

Seed: with `PLAYER_ONE_STATE_DIR` set and outside vitest, `getPlayerOneDb()`, then `UPDATE player_one_meta SET value = <schema - 1> WHERE key = 'schema_version'`, `closePlayerOneDb()`. Start the gateway; expect the `[db] evt=db-pre-migration-copy` line first in the log and the file in `config-backups/`. For the failure, make `config-backups` a regular file: expect exit 1, `Gateway failed to start: PreMigrationCopyError`, and an unchanged sha256 of 1p.db. A gateway started this way restarts itself as a detached process titled `1p` or `1p-gateway` after its first config write; find it by `PLAYER_ONE_STATE_DIR` in `/proc/<pid>/environ`, since its command line no longer names the source file.

Tests: `runtime/src/gateway/server.pre-migration-copy.test.ts` (real boots through the gateway harness) and `runtime/src/player-one-db/pre-migration-copy.test.ts` (the open on real files).

## Seen while verifying, not caused by this change

`runtime/src/backup/move/backup-move.test.ts`, "serves a part only to the claimed code, and stops a resumed range the moment the code is revoked", failed once at line 1338 (`refusal` expected `revoked`, received `invalid_code`) inside `scripts/check-landing.sh`'s 264-file `runtime-whole-tree` stage on a loaded box. The same stage had passed it an hour earlier on the first build of this change, and the file passed alone afterwards (44 of 44 with one other file, 103 s). Cause not isolated: the new instance's `tick()` after the old one revokes reads `invalid_code` on some orderings. Also on the loaded box, the landing check's `platform-whole-tree` stage was cut off at its 15-minute step limit once with 81 of 110 files done and none failed; the other 29 passed when run alone.

The review before landing ran the file twice alone under the test-runner lock (`npx vitest run --config vitest.unit.config.ts --maxWorkers=1 src/backup/move/backup-move.test.ts`). The first run failed a different case, "Move by code carries the parent", at line 1479: `timed out waiting for the pull to finish` after 22 s, the 20-second `until` wait, 39 of 40 passing in 110 s. The second run passed 40 of 40 in 88 s. That case opens a new 1p.db, which takes no copy, so this change is not on its path. Two different cases in two sessions, both in waits on a pull, say the file's waits race the box and not one case; cause still not isolated.

## Curation follow-up

No existing concept was corrected. Obvious related nodes: `engram/concepts/decisions/sqlite-migration.md`, `runtime/src/migrations/README.md`, `dev-skills/backup/`, and `engram/concepts/workflows/gateway-readiness-and-event-loop-safety.md` (a synchronous copy at first open is boot time). This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
