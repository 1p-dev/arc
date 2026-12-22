---
created: 2026-08-21
updated: 2026-08-21
---
# Usage accounting

Gateway usage accounting lives in a separate durable `usage.db`, not in authority-bearing `1p.db` and not in on-demand transcript scans. The separation keeps retention churn and corruption recovery away from auth and orchestration state, while permanent rollups remain backup-worthy data rather than disposable cache.

## Data model and retention

Each attributable model call writes an append-only event and updates its daily rollup in the same transaction. Sources are `proxy-call`, `session-turn`, and `system-call`; outcomes include successful, failed, and aborted calls. Per-call events are retained for 30 days with a one-million-row backstop, while daily rollups are permanent. Only `outcome === "ok"` is billed into spend, so failed and aborted attempts remain inspectable without inflating totals.

Events contain model and subject attribution, timing, streaming state, token/cost measures, and a bounded prompt summary. Prompt processing consumes an iterable without copying a large request, retains at most a 140-character preview plus counts and a hash, and supports per-key preview opt-out. Completion content is never stored. Store writes, pruning, imports, and sinks are best-effort: accounting failure must not fail a completion, session turn, or compaction.

## Producers and idempotency

Raw protocol calls record `proxy-call` events after model resolution on success and error paths. Session transcript updates record independently of browser subscribers, and a streaming one-time backfill imports historical turns. The idempotency key is the message id alone (`turn:<messageId>`), because live and backfill readers can spell the same session differently and compaction can retain one turn across transcript generations.

Platform-owned model work reports through an inverted optional sink as `system-call`, with compaction named by purpose. Agent-layer code does not import the storage layer; a process without the gateway sink no-ops. The store stamps `metering_changed_at` once so the Usage chart can distinguish a measurement-boundary step from a spending spike.

## Read surfaces and operational rules

`usage.summary` serves totals, daily buckets, model/agent breakdowns, messages, and tool calls from rollups with no transcript scan or front cache. `usage.log` provides bounded per-call pages, and API-key summaries filter `proxy-call` rollups. The old Usage page undercounted because it scanned only a capped session subset; a post-cutover increase can therefore be correction rather than new spend. Messages now mean billable assistant turns rather than every transcript row.

Authenticated requests and billed calls are different metrics: `/models` and failures may increase key `use_count`, while only successful model calls enter spend. A key without `completions` scope says it has no model access; a model-capable key with no spend remains a different state. File-walk diagnostics distinguish process RSS from reclaimable cgroup page cache.

The open durability task is to ensure `usage.db` is included in site backup/export coverage; losing it loses permanent spend history. The legacy transcript-scan handler/cache and imported 1p.db aggregate remain compatibility cleanup, not current UI authority. See an internal note and an internal note.
