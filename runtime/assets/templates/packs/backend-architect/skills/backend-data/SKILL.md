---
name: backend-data
parent: backend-core
description: "Schema, migrations, and index/query tuning gotchas the model gets wrong — lock queues, planner refusals, and PG18-era primitives."
metadata: {"player-one": {"emoji": "🗄️", "always": false}}
disable-model-invocation: true
---

# Data & schema — the non-obvious

backend-core covers the basics (normalise-first, constraints in the DB, expand→migrate→contract). This is the layer below: what bites in production.

## Migrations: the lock queue, not the operation

The danger isn't the DDL duration — it's the queue behind it. An `ACCESS EXCLUSIVE` lock request that *waits* blocks every new query on that table from even starting (head-of-line blocking), so a 5ms `ADD COLUMN` stuck behind one slow `SELECT` stalls the whole table and pages the on-call. Mitigation: `SET lock_timeout = '2s'` then retry — fail fast rather than queue traffic. This is the single most common migration outage.

- `ADD COLUMN` with a volatile default, `NOT NULL`, FKs, and constraints all take `ACCESS EXCLUSIVE`. Add FKs and CHECKs as `NOT VALID` first, then `VALIDATE CONSTRAINT` in a separate statement — validation takes only `SHARE UPDATE EXCLUSIVE` and doesn't block writes.
- `CREATE INDEX CONCURRENTLY` can't run in a transaction block, and a failed run leaves an `INVALID` index you must `DROP INDEX CONCURRENTLY` before retrying — it won't auto-clean. Most migration frameworks wrap statements in a transaction by default; opt out per-migration.
- `pg_attribute` never shrinks: a dropped column leaves a tombstone, and ~1600-column churn over a table's life can exhaust the limit. Add-then-drop in migrations is not free.

## Index/query: why the planner refuses your index

When an index is "ignored," it's almost always one of these, not a missing index:
- Function/cast mismatch — `lower(email) = ?` skips an index on `email`; you need `(lower(email))`. An implicit `::type` cast (visible in EXPLAIN) silently disables it.
- Stale stats — planner's row estimate diverges from `actual` in `EXPLAIN (ANALYZE)`. Check that gap first; `ANALYZE` and raise `default_statistics_target` for skewed columns.
- `random_page_cost = 4.0` is a spinning-disk default. On SSD/cloud set 1.1–1.5 or the planner overprices index scans.
- Correlated predicates (`city` + `zip`) — per-column stats multiply selectivities and underestimate. `CREATE STATISTICS ... (ndistinct, dependencies)` fixes the estimate.

Composite index order: equality columns first, then one range/sort column; columns after the first range are dead for seeking. PG18 skip scan softens leading-column mistakes but don't rely on it. Index every FK you join or cascade-delete on — Postgres doesn't auto-index the child side.

## PG18-era primitives (GA 2025-09) that change the design

- Native `uuidv7()` — time-ordered keys with no extension. Prefer over UUIDv4 for any indexed PK: v4 scatters inserts across B-tree leaves causing page splits and bloat; v7 keeps inserts on the rightmost page.
- `WITHOUT OVERLAPS` on PK/UNIQUE/FK — DB-enforced non-overlapping time ranges (bookings, slots), retiring exclusion-constraint triggers.
- Virtual generated columns are now the default — derived fields at zero write/storage cost.

## Thresholds worth knowing

Bare JSONB queried as columns runs ~100x+ slower than typed columns past ~50k rows — promote hot fields to real columns. Reach for partitioning at the tens-of-millions-of-rows / VACUUM-can't-keep-up point, not before. Backfill in bounded batches keyed on the PK; a single `UPDATE` over millions of rows holds row locks and bloats WAL.

Go deeper: Doctolib, "Stop worrying about PostgreSQL locks in your Rails migrations" (the lock-queue model); pgMustard, "Why isn't Postgres using my index?".
