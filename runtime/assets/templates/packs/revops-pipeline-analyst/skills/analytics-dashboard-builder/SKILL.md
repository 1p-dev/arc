---
name: analytics-dashboard-builder
parent: pipeline-core
description: "Pipeline dashboards that survive contact with leadership — snapshot history, role-matched views, and the cached-data traps that silently lie."
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Pipeline dashboard builder

pipeline-core owns hygiene, coverage, velocity decomposition, forecast categories. This branch is the *reporting layer* — getting the right numbers in front of the right person without them quietly going wrong.

## The snapshot problem — the one thing that breaks everything downstream

A CRM stores only **current state**. Change a deal's stage, amount, or close date and the prior value is gone. So you cannot answer "what was pipeline on the 1st?" or build a **waterfall** (start + created − won − lost ± pushed/pulled = end) from live data — the history was never recorded. You must capture it yourself, *before* anyone asks.

- **Cron a daily snapshot.** Per opportunity persist: amount, stage, close_date, created_date, probability, forecast_category, owner — plus derived days_in_stage, days_open, weighted_amount. Keep 90 days of *closed* deals too, or movement math won't balance.
- **Idempotency or you double-count.** A retried/re-fired cron that plain-inserts inflates every metric. Upsert, or delete-then-insert on (snapshot_date, opportunity_id).
- **Pin the snapshot to the CRM's timezone.** A boundary off by hours throws deals into the wrong day and silently corrupts the waterfall.
- Current-state pipeline reports mislead because they show seller *activity entered*, not buyer reality, and carry no trend. The payoff of snapshots is catching slippage *early* — the cost of bad reporting is late data, not wrong data.

## Cached-data traps (Salesforce-class CRMs)

- **A dashboard shows a cached snapshot; a report runs live.** Two people quoting the "same" KPI off the two surfaces will disagree, and whoever trusts the stale dashboard loses faith permanently. Native scheduled refresh **won't go sub-daily** — for true near-real-time you need a dedicated dashboard layer (BI/Geckoboard/Domo) hitting the source, not the CRM's own dashboard.
- Same number, different answer is usually scope/filter drift: "my deals" vs all, role-hierarchy visibility, close-date vs created-date window, or multi-currency conversion-rate timing. Pin one **certified definition** per metric; don't let each dashboard recompute it.
- Stamp every view with **"data as of <timestamp>"**. It's a trust prerequisite, not decoration.

## Match the view to the decision, not the data you have

- **Refresh cadence = decision cadence.** Exec reviews weekly → a daily-jittering view is noise that trains them to stop looking. Reps prioritizing their day want it live; managers coach weekly.
- **Exec view: ~5–7 metrics, one screen, no scroll, scanned in 30s.** Booked vs plan, weighted coverage, win-rate trend, forecast accuracy, cycle length — each as a *rolling trend*, never a lone number. They want direction over the exact figure. Never make them scroll past rep activity to reach ARR.
- **Three status states max** (coverage e.g. green ≥3x / yellow 2–3x / red <2x). Four+ overwhelms the glance.
- ~85% of exec dashboards go unused within 90 days — built by ops for ops, answering questions nobody asked. **Audit quarterly: a metric that hasn't changed a decision in 90 days gets cut.** A plain dashboard auto-pushed to Slack/email beats a beautiful one behind a login.

Go deeper: SixtySixTen "Pipeline Snapshot Cron" playbook (snapshot schema + idempotency); Sightfull's period-pipeline-waterfall metric definition.
