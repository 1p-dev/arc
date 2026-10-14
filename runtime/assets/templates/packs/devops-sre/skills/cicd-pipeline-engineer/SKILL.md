---
name: cicd-pipeline-engineer
parent: devops-core
description: "Delivery-only field notes: canary judgment that doesn't lie, lock-safe migrations, and what the 2024 DORA decoupling actually tells you."
metadata: {"player-one": {"emoji": "🚀", "always": false}}
disable-model-invocation: true
---

# CI/CD & progressive delivery

devops-core owns reversible-in-stages and verify-then-soak — don't repeat it. Delivery specifics only.

## Canary analysis (where naive setups silently fail)
- **Compare canary to a freshly-deployed baseline, NOT to production.** Live prod has warm caches, large heaps, JIT-compiled hot paths, settled GC. A cold canary looks "degraded" against it for reasons unrelated to your change. Deploy baseline = current prod version, same instance count, same fresh state, same mirrored traffic. Now the *only* variable is your diff.
- **A canary with no traffic measures nothing.** Mirror prod traffic or replay it. And budget a warmup window *before* metric collection starts — early latency/error spikes are JVM warmup, cold pools, and cache misses, not your code.
- **Duration is set by statistics, not patience.** You need ~50 time-series points per metric for a valid judgment (Kayenta's Mann-Whitney needs ~45). At 1-min granularity that's ~50 min minimum; at 5-min granularity it's 4+ hours. Five-minute canaries are theater.
- **Statistical significance ≠ effect size — Kayenta gates on both.** Noisy data lets a real +23% latency regression *pass* because the confidence interval never fully clears the tolerance band. Weight metrics by business impact (error-rate weight 100, p99 latency 50, CPU 10) rather than treating them equally, and track p50/p95/p99 separately — p50 can be flat while p99 falls off a cliff.
- **Calibrate the config with A-A and bad-version tests.** Canary an *identical* version (must PASS — proves no false positives) and a *deliberately broken* one (must FAIL — proves the threshold bites). Hand-write metric queries in Prometheus/Stackdriver first, then port them. A good config takes weeks of iteration, not an afternoon; gate it behind manual judgment until it's earned trust. Waze credits canaries with preventing ~25% of incidents.
- Promote on regression of an SLI (and where it matters, a business KPI — the "cluster immune system" pattern), never on a fixed timer.

## Migrations: the lock queue is the real killer
- A "fast" `ALTER TABLE` that can't grab its `ACCESS EXCLUSIVE` lock immediately **joins a queue — and every SELECT after it queues behind the DDL.** One long-running query in front of your migration is enough to freeze the whole table and exhaust app connections: a full outage from a one-second change. Always `SET lock_timeout` (< 2s is common) on migration sessions and retry with backoff, so a blocked DDL bails instead of taking the table hostage.
- Danger DDL that looks instant but isn't: `NOT NULL`/`CHECK` validation, type changes, and indexes built without `CONCURRENTLY`. Backfill in small batches off the hot path.
- **Never rename or drop in place — expand/contract.** Add new → write both → backfill → switch reads → stop old writes → drop old (separate, later deploy). Every migration must succeed while the *old* code is still running. Dual-writing two sources of truth invites race conditions; write to the old source and async-propagate to the new instead.

## Reading DORA right (2024 reframe)
- The metrics moved: recovery is now a *throughput* signal (Failed Deployment Recovery Time, replacing MTTR), and **rework rate** — unplanned deploys to fix user-visible bugs — is the new *stability* signal and your tech-debt tell.
- Throughput and stability **decoupled** in 2024 (the medium cluster beat the high cluster on change-fail rate), so stop assuming fast = fragile.
- AI-assisted delivery showed **~+perceived productivity but −7.2% delivery stability and −1.5% throughput per 25% AI adoption.** The constraint was never typing code faster; it's getting reliable code to prod. Smaller batches still move the needle most.

Go deeper: [Canary analysis: lessons from Google and Waze](https://cloud.google.com/blog/products/devops-sre/canary-analysis-lessons-learned-and-best-practices-from-google-and-waze) · [2024 DORA report analysis (RedMonk)](https://redmonk.com/rstephens/2024/11/26/dora2024/).
