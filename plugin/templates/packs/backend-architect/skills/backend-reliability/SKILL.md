---
name: backend-reliability
parent: backend-core
description: "Hard-won reliability: burn-rate alerting, retry budgets, metastable failure, deadline propagation, and runbooks on-call actually use."
metadata: {"openclaw": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Reliability

backend-core covers timeouts/retries/SLO basics. This is the non-obvious layer — the failure modes that bite once you're real.

## Alert on burn rate, with two windows

Single-threshold burn alerts trade detection time against false pages; you can't win both with one window. Use Google's multiwindow, multi-burn-rate (each tier fires only when BOTH windows breach):

- Page: 14.4× burn over 1h **and** 5m (eats 2% of a 30-day budget). Page: 6× over 6h **and** 30m (5%).
- Ticket (don't page): 1× over 3d **and** 6h (10%).
- Short window = 1/12 of long; it confirms the burn is *happening now* and resets the alert ~5min after errors stop instead of an hour later. The long window proves it's sustained, not a blip.

Set the SLO from a user journey, measured server-side at the right percentile: p99 for checkout/login, p99.9 only for payments/trading. A p99 from <hundreds of samples per window is noise. Percentiles **cannot be averaged** across hosts or re-aggregated — keep histograms (HDR/t-digest) and watch coordinated omission (a stalled load gen stops sampling exactly when latency is worst, hiding the tail).

## Retries are the thing that kills you

In >50% of studied metastable outages the *retries themselves* were the sustaining feedback loop: the trigger passes but retry load keeps the system pinned, so removing the trigger doesn't recover it — you must shed load (throttle/drop) to drain the queues. Defenses:

- **Retry budget**, not just per-call caps: token bucket capping retries at ~10% of base traffic; out of tokens → fail fast. (AWS SDK: 500 tokens, –5 per retry, +1 per success.)
- Retry **only the leaf** of a call chain. 3 retries × 3 hops = 27× amplification onto a service already on fire. Pick one layer to retry; everything above passes the error through.
- Retry only transient (429/503/timeout/conn-reset). Never 4xx. Non-idempotent writes need an idempotency key or you corrupt data on retry.

## Deadlines propagate; breakers shed concurrency

- Pass a **deadline**, not a fresh timeout, on every hop. The downstream computes remaining budget and refuses work whose deadline already passed — otherwise the slowest hop burns CPU on requests the caller abandoned.
- The production "circuit breaker" is usually **concurrency/outlier limits** (Envoy), not a textbook closed/open/half-open machine — hard caps that 503 instantly past N inflight, plus passive ejection of sick hosts. Gotchas: half-open probing on a single request gives false readings (sample a few); and outlier ejection has a **panic threshold** — eject >50% of hosts and it gives up and routes to all of them anyway.
- Degrade per dependency, decided in advance: stale cache read, default/empty result, or shed lowest-priority traffic first. A served-stale beats a 500.

## Runbook = the alert's other half

An alert with no linked runbook makes on-call rebuild the investigation from scratch every page. Budget ≤2–3 actionable pages per shift; if 97% of alerts need no action they're logs, not alerts — delete them. Each page links a runbook with: what breaks if this is down, the one dashboard, the top-3 first checks, and the mitigation lever (flip flag, raise/lower concurrency, shed load) — separate from the root-cause fix.

Go deeper: Google SRE Workbook ch.5 "Alerting on SLOs" (the burn-rate tables); Bronson et al., "Metastable Failures in Distributed Systems" (HotOS '21) + Brooker's "Metastability and Distributed Systems."

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
