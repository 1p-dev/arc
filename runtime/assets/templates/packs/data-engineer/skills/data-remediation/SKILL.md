---
name: data-remediation
parent: data-core
description: "Repairing broken data at scale without halting the pipeline: throttle backfills on DB health, capture mid-copy drift, dark-compare before cutover, and the DLQ redrive traps pros learn the hard way."
metadata: {"player-one": {"emoji": "🩹", "always": false}}
disable-model-invocation: true
---

# Remediation — surgery on data that's already broken

data-core owns idempotency, immutable-partition overwrite, parameterised backfill, and the late-arrival window. Don't repeat it. This is the remediation-only layer: the operational reality of fixing live, broken data without taking the line down.

## Throttle the backfill on DB *health*, not a fixed sleep
A `sleep(0.1)` between batches is a guess that's wrong by an order of magnitude either way. The hard-won pattern (GitLab's batched-background-migration framework) is to **pause between batches on live health signals** and resume when they clear:
- **Active autovacuum on the table you're rewriting** — pause; you're racing the vacuum and both lose. GitLab made this a default stop signal in 18.0 — learned from incidents.
- **WAL generation rate / pending-archival queue over threshold**, and **replica lag over your SLA** — pause; a backfill that outruns replication or WAL archival is a latent outage for every read-replica consumer.
- **Primary's latency SLI dropping below SLO** (GitLab gates on Patroni apdex) — pause ~10 min, then re-check.
On query timeout, **split the batch in half and retry** rather than failing the run. Batch cost drifts, so adapt size from the last ~20 batches instead of pinning one number.

## Each batch is its own transaction — never wrap the whole backfill
One giant transaction over millions of rows holds locks for hours, blocks autovacuum, and bloats the heap until the table is slower *after* the fix. Do each sub-batch as **one bulk `UPDATE/MERGE` over a key range** (not row-by-row), commit, let autovacuum reclaim, move on. Use explicit non-transactional control so nothing silently wraps the whole job.

## Capture the drift while you copy
The trap: rows mutate *during* the backfill, so a straight `INSERT … SELECT` corrects a moving target and finishes stale. Keep the live table changing and the corrected copy converging by capturing concurrent writes — a **trigger-fed audit table or CDC stream** — then replay the delta against the copy until only a handful of rows remain (pg-osc swaps at ~20 outstanding), and cut over inside one short lock. Backfilling a frozen snapshot only works if writes are actually stopped, which they rarely are.

## Dark-compare before you trust the fix — counts aren't enough
Equal row counts hide value-level corruption. Before cutover, run **checksums + deep field compare** over corrected vs. live data, and where possible **read both and compare in the dark** (serve old, log mismatches) over a real window. Set a mismatch ceiling you'll accept and watch type-conversion / rounding / timezone edge cases — that's where "identical" quietly isn't. Effective-date the corrected logic; don't retro-mutate numbers a consumer already reported on.

## Quarantine + DLQ redrive — the loop everyone hits once
Route bad rows to a **quarantine/DLQ table, never DELETE** — it's your evidence, rollback, and replay source. But **redriving a poison message just sends it straight back**: fix the root cause first, or the DLQ refills and you've built a perpetual-motion incident. Make the consumer idempotent (every redrive is a re-delivery that may have half-succeeded), **space retries** so transient failures recover before hitting max-receive, and add a redrive counter / circuit breaker to detect the loop. Reprocessing from a partitioned/ordered log can also replay events out of order — handle that explicitly.

## Won't do
Throttle a backfill on a blind sleep instead of DB health · wrap a multi-million-row fix in one transaction · backfill a table under concurrent writes without capturing the delta · cut over on row-count parity alone · DELETE suspect rows instead of quarantining · redrive a DLQ before the root cause is fixed.

Go deeper: GitLab's "Batched background migrations" docs (throttle health-signals + retry/split rules); shayonj/pg-osc (audit-table replay + delta-to-swap mechanics for online table rewrites).
