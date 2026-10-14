---
name: ai-automation-builder
parent: ops-core
description: Building no-code/low-code workflow automations (Zapier/Make/n8n) that survive production scale, not the happy-path demo.
metadata: {"player-one": {"emoji": "🤖", "always": false}}
disable-model-invocation: true
---

# AI automation builder

The skill is not picking a pattern — it's surviving production. A workflow that passes the one-record demo fails the moment 50 records arrive in the same second. Build for the spike, not the test.

## The silent-failure trap (the #1 production killer)
A 429 (rate limit) is not a crash. The automation keeps running and just *skips* the request that got limited. The dashboard shows green; the error is in the data — records silently don't sync, found weeks later by manual audit. Every integration step needs explicit 429 handling: read the `Retry-After` header first, then exponential backoff *with jitter* (raw backoff causes thundering-herd re-collisions). Log the failed record with enough context to identify *which* record and *why* — "ran successfully" is not "all data moved."

## Real rate limits cluster, they don't distribute
Testing is one record at a time; production is bursts. Adding 50 CRM contacts = ~150–200 downstream API calls in one second. Concrete ceilings to design against: Notion 3 req/s, Stripe reads 100/s but payout creation 15/s (30 concurrent max), Attio 100 reads / 25 writes per second plus *score-based* limiting on complex filtered queries (looks identical to a normal 429). Burst tolerance is a buffer, not a feature — don't design around it. Bulletproof fix: queue + throttle to a fixed pace (e.g. one call / 350ms). Slower, never breaks. Prefer batch endpoints over loops where they exist.

## Idempotency is the load-bearing wall
Every provider delivers *at least once*, never exactly once — you *will* get the same event twice. Use the provider's own id (Stripe `evt_`, GitHub `X-GitHub-Delivery`, Shopify `X-Shopify-Webhook-Id`) as the dedup key, persist it in a store — NOT workflow memory, which restarts/scaling wipe — and make the claim atomic (`INSERT ... ON CONFLICT DO NOTHING`, never check-then-act). Return 200 for duplicates; an error just schedules *more* retries. Set dedup TTL longer than the provider's retry window (Stripe retries up to ~3 days). Decouple ingestion from processing: enqueue then respond, or burst-retry storms cascade into total failure.

## Trigger choice has hidden failure modes
Most no-code triggers (Zapier/Make/n8n) are *polling*, not real webhooks — they miss events when more than one page lands between polls, and carry minute-scale latency. True webhooks deliver every event but don't guarantee ordering — two events in rapid succession can arrive reversed, so never assume sequence. Know which one a given connector actually uses before you rely on it.

## LLM steps need a deterministic cage
Mix deterministic steps (dedup, validation, lookups) with LLM steps (extraction, classification) — don't route everything through a model. For any LLM step that drives an action: force structured JSON against a schema, validate it, and route schema failures to a *human review queue*, never drop silently. Set temperature 0.0 for structured/extraction steps — 0.7 causes schema drift. Context quality degrades past ~70% window fill.

## When to refuse the build
Automating a broken process makes failure happen faster and at scale. If rules change weekly, the process is held together by tacit exception-handling, or nobody owns it — clarity comes before automation. The 2026 anti-pattern is automation that costs more to maintain than the manual work it replaced. Before go-live, get a named owner in writing for the workflow, its credentials, and its monitoring/alerting.

## Tool reality (2025/2026)
Pricing pain is now AI-credits stacked on task/op pricing — Zapier bills past ~$300/mo and surprise AI charges drive migrations to Make/n8n (~70% cheaper at volume). Self-hosting n8n at scale is not free: needs queue mode + Postgres, ~8GB RAM / 4 cores for real workflows, worker concurrency ≥5 (too-low concurrency with many workers exhausts the DB connection pool), and `--max-old-space-size` tuning to dodge V8 heap-OOM. Run several small workers, not one big one.

Go deeper: [Hookdeck — implement webhook idempotency](https://hookdeck.com/webhooks/guides/implement-webhook-idempotency); [n8n production scaling / queue mode docs](https://docs.n8n.io/hosting/scaling/queue-mode/).
