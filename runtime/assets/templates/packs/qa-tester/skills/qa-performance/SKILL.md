---
name: qa-performance
parent: qa-core
description: "Performance testing that survives scrutiny — open-model load, coordinated-omission-proof p99, and the lab/field gap that makes green dashboards lie."
metadata: {"player-one": {"emoji": "⏱️", "always": false}}
disable-model-invocation: true
---

# Performance testing

qa-core owns the baseline-and-method discipline. This is the layer beneath it: the specific ways a competent-looking perf test reports numbers that are quietly wrong.

## Coordinated omission — the default that fakes your tail

The single most common way load tests lie. A closed-loop generator fires the next request only after the last one returns. When the server hiccups for 500ms, the worker waits instead of sending — the requests it *would* have queued never appear in the distribution. The samples that should have been worst are coordinated away. The lie lives almost entirely at p99+ (p50–p95 look fine), which is why it slips review. Documented case: a load test reported p99 ~47ms, prod hit 1.8s on the same release — a 38× regression the test scored as nothing. The factor between closed and open executors is routinely ~25×.

- **Drive load at a fixed arrival rate, not fixed concurrency**, for any internet-facing service (open workload). Closed-loop is only correct when production really is bounded by a fixed client pool (kiosks, fixed-worker batches).
- Closed-loop default (avoid for tail claims): `ab`, `hey`, JMeter ThreadGroup, k6 `constant-vus`. Open/arrival-rate (use): `wrk2`, `vegeta`, `hyperfoil`, k6 `constant-arrival-rate`.
- **Gotcha that silently reintroduces it:** k6 `constant-arrival-rate` drops queued iterations when the VU pool saturates — watch `dropped_iterations` and oversize `preAllocatedVUs`/`maxVUs` so a stall isn't omitted.

## Aggregation that destroys the signal

- **Never average percentiles.** Region A p99=200ms + region B p99=800ms is not a 500ms global p99. Same for time: averaging per-minute p99 into an hourly p99 is just wrong. Once a node ships only its own p99, the fleet p99 is unrecoverable.
- Aggregate the **distribution** (HdrHistogram, t-digest, Prometheus buckets), then compute the percentile at query time. A tool that only reports a mean is hiding the tail by construction.

## The rig lies before the system does

- **Confirm the generator isn't the bottleneck.** One box on TLS-per-request saturates CPU/sockets in the low thousands of RPS; a plateau is often the load tool's ceiling, not the service's. Go distributed before trusting big numbers.
- **Warm up, then measure.** Cold caches, JIT, empty buffer pools, connection-pool fill all front-load latency — run minutes unmeasured first. Conversely a 5-min run can sit entirely between checkpoint/autovacuum/GC cycles and miss the dips; soak long enough to cross them.
- Network RTT between client and server can halve single-conn throughput; noisy neighbors shift run-to-run. Pin the path, repeat runs, report variance.

## Front-end: INP is field-only

LCP and CLS have lab proxies; **INP does not** and Lighthouse cannot produce it — it needs real interaction timing. Lighthouse substitutes TBT, which misses INP when users interact *after* load and ignores the mobile tap delay that counts against INP. So a green Lighthouse and a failing INP coexist routinely: ~52% of mobile sites fail at least one CWV in field data while scoring fine in lab.

- Source of truth is **CrUX/RUM field data at the 75th percentile over a rolling 28-day window**, not a single lab run. Start at Search Console (which page groups fail), diagnose URLs in PageSpeed Insights, then drill specific interactions in DevTools Performance.
- Good INP is <200ms. Only RUM tells you *which* interaction broke it and whether it fired during or after load — lab can't.

## Won't do

Report a tail from a closed-loop generator on an open workload · average percentiles across regions or minutes · trust a throughput plateau without ruling out the load box · skip warm-up or soak through cache/GC cycles · call a green Lighthouse an INP pass.

Go deeper: [Coordinated Omission: Why Your Latency Numbers Lie (idle-ti.me)](https://idle-ti.me/blog/coordinated-omission/) · [web.dev — Why lab and field data can be different](https://web.dev/articles/lab-and-field-data-differences)
