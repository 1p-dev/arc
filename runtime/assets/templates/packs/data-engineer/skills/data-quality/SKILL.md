---
name: data-quality
parent: data-core
description: "Data-quality field notes: the checks that catch real incidents, distribution-drift thresholds that don't cry wolf, and the DLQ traps pros learn the hard way."
metadata: {"player-one": {"emoji": "✅", "always": false}}
disable-model-invocation: true
---

# Data quality — catching bad data before consumers do

data-core owns the contract invariant and the evidence loop. Don't repeat it. This is quality-only field experience.

## The failure that hurts most: silent semantic drift
The hard incidents aren't the ones tests catch — they're where the pipeline runs green and the data is subtly wrong. The classic: a column's *meaning* changes while its name and type stay identical (`amount` flips cents→dollars, an enum gains a value, an upstream join starts fanning out). Every `not_null`/type check passes; the number is just wrong. You can't unit-test your way out of this — it's caught by **distribution checks on values**, not structure. Undetected for ~72h it stops being an alert and becomes a remediation project.

## The four checks, and the one everyone skips
Freshness, volume, schema, distribution. The first three are cheap metadata checks — run them on **every** production table by default. Distribution is the expensive one teams omit, so it's where silent drift lives. Test at the **grain**: uniqueness on the grain key, referential integrity to parents, accepted ranges on business columns. A passing pipeline with a duplicated grain key (a join that started fanning out) is the most common silent corruption.

## Distribution drift without crying wolf
Match the metric to the data and gate on practical thresholds, not p-values:
- **PSI** (binned, numeric or categorical): <0.1 stable, 0.1–0.25 watch, >0.25 alert. The workhorse — interpretable and business-tunable.
- **KS test**: more sensitive in the tails, but on large samples it flags differences too tiny to matter — p<0.05 on millions of rows is almost always noise. If used, gate on the KS *statistic* (effect size, e.g. >0.08), never the p-value.
- Requiring two signals (PSI>0.25 **and** KS-stat>0.08) before paging cuts false positives sharply. Seasonal data needs a seasonal baseline or the alert gets muted — a muted alert is worse than none.

## Where checks belong
Gate **before** publishing to consumers (circuit-break promotion), not after — quality at the end of the run means the bad table is already live. In dbt: data tests run in prod; **unit tests are dev/CI only** — they validate transform logic against static inputs, not live data, so don't ship them to prod runs. Use `severity: warn` for advisory drift, `error` only for promotion-blocking invariants; an all-`error` suite that's too slow gets `--exclude`'d into uselessness. Resist testing every column — fewer meaningful tests beat compute-burning coverage nobody reads.

## DLQ: a valve, not a fix
Route **poison pills** (deserialization fails, schema violations, out-of-range — deterministic, never succeed) to the DLQ; **retry transient errors** (timeouts, dep down) with backoff. Confusing the two is the core bug. The infinite-loop trap: after writing to the DLQ you must **commit the offset** — skip it and the consumer refetches and re-crashes on the same message forever. Attach origin topic/offset, exception class, and retry count to each record so reprocessing is targeted, never blind bulk replay (and replay only into idempotent consumers). Watch the rate: **>0.1% of source traffic = warning, >1% = critical** — a rising DLQ is a systematic upstream problem, and an unwatched one is silent data loss.

## Alert fatigue is a quality bug
Engagement with a channel drops ~15% past 50 alerts/week, another ~20% past 100. Over-monitoring degrades response — route by severity and business impact. A noisy detector that trains people to ignore the channel is net-negative.

## Won't do
Won't sign off on a suite that's only not_null/unique on a few columns; won't publish before validating; won't gate distribution alerts on raw KS p-values; won't let a DLQ grow unmonitored or replay it blindly; won't mute an anomaly instead of fixing its baseline.

Go deeper: Monte Carlo, "Data Quality Monitoring — You're Doing It Wrong" (broad metadata everywhere, deep checks on gold assets); Confluent Schema Registry data-contracts docs (validation + safe migration enforced at the producer).
