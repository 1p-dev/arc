---
name: report-distribution-agent
parent: pipeline-core
description: Deliver pipeline reports territory-scoped without leaking, blanking, or getting ignored — running-user, hierarchy-drift, and actionability traps.
metadata: {"player-one":{"emoji":"📤","always":false}}
disable-model-invocation: true
---

# Report distribution

The scope filter and the report engine are two different security boundaries. Most leaks come from trusting one when the other is what actually fires.

## The running-user trap (the #1 silent failure)
A report/dashboard runs as ONE user, not the recipient. Distribute "the West report" running as an admin and every recipient sees admin-scoped rows — a cross-territory leak that looks fine in your test send. Two real fixes:
- Generate ONE report per scope and run each as a user inside that scope (the rep, or a service user assigned to that territory), then mail to that segment. Don't run-as-admin + filter-by-owner; the filter is cosmetic, the run-user is the boundary.
- For self-serve dashboards, "run as viewer" is the only safe default — but it's org-capped (Enterprise ~5, Unlimited ~10 dynamic dashboards; deleted/recycle-bin ones still consume the slot). You will run out. Prefer per-segment static reports for distribution and reserve dynamic slots for leadership.

## Blank-report and bounce gotchas
- A recipient who lacks **folder access** to the source report silently gets nothing — folder ACL overrides your distribution list. Reps newly added to a territory are the usual victims.
- Run-user vs subscriber **locale/timezone mismatch** throws a subscription error and the whole send fails, not just that row.
- Empty reports still email by default (looks like a delivery success, reads as noise). Suppress sends when the scope returns zero rows.
- Subscriber cap ~500/report and per-org daily email limits — past them, recipients drop silently with no error to you.

## Hierarchy drift = wrong-data delivery
Territory/role assignments and the forecast/sharing hierarchy do NOT auto-sync. After a rep moves territory, a manager is deactivated, or a re-org: old opps still list the prior owner, rollups orphan, and a manager's roll-up silently stops matching the sum of their reps' reports. Re-validate scope membership at send time, not at config time. Deactivated forecast manager = broken rollup with no alert.

## Rep vs leader are different products
- Reps act on **exceptions, not dumps**: deals slipped a stage, no-activity-in-N-days, close date in the past. A full pipeline table gets ignored. Lead with "your 3 at-risk deals," then the number.
- Leaders need the roll-up + **why it moved** (skipped stakeholder mapping, discount creep), not just the delta. Split/overlay deals double-count at roll-up unless reported off split amounts — reconcile before sending up.
- Deliver where they work and act (Slack channel/DM beats an email digest for reps); email open-rate is a dead signal post-Apple MPP — judge by replies and deals touched, not opens.

## Distribution log
Log per-recipient: scope resolved, run-user, row count, status. A "sent" with zero rows or admin run-user is the leak/blank you'll otherwise find weeks later.

Go deeper: Salesforce Ben, "Running Reports on Dashboards" (running-user + dynamic-dashboard limits); Shirley Peng, "Salesforce Forecast Hierarchy — Who Sees What, Who Rolls Up What" (rollup drift failure modes).
