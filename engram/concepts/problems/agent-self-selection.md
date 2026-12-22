---
created: 2026-02-25
updated: 2026-02-25
---

# Agent Self-Selection Problem

## Problem

When an agent creates a job via `job_create`, it always names itself as coordinator with empty or minimal members. There is no automatic agent selection -- `job_create` requires explicit `coordinator` and `members` parameters. The creating agent does not know what other agents are available, so it defaults to itself, resulting in a job with nobody to delegate to.

User report: "how does the system choose the agents to do the tasks? it seems to always choose itself."

## Root cause

The `before_prompt_build` hook injects team context into agent prompts (see `plugin/src/team-prompt.ts`), but does not include the list of available agents from the registry. When the agent needs to create a job, it has no information about other agents and falls back to self-assignment.

## Fixes

### A. Quick win -- inject agent list into prompts

Extend the `before_prompt_build` hook to include the available agent registry (names, IDs, capabilities/descriptions) in the system prompt. The creating agent can then make an informed choice when calling `job_create`.

**Scope:** `plugin/src/team-prompt.ts` and the hook registration in `plugin/index.ts`.

### B. Full solution -- auto-populate members in `job_create`

When `job_create` is called without explicit members, auto-populate from the agent registry. This aligns with Phase 5 (auto-assembly) of the job-centric refactor plan, which covers dynamic team composition based on job needs.

**Scope:** `runtime/src/agents/tools/jobs/job-create.ts` (or equivalent tool handler) and possibly the jobs store at `runtime/src/jobs/store/`.

## Status

Diagnosed. Neither fix implemented yet. Quick win (A) is ready to implement.

## History

- 2026-02-25: Problem diagnosed; two fixes identified
