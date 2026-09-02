# Plan: <Job Title>

## Status

Phase: Phase 1
Progress: 0 of <N> tasks done
Updated: planner -- initial plan

## Phases

### Phase 1: <Phase title>

Status: pending
Dependencies: none

- [ ] <Task 1 imperative title> [Agent: <agent-id>]
- [ ] <Task 2 imperative title> [Agent: <agent-id>]

Outputs: <files / answers this phase produces>

### Phase 2: <Phase title>

Status: pending
Dependencies: Phase 1

- [ ] <Task title> [Agent: <agent-id>]

Outputs: <files / answers>

<!-- For a simple job, the coordinator does the verification inline
     before run_complete -- read the deliverable, confirm shape/length,
     close. No separate validation phase. If the deliverable is more
     than ~200 lines or needs cross-file checks, switch to a heavier
     template (pipeline, research, multi-deliverable). -->

## Operator Decisions

<!-- Newest first. Append-only. -->

None.

## Decisions

<!-- Newest first. Append-only. -->

- Plan structure: two-phase simple template (planner).

## Risks & Open Questions

<!-- Strikethrough resolved items. -->

None.
