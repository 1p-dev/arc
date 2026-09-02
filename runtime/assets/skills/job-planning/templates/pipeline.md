# Plan: <Job Title>

## Status

Phase: Phase 1
Progress: 0 of <N> tasks done
Updated: planner -- initial plan

## Phases

<!-- Strictly sequential. Each stage consumes the previous stage's
     output. Every stage ends with a validation gate before the next
     stage starts -- catch bad output at the seam, not at the end. -->

### Phase 1: <Stage 1 title>

Status: pending
Dependencies: none

- [ ] <Stage 1 task> [Agent: <agent-id>]
- [ ] **Validate stage 1 output** -- confirm shape, completeness, and
      that it matches what stage 2 will need to consume. Block stage 2
      if anything is missing or off. [Agent: <agent-id>]

Outputs: <stage-1-output>, validation note in plan.md Decisions

### Phase 2: <Stage 2 title>

Status: pending
Dependencies: Phase 1 (including validation)

- [ ] <Stage 2 task, consumes Phase 1 output> [Agent: <agent-id>]
- [ ] **Validate stage 2 output** -- as above. [Agent: <agent-id>]

Outputs: <stage-2-output>

### Phase 3: <Stage 3 title>

Status: pending
Dependencies: Phase 2 (including validation)

- [ ] <Stage 3 task, consumes Phase 2 output> [Agent: <agent-id>]
- [ ] **Validate stage 3 output.** [Agent: <agent-id>]

Outputs: <stage-3-output>

<!-- Add more stages with the same shape: work + validate + outputs. -->

### Phase N: Final validation and hand-off

Status: pending
Dependencies: Phase N-1

- [ ] **End-to-end validation** -- replay the input through the chain;
      confirm the final artifact matches the brief, not just stage N-1's
      output. [Agent: <agent-id>]
- [ ] Publish / hand off [Agent: <agent-id>]

Outputs: `<final-artifact>`, `validation.md` (what was checked, what was found)

## Operator Decisions

<!-- Newest first. Append-only. -->

None.

## Decisions

<!-- Newest first. Append-only. Validation gates record their findings here. -->

- Plan structure: pipeline template (planner).
- Stages: <list in order>.

## Risks & Open Questions

<!-- Strikethrough resolved items. -->

- Each stage's output must validate before the next stage starts;
  blockers escalate to the coordinator immediately. No skipping
  validation to "save time" -- broken intermediates compound.
