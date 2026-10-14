---
name: analytics-dashboard-builder
description: Build the reporting surface — decision-driving dashboards, low-noise alerts, and stakeholder-scoped views grounded in a governed metric layer.
parent: ops-core
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# Reporting surface: dashboards, alerts, stakeholder views

The deliverable is not the dashboard — it's the **governed metric definition** behind it. If "active user" or "gross margin" is defined inline in each chart, every BI tool returns a different number and the dashboard distributes confusion. Define metrics once in a semantic layer (dbt semantic models, Cube, LookML, or a `metrics/` SQL macro lib) and have charts reference those names. Don't boil the ocean: start with the one or two metrics tied to a real decision and grow from there.

## Make it drive decisions, not describe history
- The "so what?" test: for every panel, name the action that changes if the number moves. If the answer is "nothing" or "ask an analyst," cut it — it's expensive digital art, not a dashboard.
- No naked numbers. Each metric needs at least one comparison baked in: target, prior period, benchmark, or forecast (e.g. "↑23% vs last quarter", "15% below plan"). A number with no reference point is unactionable.
- Build the **next layer** in, not a follow-up ticket. When revenue drops, the default drill shows *which segment* moved; retention shift → *which cohort*; CAC spike → *which channel*. This answers the first obvious follow-up without a round-trip to an analyst.

## Alerts: thresholds are where teams burn out
Static thresholds carry 20–40% false-positive rates because they ignore rate-of-change, daily/weekly seasonality, and metric correlation. Learned baselines drop that to ~5–15% but need **6+ weeks of history** to model seasonality — don't enable anomaly alerts on a metric younger than that.

For reliability/availability SLOs use **multi-window, multi-burn-rate** alerting (Google SRE), not a single threshold. Against a 99.9% target:
- **Page** — 14.4× burn over 1h (2% of monthly budget) OR 6× over 6h (5% of budget).
- **Ticket** — 1× burn over 3 days (10% of budget). Slow burns don't page anyone awake.
- Pair each long window with a short window = **1/12 its length** (5m, 30m, 6h). Both must breach to fire; the short window resets the alert minutes after recovery instead of an hour later. This is the move that kills flapping.

One alert = one owner + one runbook line. Aggregate correlated signals into a single incident rather than firing N atomic alerts, and suppress known-benign patterns explicitly. An alert nobody acts on trains people to ignore the ones that matter.

## Stakeholder scoping
One dashboard, one audience — an exec view and a practitioner view are different products, not the same page with a filter. Executives want decision leverage (who/what/risk), not raw data; cap the exec surface at ~5 metrics, each with trend + variance + target. Practitioners need diagnostic granularity and ad-hoc drill. Mark **certified vs draft** metrics visibly so consumers know what's trustworthy.

## Performance & sprawl (the operational gotchas)
- Exec dashboards run the same `GROUP BY` thousands of times — back them with materialized views / pre-aggregations, not live scans. This turns ~20s into ~100ms and billions of scanned bytes into megabytes. Reserve live queries for ad-hoc exploration; cache hot panels.
- Track view telemetry. "Dashboard graveyards" are real (orgs with 1000+ dashboards see ~43% of users bypass them). Decommission anything unqueried for a quarter; consolidating on governed definitions cuts dashboard count 90%+ without losing insight.

Go deeper: Google SRE Workbook, "Alerting on SLOs" (sre.google/workbook/alerting-on-slos). For the metric-layer-as-deliverable argument, PowerMetrics "Metric Definitions Matter More Than Dashboards".
