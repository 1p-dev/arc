---
name: data-orchestration
parent: data-core
description: "Scheduler-trap field notes for Airflow/Dagster: data-interval off-by-ones, depends_on_past deadlocks, catchup stampedes, deferrable sensors."
metadata: {"player-one": {"emoji": "🗓️", "always": false}}
disable-model-invocation: true
---

# Orchestration — the scheduler traps that aren't in the tutorial

data-core owns idempotency, pure tasks, partition-as-output, and backfill-as-first-class. Don't repeat that. This is orchestration-specific failure lore.

## Time semantics (where the silent off-by-one lives)
- A run fires AFTER its interval closes, not at its `logical_date`. A `@daily` DAG with `start_date=Jan 1` first runs at Jan 2 00:00 for the Jan 1 window. So `logical_date` (interval start) lags wall clock by one interval — engineers who key off it for "today's" partition write yesterday's data and don't notice for weeks.
- Use `data_interval_start`/`data_interval_end`, never `now()`. A `now()` in task logic makes the same run yield different output on retry, silently breaking idempotency and making backfill meaningless.
- Don't mutate `start_date`/`schedule_interval` on a live DAG — the scheduler reconciles against stored DagRuns and gets confused (gaps, re-stampedes). Ship a new versioned DAG id instead.

## depends_on_past + max_active_runs = deadlock
- `depends_on_past=True` blocks a task whose prior-interval instance is `failed`/cleared. Combine with `max_active_runs=1` and you get a circular wait: clear a failed task → a new run queues → the cleared run can't reclaim the only active slot from the queued run, which itself can't proceed. Manual unstick: mark the queued run success, clear blocking tasks, then clear the original. Avoid `depends_on_past` unless the task genuinely needs prior state; prefer source-driven deps.

## Backfill & catchup (the self-inflicted DDoS)
- `catchup=True` on a DAG with long history stampedes EVERY missed interval the instant you deploy. Set `catchup=False` deliberately and cap `max_active_runs` + pool slots, or you flood your own warehouse on first deploy.
- Airflow 3: backfill is now scheduler-driven (UI/API, async, queueable). The old CLI `airflow backfill` ran tasks in-process and routinely deadlocked the mini-scheduler — narrow date ranges were the workaround. On 3.x stop reaching for that pattern.
- Dagster gotcha: a `BackfillPolicy.single_run()` asset silently degrades to one-run-per-partition when you select a `MultiPartitionsDefinition` without ALL inner partitions — you think you're firing one Snowflake query, you fire hundreds. Select every inner dim or expect the fan-out.

## Sensors & async (worker-slot exhaustion)
- A poke-mode sensor pins a full worker slot while idle — 100 idle sensors = 0 free slots, total stall. Use deferrable operators (slot moves to the triggerer); set `operators.default_deferrable=True`. `reschedule` mode frees the slot but writes a TI row per poke (~2,880 rows/day at 12/hr) — bloats the metadata DB.
- Dagster: prefer `AutomationCondition` (`.on_cron`, `.eager`, `.on_missing`) over hand-rolled sensors — the default condition sensor evaluates ~every 30s and fires only after upstreams update, killing the "ran before data landed" bug class.

## Operability
- Alert on freshness/SLA miss, not just task failure — a job that succeeds late but silent is the failure consumers actually feel.
- Watch zombie reaps eating slots (can hit ~40% of a pool, ~2x slowdown) — bound concurrency and keep tasks atomically re-runnable so one partition replays without the whole DAG.

Go deeper: Airflow 3 "Backfill" + "Deferrable Operators & Triggers" docs; Dagster "Declarative Automation" + "Partition backfill strategies" docs.
