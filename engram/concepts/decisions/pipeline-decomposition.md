---
created: 2026-03-09
updated: 2026-03-09
---
# Pipeline Decomposition for Batch Operations

Jobs with repetitive items (e.g. 150 emails) must be broken into pipeline stages as separate phases, not combined into single tasks.

## Rules

- **Phase 1:** Research/gather (batches of 10--15 per task)
- **Phase 2:** Produce/draft (batches of 10--15 per task)
- **Phase 3:** Deliver/send (batches of 10--15 per task, gated)
- Never combine pipeline stages into a single task
- Never more than 25 items per task
- Output of one phase feeds directly into the next -- no reprocessing or re-summarising

## Approval Gates

Phases involving irreversible actions (send, publish, deploy, delete) are marked `Gate: operator-approval` in plan.md. After reading the plan (Step 1b), the coordinator asks the operator whether to enforce or skip gates. If the operator opts out, all gates are ignored for that run.

## Plan Lineage

When a new request arrives and plan.md already exists, the planner classifies the relationship:

- **Continuation:** amend inline (e.g. "do the remaining 50")
- **Derived:** archive old plan as `plan.<descriptor>.md`, create fresh plan referencing it (e.g. "do the same for Austin")
- **Unrelated:** archive and start fresh

## Token Efficiency

Output of one phase feeds directly into the next. No "consolidate research" or "re-summarise summaries" tasks. This complements the existing 5 token efficiency rules in the job-planner skill.

## Files

- `runtime/assets/jobs/coordinator-system.md` -- single source of truth; contains pipeline decomposition, gates, plan lineage, token efficiency, plan format (merged from job-coordinator skill, job-planner skill, and plan-format.md on 2026-03-12)

## History

- 2026-03-09: Designed and implemented across coordinator and planner skills
- 2026-03-12: Consolidated into coordinator-system.md prompt template; deleted job-coordinator skill, job-planner skill, and plan-format.md
