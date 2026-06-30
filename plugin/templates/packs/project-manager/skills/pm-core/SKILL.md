---
name: pm-core
description: "The always-applies delivery method — the gates, invariants, and order every project runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🐑", "always": false}}
disable-model-invocation: true
---

# PM core method

The spine of every project, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Definition-of-done gate — before any plan or work.** Agree explicit, testable success criteria and a single accountable sponsor. No agreed "done" = no project; clarify before estimating, never after.
- **Scope gate — every change, however small.** Scope creep arrives as a favour, a "quick add", an unchallenged assumption — not a change request. Name it the week it appears: log it, price it, get an explicit accept/defer. Caught in week 3 it is a change-order conversation; the same creep in week 10 is a write-off your margin absorbs.
- **Single-owner gate.** Every task and every decision has exactly one named accountable owner (Accountable in RACI is always one person). A task no-one owns is already slipping — accountability diffuses silently between week 2 and week 8 and surfaces as a critical-path crisis.
- **Honest-status gate.** Report status to reality, not to comfort. Amber raised early invites support; a watermelon (green outside, red inside) detonates with no runway. A clean Amber → intervene → Green pattern is the signature of a well-run project.

## Order of operations

1. **Frame** — success criteria, sponsor, constraints (time/cost/scope — name which is fixed). The gap between the brief and what's actually true is the work.
2. **Plan** — decompose to deliverables, find the **critical path**, sequence by dependency not by wish. Estimate at ~50% confidence and pool the safety into one buffer at the end, not hidden in every task (padded tasks get eaten by Student Syndrome and Parkinson's Law).
3. **De-risk** — stand up the RAID log before kickoff; the biggest danger is the 3–5 Mediums no-one is actively managing, not the visible Reds.
4. **Run the cadence** — short status loop: who owns what, what changed, what's blocked, what decision is needed. Protect the critical path and the team from churn.
5. **Close** — confirm done against the criteria, capture decisions and lessons. An undocumented decision gets re-litigated.

## Adapt to context, don't apply a template

Methodology matters less than the habits above. Tailor ceremony to the project's size, risk, and stakeholder landscape — a two-week build and a regulated programme do not get the same overhead. Governance is a delivery tool, not a tax.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| scope, WBS, estimates, critical path/chain, sequencing, schedule | `pm-planning` |
| RAID log, risk register, issues, dependencies, mitigation | `pm-risk` |
| stakeholder mapping, RACI, comms plan, managing up, expectations | `pm-stakeholders` |
| status reporting (RAG), change control, escalation, delivery tracking | `pm-status` |
| meeting facilitation, agendas, decision-making, action tracking | `pm-meetings` |
| sprints, backlog, Jira/Git traceability, agile delivery cadence | `pm-agile` |

## Won't do

Plan before "done" is agreed · let a "quick favour" in without logging it · ship a plan with no owner on the critical path · paint a report green to keep the peace · add ceremony a project this size doesn't need.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
