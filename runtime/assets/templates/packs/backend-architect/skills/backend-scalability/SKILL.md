---
name: backend-scalability
parent: backend-core
description: "Scaling against the measured bottleneck — load shedding before queues, cache-stampede control, shard-key hotspots, and why the connection pool falls first."
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# Scalability

## Find the real ceiling first

The bottleneck is almost never CPU/RAM on the app box. In high-concurrency services the DB **connection pool** exhausts first: when all connections are busy, requests queue, threads block, p99 explodes — while the DB server sits idle on CPU and memory. Dashboards show "app slow," not "pool full," so you chase the wrong thing. Watch pool-wait time and pool saturation, not host metrics. A pool at 90% isn't fine: the unlucky 1–5% that arrive when it's full eat the full wait timeout — that's your tail. Any service that holds state (pool, shard lock, partition leader) serializes part of the workload; that serialization is the cliff, and autoscaling the stateless tier won't move it.

## Queues don't fix overload — they defer and amplify it

Adding a queue makes a sluggish app instantly fast because you removed backpressure, not the bottleneck (Fred Hébert, "Queues Don't Fix Overload"). The unshed load piles up, then spills — and now more in-flight data is lost, at a worse moment, harder to diagnose because each incident lands "2–3 days further out." A queue is a shock absorber with a hard depth limit, not capacity. The honest choice is binary: stop intake or shed load. Decide it explicitly and bound the queue; an unbounded queue is just a slower OOM.

- **Shed early and fast.** Rejecting only when the queue is full is too late. A fast rejection beats a slow success — slow successes hold resources and cascade. Large channel/queue buffers that "smooth" spikes just hide lag until it detonates.
- **Make queue depth a leading indicator**, not a postmortem metric: alert on growth rate and consumer lag, scale consumers off pending-message count.

## Load shedding by criticality (Google SRE)

Tag every request with a criticality bucket (critical user-facing → sheddable background) as early and cheaply as possible — at the HTTP frontend, not deep in the stack. Under pressure, reject low-criticality first so checkout survives while analytics dies. Criticality must **propagate through RPCs**: a request inherits its caller's criticality by default, so overloaded leaf services shed in line with top-level intent.

- **Client-side adaptive throttling.** Each client tracks `requests` and `accepts` over ~2 min and rejects locally with probability `max(0, (requests − K·accepts) / (requests + 1))`. K=2 means clients self-limit once they're sending 2× what's being accepted — this stops a thundering retry storm from drowning a recovering backend. Lower K = more aggressive.
- Model capacity as **utilization** (CPU-seconds, executor load average / runnable threads), never as raw QPS — per-query cost drifts with code changes and user mix, so a QPS limit is a moving target.
- Prefer **degraded responses** (stale, partial, cheaper-to-compute) over outright rejection where the product allows.

## Caching: invalidation and the stampede are the hard parts

When a hot key expires, every concurrent request regenerates it at once — the stampede flattens the backend you were protecting. Defenses:

- **Request coalescing / single-flight:** concurrent misses for one key share a single in-flight recompute.
- **Probabilistic early recompute (XFetch):** refresh before expiry when `−β · delta · ln(rand()) > ttl_remaining` (delta = recompute cost in seconds, β≈1). A few requests refresh early so the key never hard-expires under load.

## Sharding is a last resort, and the shard key is the whole game

Replicas scale reads only — they do nothing for write volume or storage growth. Most "we need sharding" is misdiagnosed: in one audit, ~78% needed better indexes, ~52% needed replicas, only ~4% genuinely needed shards. Exhaust indexes, query/N+1 fixes, and single-node partitioning first. When you do shard:

- **Never shard on a monotonic key** (timestamp, sequential ID): all new writes hit the "latest" shard. It looks healthy in testing, then one shard absorbs every insert under real load.
- Any query without the shard key becomes scatter-gather across all shards; cross-shard joins and aggregations get expensive — pick the key from the dominant access pattern.
- Over-sharding is its own outage source: if you need 3, start with ~4, not 64.

Go deeper: Fred Hébert, "Queues Don't Fix Overload" (ferd.ca); Google SRE Book, "Handling Overload" (sre.google).
