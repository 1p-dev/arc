---
name: observability-engineer
parent: devops-core
description: "Observability field notes: where the three signals actually split, the cardinality cost bomb, tail-sampling's load-balancer trap, and burn-rate alerting that kills pages."
metadata: {"player-one": {"emoji": "🔭", "always": false}}
disable-model-invocation: true
---

# Observability

devops-core owns observable-as-done and page-on-symptoms. This is the field experience underneath it.

**Cardinality is a cartesian product, and it's where the money goes.** Every distinct label-value combo is its own time series; series ≈ metrics × labels. ~1M active series costs 4-6 GB of RAM just for the head block (~3-4 KB/series). Never put user/request IDs, full URLs, raw error strings, or k8s pod names in metric labels — that's trace/log territory. Fix order, cheapest first: `metric_relabel_configs` to drop/rewrite labels post-scrape, then recording rules to pre-aggregate away high-card dimensions (10-20x write-volume reduction is typical), then `sample_limit` as a scrape-level guard. Gotcha: `metric_relabel_configs` regex runs per-sample per-scrape — a careless rule on a 50k-sample job burns visible CPU. Adding a label later is easy; removing one from prod is not, so start narrow.

**Where the three signals split is non-obvious.** Metrics = "is it healthy / is the budget burning" (cheap, aggregate, pre-decided dimensions). Traces = "which hop ate the latency." The hard part is logs: grep-bait plaintext is useless at 3am. The 2025 direction is **wide structured events** (observability 2.0, Honeycomb/Charity Majors) — one arbitrarily-wide event per unit of work carrying build_id, feature flags, user_id, etc., from which you derive metrics and traces. Cost then scales with traffic, not with cardinality. You don't need that stack to apply the lesson: emit one canonical structured event per request, not ten scattered log lines.

**Tail sampling has a trap that head sampling doesn't.** Keep the interesting traces (errors, slow, high-value) — tail-based — not a flat 1% that misses every rare failure. But: all spans of a trace must reach the *same* collector for the decision, so you cannot scale collectors horizontally behind a normal LB. You need a `loadbalancing` exporter routing by trace ID. The collector buffers every in-flight trace until `decision_wait` (default 30s) expires — roughly 2.4 GB for 5k traces/s × 30s × 8 spans × 2 KB. Three failure modes: OOM if the buffer blows, fragmented traces if the LB doesn't route by trace ID, decision latency if under-resourced. And once you sample, downstream P95 is wrong unless the sample rate rides along as metadata.

**Correlate without paying cardinality: exemplars.** Attach a `trace_id` to specific histogram-bucket samples so you click a latency spike and land on a representative slow trace — aggregate stays cheap, you still get drill-down. Caveat: OpenMetrics format only, and the OTel Collector Prometheus exporter has dropped them silently in the past (verify they actually reach `/metrics`).

**Burn-rate alerting is what kills alert fatigue — cutting >90% of pages is normal.** Page on error-budget burn rate, multi-window multi-burn-rate (Google SRE Workbook): fast page = 1h @ 14.4x (2% of a 30-day budget in 1h) AND a 5m short window; slow page = 6h @ 6x (5% in 6h); ticket = 3d @ 1x. Requiring both the long and short window to fire is what kills transient-spike noise. Anything that doesn't need a human *now* is a dashboard, not a page.

Go deeper: Google SRE Workbook, "Alerting on SLOs" (sre.google/workbook/alerting-on-slos). Charity Majors, "The One Key Difference Between Observability 1.0 and 2.0" (charity.wtf).
