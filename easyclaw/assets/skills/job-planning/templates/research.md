# Plan: <Job Title>

## Status

Phase: Phase 1
Progress: 0 of <N> tasks done
Updated: planner -- initial plan

## Phases

### Phase 1: Source discovery and scope

Status: pending
Dependencies: none

- [ ] Identify candidate sources across <list source classes> [Agent: <agent-id>]
- [ ] Draft source-diversity map (`source-map.md`) -- one row per source
      including: title, author, date, source class, access URL/citation,
      credibility rating. NO unattributed sources beyond this point. [Agent: <agent-id>]
- [ ] Define evidence grading rubric (`grading.md`) -- explicit criteria
      for "strong / moderate / weak / contested / unsafe". [Agent: <agent-id>]

Outputs: `source-map.md`, `grading.md`

### Phase 2: Evidence gathering (per sub-domain)

Status: pending
Dependencies: Phase 1

<!-- One task per sub-domain. Each task collects + grades evidence
     and writes its own notes file under research-notes/. Every claim
     must carry a citation from source-map.md. -->

- [ ] Research <sub-domain A> -> `research-notes/<a>.md` [Agent: <agent-id>]
- [ ] Research <sub-domain B> -> `research-notes/<b>.md` [Agent: <agent-id>]
- [ ] Research <sub-domain C> -> `research-notes/<c>.md` [Agent: <agent-id>]

Each research-notes/*.md must contain:
  - A claim-by-claim list with inline citations (`[Source N, p. ...]`).
  - The grading per claim (strong/moderate/weak/contested/unsafe).
  - Any contradiction with another claim already in the map.
  - A "gaps" section naming what could not be verified.

Outputs: `research-notes/*.md`, `claim-evidence-table.md` (running)

### Phase 3: Synthesis

Status: pending
Dependencies: Phase 2

- [ ] Build the integrated `claim-evidence-table.md` -- every claim that
      will appear in the final report mapped to its supporting sources
      (and any opposing ones). [Agent: <agent-id>]
- [ ] Draft the final report (`report.md`). Every substantive claim in
      the prose carries an inline citation pointing into the
      claim-evidence-table. [Agent: <agent-id>]
- [ ] Build `references.md` -- the canonical reference list in the
      operator-specified citation style (default APA). One entry per
      source, alphabetised. [Agent: <agent-id>]

Outputs: `report.md`, `claim-evidence-table.md`, `references.md`

### Phase 4: Validation (mandatory)

Status: pending
Dependencies: Phase 3

<!-- Validation is delegated to a fresh agent that has not seen the
     earlier phases' context, so the checks are independent. -->

- [ ] **Citation audit.** Walk every inline citation in `report.md`;
      confirm it resolves to a row in `claim-evidence-table.md` AND a
      row in `references.md`. Flag any unattributed claims. [Agent: <agent-id>]
- [ ] **Source coverage audit.** Confirm every entry in `source-map.md`
      is either cited at least once in the report or explicitly marked
      "not used (reason: ...)" in `references.md`. No silent drops. [Agent: <agent-id>]
- [ ] **Contradiction audit.** Walk `claim-evidence-table.md` for rows
      where sources disagree; confirm the report either resolves or
      explicitly flags the contradiction. [Agent: <agent-id>]
- [ ] **Evidence-grade audit.** Confirm every "strong" grade has at
      least two independent corroborating sources; every "contested"
      grade is named as such in the prose; no "weak / unsafe" claim is
      presented as fact. [Agent: <agent-id>]
- [ ] **References format audit.** Spot-check 5 random entries against
      the operator-specified citation style for shape + URL liveness. [Agent: <agent-id>]
- [ ] Produce `verification-audit.md` documenting each check above:
      what was verified, what was found, what was fixed. [Agent: <agent-id>]

Outputs: `verification-audit.md` (the proof); fixes to `report.md` and
`references.md` as needed.

## Operator Decisions

<!-- Newest first. Append-only. -->

None.

## Decisions

<!-- Newest first. Append-only. -->

- Plan structure: research template (planner).
- Sub-domains: <list>.
- Citation style: <APA / numeric / inline link> (default APA).
- Grading rubric: see `grading.md`.

## Risks & Open Questions

<!-- Strikethrough resolved items. -->

- Source availability for <sub-domain X>: confirm before Phase 2.
- Operator preference on citation style (APA / numeric / inline link)?
