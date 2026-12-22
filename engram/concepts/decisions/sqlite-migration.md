---
created: 2026-02-25
updated: 2026-02-25
---
# SQLite Migration for Plugin Persistence

Replaced JSON file storage in the job orchestration plugin with SQLite via `node:sqlite`. All function signatures in the store were preserved -- 22 callers unchanged.

## Why

JSON file storage worked but had no transactional guarantees and scattered data across multiple files per job (`{jobId}.json`, `{jobId}.activities.json`, `{jobId}.runs.json`). SQLite consolidates everything into a single database with proper query support.

## Implementation

### Database module (`runtime/src/player-one-db/orchestration-store.ts`, connection and version gate; `runtime/src/player-one-db/orchestration-schema.ts`, the DDL)

New module providing:
- Lazy singleton `DatabaseSync` connection
- Schema initialisation (6 tables)
- One-time JSON import from legacy files

### DB path

`~/.openclaw/jobs/orchestration.db`

### Schema (6 tables)

| Table | Purpose |
|-------|---------|
| `jobs` | Job config and state |
| `tasks` | Task records |
| `runs` | Run groupings |
| `activities` | Activity log (append-only) |
| `messages` | Mailbox messages |
| `meta` | Key-value store (e.g. `json_imported` marker) |

### Design decisions

- **No foreign key constraints.** Application logic manages referential integrity. FK constraints caused issues with import ordering during the initial JSON-to-SQLite migration.
- **Complex objects stored as JSON text columns.** `workspaces`, `team`, `orchestrator`, `dependsOn`, `artifacts`, `readBy` are all stored as serialised JSON. Row-to-object helpers handle `JSON.parse` on read.
- **`_base` parameter kept in signatures** for backwards compatibility but ignored (was for overriding JSON directory path).
- **Synchronous API.** Uses `DatabaseSync` from `node:sqlite` (experimental Node 22+). Prepared statements with `.all()`, `.get()`, `.run()`.
- **ESM import workaround.** `node:sqlite` imported via `createRequire(import.meta.url)` since ESM cannot directly import experimental builtins.
- **Transactions** via `db.exec("BEGIN")` / `db.exec("COMMIT")`.

### Legacy JSON import

Runs automatically on first gateway startup. Sets `json_imported` meta marker to prevent re-import. Verified: 1 job, 5 tasks, 2 runs, 20 activities imported successfully.

### TypeScript types

No `@types/node` installed for the SQLite module. Plugin runs in the gateway process where the module is available at runtime -- TypeScript types are not needed.

## Safe column migration (`migrateAddColumn`) -- added 2026-02-25

Helper function for adding columns to existing tables without schema version tracking. Wraps `ALTER TABLE ADD COLUMN` in try/catch -- if the column already exists, the error is silently ignored. Used for adding `createdByAgent` and `createdBySession` columns to the jobs table. Runs idempotently on every startup.

## Dead code

After the migration, `plugin/src/service.ts` and `plugin/src/paths.ts` are dead code. Only `service.ts` imports `paths.ts`, and nothing imports `service.ts`. Also removed `fs/promises` dependency from `orchestrator.ts`.

## Files changed

- `runtime/src/player-one-db/orchestration-store.ts` -- SQLite connection, version gate; `runtime/src/player-one-db/orchestration-schema.ts` -- the schema (the one-time JSON import was retired 2026-08-29)
- the jobs store (rewritten) -- SQLite backend, same API surface; it lives at `runtime/src/jobs/store/` and the plugin reaches it through `player-one/plugin-sdk/player-one-jobs`
- `runtime/src/jobs/orchestrator/orchestrator.ts` (updated) -- removed fs/paths imports
- `plugin/scripts/import-jobs.mjs` (new) -- standalone import utility

## Deployment

Deployed via SCP to `~/.openclaw/extensions/team-orchestration/`. Gateway restarted with `systemctl --user restart openclaw-gateway`.

## History

- 2026-02-25: Initial SQLite migration from JSON files
- 2026-02-25: Added `migrateAddColumn` helper for safe column addition (used for job provenance fields)
