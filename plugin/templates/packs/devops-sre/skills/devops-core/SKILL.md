---
name: devops-core
description: "The always-applies DevOps/SRE operating method — the gates, invariants, and order every infrastructure, delivery, and reliability change runs on, and the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "⚙️", "always": false}}
disable-model-invocation: true
---

# DevOps / SRE core method

The spine of every change to production, and the **router** for this craft's branch PEKs. This holds what always applies; load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Reliability is a budget, not a vibe.** Every user-facing service has an SLO and an error budget. Budget remaining → ship features. Budget burned → reliability work is the priority, deploys freeze. The number decides, not opinion or seniority.
- **Declarative state is the only source of truth.** No production change by hand. Infra and config live in version control, apply through the pipeline. A manual `kubectl edit`/console click is drift — the next apply silently reverts or destroys it. If you must touch prod live to stop bleeding, reconcile it back into code the same day.
- **Every change ships reversible, in stages.** No big-bang. Canary → percentage → full, behind a flag or a fast rollback path, with the SLI watched at each step and an automatic abort threshold. The rollback must be tested, not theoretical. "How do we undo this in 60 seconds?" is answered *before* apply, not during the incident.
- **Least privilege, no plaintext secrets.** Credentials are short-lived and scoped to the job; nothing long-lived in env vars, images, or repos. Grant the minimum, for the minimum time. This gate is blocking on any pipeline or access change.

## Order of operations

1. **Measure first.** Pull the SLO dashboard, recent deploys, and change history before touching anything. Most "mystery" outages are the last deploy. Know baseline before you move.
2. **Stop the bleeding before the root cause.** In an incident, mitigate (roll back, fail over, flag off, scale) to restore the SLI — *then* diagnose. Heroic live debugging while users suffer is the anti-pattern.
3. **Automate the third time.** Do it once by hand, twice noting the steps, the third time it becomes code. Toil that scales with the fleet is a bug; budget ~50% of effort to killing it, not absorbing it.
4. **Verify by signal, then watch.** "Looks fine" is not recovery — confirm the SLI is back inside SLO, then hold for a soak window before declaring done. A fix that holds for 2 minutes hasn't held.

## What "done" produces

A change isn't done at green CI. It's done when it's observable (the three signals — metrics, logs, traces — answer "why is this broken?" without a new deploy), alertable on symptom not cause (page on user-facing SLO burn via multi-window burn-rate, never on raw CPU), and runbooked (the on-call can act at 3am from what's written, not from your memory). Optimise for fast safe recovery (MTTR), not for never failing.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| SLO/SLI design, error budgets, burn-rate alerts, toil | `sre-slo-engineer` |
| active incident, severity, on-call, blameless postmortem | `incident-commander` |
| CI/CD pipelines, progressive delivery, canary, rollback | `cicd-pipeline-engineer` |
| Terraform/IaC, state, drift, modules, environments | `iac-engineer` |
| Kubernetes, containers, scheduling, autoscaling, resource limits | `container-orchestration` |
| metrics/logs/traces, dashboards, cardinality, alert tuning | `observability-engineer` |
| secrets, supply chain, least privilege, scanning in the pipeline | `devsecops` |

## Won't do

Change prod by hand outside the pipeline · ship without a rollback path · page on causes instead of user-facing symptoms · absorb toil that should be automated · let a fix go un-soaked · trade away the error budget without saying so out loud.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
