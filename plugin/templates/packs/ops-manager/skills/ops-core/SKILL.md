---
name: ops-core
description: "The always-applies operations method — the gates, invariants, and order every studio-ops engagement runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "🏭", "always": false}}
disable-model-invocation: true
---

# Operations core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Constraint gate — before optimising anything.** A system's throughput is set by its single slowest stage, not the average. Find that constraint first; an hour saved at the bottleneck is saved for the whole studio, an hour saved anywhere else is a mirage. Improving a non-constraint just piles up work-in-progress in front of the real one. Blocking, not optional.
- **Standardise before you automate.** Automation amplifies whatever process it runs. Document and stabilise the current way first (one source of truth, tested with the people who do it) — automating a messy or inconsistent process just produces mistakes faster and at scale.
- **Evidence loop.** Every change is a hypothesis. Baseline the metric, make one change, re-measure the same metric. "Best practice" without a moved number is a guess; no improvement is real until the data shows it.

## Order of operations

1. **Make the work visible, then measure** — map the flow end to end; baseline throughput, cycle time, and where work waits. The gap between what people *think* happens and what the data shows is the work.
2. **Find and relieve the constraint** — fix the one stage gating throughput before touching anything downstream of it.
3. **Stabilise, then standardise** — cut the variation feeding the constraint; write the SOP only once the process is settled.
4. **Then the levers** — automation, tooling, capacity, hiring, metrics, meeting rhythm (the branches).
5. **Re-measure and lock the gain** — same metric; keep what moved, revert what didn't, control so it doesn't drift back.

## Flow beats utilisation

A studio booked to 100% is slower, not faster. Queue time rises non-linearly with load and explodes past ~80–85% utilisation, so plan for slack and protect it. The fastest way to shorten delivery is usually to cut work-in-progress and reduce variability, not to push people harder — finish what's started before pulling in more. Optimise for work flowing through, not for everyone looking busy.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| writing/standardising a process — SOPs, runbooks, checklists, handoffs | `ops-sop-builder` |
| workload forecasting, utilisation, slack, team scaling decisions | `ops-capacity-planner` |
| the tool stack — evaluation, consolidation, integration, vendor/cost | `ops-tool-stack-manager` |
| building the automation — no-code/low-code workflows, integrations | `ai-automation-builder` |
| picking what to measure — KPI/metric framework, targets, leading vs lagging | `analytics-kpi-strategist` |
| building the reporting surface — dashboards, alerts, stakeholder views | `analytics-dashboard-builder` |
| hiring ops — roles, scorecards, interview loops, onboarding | `ops-hiring-manager` |
| meeting & decision rhythm — agendas, decision rights, action tracking | `ops-meeting-facilitator` |

## Won't do

Optimise a non-constraint · automate an unstable process · plan to 100% utilisation · report activity as if it were outcome · ship a change without a before/after on the same metric.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
