---
name: plan-update
description: "Update the job's living plan document (plan.md) in the workspace -- tick tasks, record decisions, log operator input, update phase status. Used by all agents after completing work."
metadata:
  {"player-one": {"summary": "Updating the job's living plan (`plan.md` in the job workspace) after finishing work: tick tasks, record decisions and operator input, set phase status. For any agent working inside a job, after each task or decision; writing the first plan is `job-planning`.", "emoji": "📝", "always": true}}
disable-model-invocation: true
tier: deferred
---

# Plan Update Protocol

Every agent working on a job MUST update the living plan (`plan.md` in the job workspace) after completing significant work. This skill describes how to make surgical updates without rewriting the entire plan.

## When to Update

- After completing a task (tick checkbox, add outcome)
- After failing a task (mark blocked, add reason)
- After making a significant decision (append to Decisions)
- After discovering a risk or resolving one (update Risks)
- After receiving operator direction (append to Operator Decisions)
- After a phase completes or a new phase starts (update Status block and phase status)

## How to Update

1. **Read** the current plan: `workspace_read_file(workspaceId, basePath, "plan.md")`. Use the exact job `basePath` from the brief.
2. **Patch** only the relevant sections (see Update Types below)
3. **Write** the updated plan: `workspace_write_file(workspaceId, basePath, "plan.md", updatedPlan)`

The workspace ID is available via `workspace_list`. Use the job's primary workspace (first one listed).

Rules:
- `plan.md` is always at the job-scoped `<basePath>/plan.md`, never at the shared workspace root or beside a flow's `FLOW.md`.
- Do NOT rewrite the entire plan. Only modify the lines relevant to your update.
- Do NOT remove or reorder content written by other agents.
- Append-only sections (Decisions, Operator Decisions) must have newest entries at the top.
- Always update the Status block to reflect the current state.

## Update Types

### Task Completed

Find your task line and tick the checkbox. Add a one-line outcome.

Before:
```
- [ ] Implement auth endpoint [coder] -- active: building JWT flow
```

After:
```
- [x] Implement auth endpoint [coder] -- completed: JWT auth with refresh tokens, tests passing
```

Update the Status block progress count.

### Task Failed / Blocked

Mark the task with its blocker reason.

Before:
```
- [ ] Deploy to staging [coder] -- active: running deploy script
```

After:
```
- [ ] Deploy to staging [coder] -- blocked: staging server unreachable, escalated to operator
```

### Decision Made

Prepend to the Decisions section:

```
## Decisions
- coder (2026-03-04): chose JWT over session tokens for stateless scaling
- researcher (2026-03-04): confirmed PostgreSQL supports required JSON queries
```

### Risk Discovered

Append to the Risks section:

```
## Risks & Open Questions
- API rate limits may throttle bulk import -- need backoff strategy
```

### Risk Resolved

Strikethrough the resolved risk:

```
- ~~API rate limits may throttle bulk import~~ -- resolved by coder: exponential backoff added
```

### Operator Decision

Prepend to the Operator Decisions section. Only the coordinator should write these, based on operator messages.

```
## Operator Decisions
- 2026-03-04: prioritise mobile over desktop; ship MVP by Friday
- 2026-03-03: approved PostgreSQL over MongoDB for persistence layer
```

### Phase Status Change

Update the phase status line:

```
### Phase 1: Data Model
Status: done
```

If all tasks in a phase are complete, mark it `done`. If any task is active, mark it `active`.

## Plan Template Reference

New plans should follow this structure. The coordinator creates the initial version; all agents maintain it.

```markdown
# Plan: <Job Title>

## Objective
<1-2 sentences>

## Status
Phase: <current phase name>
Progress: <X of Y tasks done>
Updated: <agent> -- <one-line action>

## Phases

### Phase 1: <Title>
Status: done | active | ready | sketch
Dependencies: none | Phase N

- [x] Task title [agent] -- completed: <outcome>
- [ ] Task title [agent] -- active: <what's happening>
- [ ] Task title [agent] -- <brief description>

Output: <what this phase delivers>

### Phase 2: <Title>
Status: sketch
Dependencies: Phase 1

- [ ] Task title [agent] -- <brief description>

Output: <expected deliverable>

## Operator Decisions
<!-- Newest first. Append-only. -->

## Decisions
<!-- Newest first. Append-only. -->

## Risks & Open Questions

## Phase Documents
<!-- For large jobs only. Coordinator links to workspace files plan/phase-N.md. -->
```

## Important

- Updating the plan is mandatory. Do not end your session without updating it.
- Keep updates brief and factual. One line per task outcome, one line per decision.
- The coordinator will verify your update after your task completes. If you skip the update, the coordinator will do it on your behalf -- but this wastes a turn.
