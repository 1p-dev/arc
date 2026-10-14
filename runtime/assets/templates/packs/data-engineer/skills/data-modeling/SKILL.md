---
name: data-modeling
parent: data-core
description: "Warehouse/lakehouse modeling field notes: microbatch incrementals, SCD-2 snapshot traps, surrogate-key collisions, grain fan-out, and CoW-vs-MoR reality."
metadata: {"player-one": {"emoji": "🧱", "always": false}}
disable-model-invocation: true
---

# Modeling — turning raw into trusted marts

data-core owns idempotency, immutable partitions, pure tasks, and stating grain. Don't repeat it. This is the non-obvious field experience.

## Grain & fan-out
- The grain bug is a fan-out join silently doubling rows. A `unique` test on the single grain column misses composite grain — use `dbt_utils.unique_combination_of_columns` on the actual key tuple, the only test that catches a many-to-many join changing the grain.
- Surrogate keys via `generate_surrogate_key` have a collision trap: NULL and empty-string hash identically unless separated. Recent dbt-utils inserts a `_dbt_utils_surrogate_key_null_` sentinel between fields to fix this — but if anyone set `surrogate_key_treat_nulls_as_empty_strings: true` for legacy compat, two semantically different rows collide to one key. Check that var before trusting key uniqueness.

## Incremental models — prefer microbatch
- On dbt 1.9+, prefer `incremental_strategy='microbatch'` over hand-rolled `is_incremental()` + lookback. dbt auto-generates per-batch `WHERE event_time BETWEEN` predicates from `event_time`/`begin`/`batch_size`; each batch is independently idempotent and retryable (`--event-time-start/--end`). No more brittle max()-cutoff logic.
- Microbatch's silent killer: an **upstream model without `event_time` gets a full table scan on every batch**. Set `event_time` across the lineage, or you re-scan a giant dimension per day. Default `lookback=1` (reprocess one prior batch for late rows); raise it if your loader lands data >1 batch late. UTC-only — no timezone config.
- Whatever strategy: full-refresh must reproduce the *same* table the incremental built. If they diverge, the filter is wrong. Schedule a periodic full refresh anyway — no lookback catches arbitrarily-late data, and drift accumulates.

## Snapshots / SCD-2
- `timestamp` strategy silently misses changes when the source `updated_at` doesn't move on edit (or a row is hard-deleted then reappears with an unchanged timestamp). If the source timestamp is unreliable, use `check` strategy with explicit `check_cols` — slower (compares every listed column) but it actually sees the change.
- Hard deletes: the old `invalidate_hard_deletes=true` is superseded by `hard_deletes: ignore|invalidate|new_record`. They **cannot coexist**, and dbt does **not** auto-migrate an existing snapshot when you switch — only flip net-new snapshots, or rebuild.
- dbt does not enforce temporal consistency: `dbt_valid_to` is set by `snapshot_get_time()` (UTC `timestamp_ntz`) on deletes but by source-typed timestamps on inserts/updates — implicit timezone coercion produces gaps/overlaps that break point-in-time joins. Test for `dbt_valid_from < dbt_valid_to` and no overlapping intervals per key. Snapshot the source 1:1; do dedup/filter in an ephemeral model *upstream*, never inside the snapshot block.

## Lakehouse (Iceberg/Delta)
- Copy-on-write rewrites whole files per update (cheap reads, write amplification); merge-on-read writes delete files merged at query time (cheap writes, slow reads). MoR is not free — **compaction/OPTIMIZE is mandatory, not optional**; skip it and reads degrade as engines open thousands of small files. Streaming ingestion makes this acute (hundreds of small files/hour).

## Won't do
Won't trust a single-column uniqueness test on composite grain; won't ship microbatch with an un-`event_time`'d upstream; won't switch `hard_deletes` config on a live snapshot; won't run MoR without scheduled compaction.

Go deeper: dbt incremental-microbatch + snapshot docs (getdbt.com/docs/build); Dremio "Copy-On-Write vs Merge-On-Read in Apache Iceberg".
