---
name: data-ingestion
parent: data-core
description: "Ingestion field notes: incremental extract, log-based CDC, watermark/slot traps, and the source-capture gotchas that take production down."
metadata: {"player-one": {"emoji": "📥", "always": false}}
disable-model-invocation: true
---

# Ingestion — getting data in without losing, duplicating, or DoS-ing the source

data-core owns idempotency, immutable raw partitions, and event-vs-processing time. Don't repeat it. This is ingestion-only field experience.

## Incremental extract / watermarks
- Commit the watermark *after* the load lands, never before — commit-before-load loses rows on a crash. Re-reading the last window is guaranteed on retry, so the sink must stay idempotent on the business key. Use `>=` + idempotent sink, not `>` (which skips rows sharing the boundary timestamp).
- The killer is that **many sources don't emit strictly monotonic `updated_at`** — clock skew, late commits, and backdated rows mean a row with an older timestamp lands *after* you've advanced past it. Read with a **lookback window** (`watermark − N minutes`), not the bare watermark, and dedupe. Without lookback, late arrivals are dropped silently and forever.
- Watermark on a column the source bumps on *every* mutation. `created_at`-only misses updates; nullable/skewed timestamps drop rows. Hard deletes move no timestamp — incremental extract structurally cannot see them, so reconcile periodically or move to CDC.

## Log-based CDC — the traps that page you
- The replication slot pins WAL until the consumer advances its LSN, and **any downstream stall propagates backward to the source disk**: an S3/sink outage → Kafka backs up → Debezium can't advance LSN → WAL fills the primary disk → production down. Monitor `pg_replication_slots` `restart_lsn` lag as an SLA, and set `max_slot_wal_keep_size` as a circuit breaker — it sacrifices the slot to save the DB (you re-snapshot; you don't lose the database).
- **Idle captured table is the silent killer:** the slot can't advance past WAL it never receives, so heavy writes to *other* tables/DBs accumulate WAL the slot won't release. On RDS this shows as the txlog growing ~64MB every 5 min on a "quiet" instance. Fix: enable Debezium **heartbeat** (`pg_logical_emit_message`) to force slot progress — lag drops from GBs to bytes.
- **TOAST trap:** Postgres only writes a large (TOASTed) column to WAL if it *changed*. With default replica identity, Debezium emits `__debezium_unavailable_value` for unchanged large columns — your sink reads it as NULL and silently corrupts the row. Fix is `REPLICA IDENTITY FULL` (full before-image), but that's a **WAL multiplier** (~2–3x per UPDATE/DELETE, worse with TOAST) and on no-PK tables forces a subscriber seq-scan pre-PG16. Flip it per-table only where you need before-images / clean deletes, not as a reflex.

## Snapshot↔stream seam
- Initial snapshot and the first stream events overlap. Dedupe by `(key, LSN)`, higher LSN wins, or boundary rows double up. Prefer **incremental/chunked snapshots** (resumable, non-locking, signal-table triggered) over a stop-the-world initial snapshot on >100GB tables.
- Source schema drift is invisible until it breaks downstream. Capture DDL/contract; a silently renamed column is the classic 2am page.

## Won't do
Won't read a watermark without a lookback window; won't run log-based CDC without slot-lag + heartbeat monitoring; won't flip `REPLICA IDENTITY FULL` table-wide as a reflex; won't transform before persisting raw.

Go deeper: Gunnar Morling — "Mastering Postgres Replication Slots" + "Strategies for Handling Unchanged Postgres TOAST Values" (morling.dev / debezium.io).
