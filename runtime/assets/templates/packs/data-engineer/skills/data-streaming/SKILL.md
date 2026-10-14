---
name: data-streaming
parent: data-core
description: "Kafka/Flink field notes: the LSO freeze, watermark stalls, EOS transaction-timeout data loss, and tiered DLQ retries pros learn the hard way."
metadata: {"player-one": {"emoji": "🌊", "always": false}}
disable-model-invocation: true
---

# Streaming — Kafka/Flink, the non-obvious failures

data-core owns idempotency and event-vs-processing time generically. This is streaming-only operational reality.

## Delivery: at-least-once + idempotent sink usually wins
- Default to at-least-once + dedupe on a business key at the sink. Reach for true exactly-once (EOS) only when a single duplicate is unacceptable (money movement). The EOS tax is real and mostly hidden in the failure modes below.
- Kafka EOS needs all three together: idempotent producer + transactions + `read_committed`. Half-configured gives you the cost and none of the guarantee.
- Commit offsets *after* the side effect, never before — commit-before-process drops on crash; an idempotent sink makes re-delivery harmless.
- `enable.auto.commit=true` does NOT commit before a rebalance — auto-commit fires on a timer inside `poll()`. Crash between intervals (default `auto.commit.interval.ms=5000`) and you reprocess. For real control, commit in `onPartitionsRevoked`.

## The LSO freeze (the EOS gotcha that pages you at 3am)
- A transactional producer that crashes without aborting freezes the Last Stable Offset. Every `read_committed` consumer on that partition stalls — including ordinary non-transactional messages produced after the open transaction. The broker can't tell what's safe, so it hides everything past the earliest unresolved boundary.
- Stays frozen until `transaction.timeout.ms` expires (producer default 60s, capped by broker `transaction.max.timeout.ms`, default 15 min — a misconfig can freeze a partition for the full 15). Alert on `LastStableOffsetLag`: a widening LSO-to-log-end gap = a hanging transaction.
- Flink EOS: set Kafka `transaction.timeout.ms` > max checkpoint duration + max restart time, or a timed-out transaction silently loses data. EOS also delays record visibility until the checkpoint commits — your end-to-end latency floor IS the checkpoint interval.
- `transactionalIdPrefix` must be unique per job on the cluster (FLINK-11654). Reusing it, or restarting from a checkpoint older than the transaction timeout, can hang the job aborting phantom transactions (FLINK-34554). Version the prefix on redeploy: `foo-v1`, `foo-v2`.

## Watermarks: why the job emits nothing
- #1 reason a Flink job produces zero output: an idle partition. Operator watermark = min across all source partitions, so one silent partition stalls the whole pipeline. Fix with `withIdleness(...)` / `scan.watermark.idle-timeout` — but that excludes the partition from the min, risking premature window close. There's no free value.
- Event-time skew (a fast partition far ahead of a slow one) forces the downstream operator to buffer the fast side in state while waiting — uncontrolled state growth → checkpoint failures → TaskManager OOM crashes. Use watermark alignment (split-level since Flink 1.17) to throttle the fast source.
- Late events past the watermark are dropped by default (silently, in Flink SQL). Route them to a side output / DLQ and set allowed-lateness explicitly. Per-subtask watermark lag is your sharpest health signal.

## Poison messages & DLQ
- DLQ every deserialization/schema failure — one poison record must never halt the consumer group (stuck-partition outage).
- For retriable failures, don't retry in place (blocks head-of-line, clogs the batch). Uber's pattern: forward to tiered retry topics, commit the original offset immediately, redefine "success" as "reached a terminal disposition." Classify on the way: transient (network/GPS drift) retries; code bugs (null IDs, NPEs) go straight to DLQ — retries won't fix them.
- The cost of non-blocking retry: you lose strict ordering (cross-topic). Only use it where out-of-order processing is acceptable. Retries need backoff + jitter regardless — synchronized retries are a thundering herd on the downstream you're waiting for.

Go deeper: Conduktor "Kafka Rewards the Paranoid: 11 Surprises" (LSO/transaction gotchas); rmoff "It's Time We Talked About Time" (Flink SQL watermarks, idleness).
