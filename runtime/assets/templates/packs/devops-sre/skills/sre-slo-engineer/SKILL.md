---
name: sre-slo-engineer
parent: devops-core
description: "SLO/SLI design, error-budget policy, and multi-window multi-burn-rate alerting — the exact numbers, statistical traps, and policy escape-hatches practitioners hit in production."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# SRE — SLOs, error budgets, burn-rate alerting

devops-core owns reliability-is-a-budget, measure-first, and page-on-symptoms. Don't repeat it. This is SLO-only field experience.

## SLI design — the statistical traps
- **SLI = good events / valid events**, measured at the user's edge. Exclude health checks, out-of-scope users (load tests, pentesters, scrapers) from the denominator — a single miscategorised source corrupts the budget silently.
- **Never average percentiles.** Mean of ten servers' p99 is not the fleet p99; p99=200ms in region A + p99=800ms in B is NOT 500ms globally — percentiles aren't additive. Aggregate the underlying *histogram*, then recompute. This is the single most common SLO-math error in the wild.
- **Histogram bucket boundary must equal your latency threshold.** SLO "99% under 200ms" needs `200ms` as an explicit le-bucket boundary, or PromQL interpolates and your number is fiction. GCP's powers-of-1.4 default buckets almost never line up — set custom ones.
- A p99 from <~50 samples/window is noise; you need hundreds–thousands for a stable p99, far more for p99.9. Low-traffic services can't carry tight tail SLOs at all.

## Targets & error budget
- **Pick the target from the budget you'll actually freeze for, not the nines you wish for.** 99.9%/30d ≈ 43m of budget; 99.95% ≈ 21.6m; 99.99% ≈ 4.3m. Each nine ≈ 10× the cost. An SLO nobody will halt shipping for is theatre.

## Multi-window multi-burn-rate alerting (Workbook Table 5-8, 99.9% SLO)
- **Page** 14.4× burn / 1h long + 5m short (2% budget); **Page** 6× / 6h + 30m (5%); **Ticket** 1× / 3d + 6h (10%). The 3-day ticket tier is the most-skipped and the one that catches slow drift — keep it.
- **AND both windows** (short *and* long over threshold) per tier, OR'd across tiers. Short window = **1/12 of the long** window. This is what kills the 5-min-spike-every-10-min pattern that silently eats 35% of budget without ever paging a single-window alert.
- **Do NOT add a Prometheus `for:` clause** to these — it wrecks recall and reset time; the short window already does debouncing, and resets the page ~5min after errors stop instead of ~60min.
- Inner tiers fire when outer do (10%-in-5min also satisfies 5%-in-6h) — add suppression/dedup or you triple-page one incident.
- Contrarian reality: most teams shouldn't hand-roll burn-rate PromQL. Alert humans on **raw error rate / count** (grokkable); let the SLO platform compute burn rate. Burn-rate obsession at SLO-*design* time is wasted effort — the hard part is choosing what to measure.

## Error-budget policy — what makes it real
- It's a **pre-negotiated contract signed before the crisis**, with a named decision-maker and escalation (Workbook escalates disputes to the CTO). A policy written during the outage has zero authority.
- **One enforced freeze is worth more than any dashboard.** The culture only shifts the first time shipping actually stops. If a VP can wave it away under release pressure, the policy is worth nothing.
- **Silver-bullet escape hatch:** P0/security fixes bypass the freeze by design — name them explicitly so routine work can't smuggle through. Third-party / other-team / company-network outages don't burn *your* budget. A single incident >20% of quarterly budget auto-triggers a postmortem with P0 actions.

Go deeper: [Google SRE Workbook — *Alerting on SLOs*](https://sre.google/workbook/alerting-on-slos/) (Table 5-8, the `for:`/reset-time reasoning) and [*Error Budget Policy*](https://sre.google/workbook/error-budget-policy/) (silver bullet, escalation, exclusions).
