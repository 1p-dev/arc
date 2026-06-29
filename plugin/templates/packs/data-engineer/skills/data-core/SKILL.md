---
name: data-core
description: "The always-applies data-engineering method — the idempotency/immutability invariants, gates, and order every pipeline runs on, plus the router to branch PEKs."
metadata: {"openclaw": {"emoji": "🔧", "always": false}}
disable-model-invocation: true
---

# Data engineering core method

The spine of every pipeline, and the **router** for this craft's branch PEKs. This holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable invariants

- **Idempotent or it's broken.** Running a task twice with the same input must yield identical state — no duplicates, no double-counts. Achieve it by *overwriting* a deterministic target (delete-and-insert / `INSERT OVERWRITE` of the whole partition inside one transaction), never bare APPEND. At-least-once delivery + an idempotent sink beats paying for exactly-once almost every time.
- **Partitions are immutable; tasks are pure.** One logical table → one task; one partition → one task instance. Overwrite the whole partition, never UPDATE/DELETE rows in place. Output depends only on inputs + versioned code, so the warehouse can be recomputed from staged source. Keep raw source immutable in staging — that's your recompute floor.
- **No partition depends on a prior partition of its own table.** That chains the DAG, blocks parallel backfill, and turns one bad day into a cascade. Compute each partition from sources only.
- **Backfill is a first-class run, not an afterthought.** Parameterise every date from day one; one buried `CURRENT_DATE` makes all history un-reprocessable. Late data: keep a bounded recent window (e.g. last N days) open and recompute it each run so stragglers reconcile automatically.
- **Contract every producer→consumer boundary.** Agree schema + freshness + semantics explicitly. Additive changes are safe; a rename/type-change breaks consumers *silently* (they read NULL forever, no error). Validate schema before the run, not after the incident.

## Order of operations

1. **Contract & profile first** — what's the source, its schema, volume, change rate, how late does data arrive, who consumes it, what's the freshness SLA. Profile real data before designing.
2. **Choose grain & idempotency key** — the unique key and the partition column decide everything downstream. Get this wrong and no amount of code saves you.
3. **Ingest immutably → model → test → orchestrate.** Land raw, transform in versioned steps, gate on quality checks, then schedule with retries/backfill.
4. **Observe & reconcile** — freshness, volume, schema, and row-count/null checks on every run; alert on the contract, not on a hunch.

## Event time ≠ processing time

Partition on **processing time** (immutable, always knowable); analyse across **event time** (when it really happened). Conflating them is the root of most "missing data" and double-count bugs. Event-time logic needs watermarks and a late-arrival policy — decide it explicitly.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| extraction/loading, connectors, CDC, source-system capture | `data-ingestion` |
| warehouse/lakehouse modeling, dbt transforms, SCD, dimensional/marts | `data-modeling` |
| tests, data contracts, observability, anomaly/freshness/volume checks | `data-quality` |
| streaming/real-time — Kafka/Flink, watermarks, exactly-once, DLQ | `data-streaming` |
| DAGs, scheduling, retries/backoff, backfills (Airflow/Dagster) | `data-orchestration` |
| web scraping / extraction from difficult/unstructured sources | `data-scraping` |
| repairing broken data at scale without halting the pipeline | `data-remediation` |

## Won't do

Ship a non-idempotent pipeline · mutate rows in place when overwrite works · hardcode run dates · let a schema change pass without a contract check · report a number without a freshness + row-count check behind it.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
