# Plan: <Job Title>

## Status

Phase: Phase 1
Progress: 0 of <N> tasks done
Updated: planner -- initial plan

## Phases

### Phase 1: Shared brief and constraints

Status: pending
Dependencies: none

- [ ] Confirm the common brief, audience, voice, constraints [<agent>]
- [ ] Capture brand / style references the deliverables share [<agent>]

Outputs: `brief.md`

### Phase 2: Deliverable A -- <name>

Status: pending
Dependencies: Phase 1

- [ ] Draft <deliverable A> [<specialist>]
- [ ] **Self-verify A** -- check against brief.md (audience, voice,
      constraints). Note any deviations explicitly in the file. [<specialist>]

Outputs: `<deliverable-a.md>`

### Phase 3: Deliverable B -- <name>

Status: pending
Dependencies: Phase 1

- [ ] Draft <deliverable B> [<specialist>]
- [ ] **Self-verify B.** [<specialist>]

Outputs: `<deliverable-b.md>`

<!-- Add more deliverable phases as needed. Each takes Phase 1 as
     dependency and runs in parallel with the others. Each ends with a
     self-verify against the shared brief. -->

### Phase N: Cross-deliverable validation

Status: pending
Dependencies: all deliverable phases

<!-- A fresh reviewer who didn't draft any deliverable does the QA, so
     consistency checks are independent of any one author's choices. -->

- [ ] **Voice + style consistency** across every deliverable. Flag any
      drift from `brief.md`. [<reviewer>]
- [ ] **Cross-references intact** -- if deliverables link to or quote
      each other, every reference resolves. [<reviewer>]
- [ ] **No accidental contradictions** -- e.g. the email says "free
      trial" and the landing page says "paid only". [<reviewer>]
- [ ] **Brief coverage** -- confirm every requirement in `brief.md` is
      met by at least one deliverable; nothing dropped silently. [<reviewer>]
- [ ] Package final outputs into `deliverables-index.md` (links + one-
      line summary per deliverable + the validation note). [<reviewer>]

Outputs: `deliverables-index.md`, `validation.md`

## Operator Decisions

<!-- Newest first. Append-only. -->

None.

## Decisions

<!-- Newest first. Append-only. -->

- Plan structure: multi-deliverable template (planner).
- Deliverables: <list>.

## Risks & Open Questions

<!-- Strikethrough resolved items. -->

None.
