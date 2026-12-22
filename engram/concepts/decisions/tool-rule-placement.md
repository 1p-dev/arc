---
created: 2026-05-20
updated: 2026-06-20
---
# Tool Rule Placement

Put behavioural rules at the level that can actually enforce them.

## Rule

Stable invariants belong in tool descriptions or schemas. Contextual procedure belongs in skills.

A tool description is appropriate when every caller must follow the rule regardless of role, skill load, or task context. A skill is appropriate when the rule depends on a workflow, judgement call, or temporary operating mode.

Instance-facing skills must be written from the deployed instance's point of view: available tools, RPCs, runtime files, observable behaviour, and escalation boundaries. Development source paths and implementation symbols belong in developer docs, not in skills that run on instances.

## Engram Boundary

Engram records platform knowledge; it does not fix behaviour. Runtime guidance that must change what an agent does at the moment of acting belongs in a shipped skill or tool description. Engram should capture the rationale, final state, and debugging lesson for future developers.

## Anti-Pattern

Do not save speculative mistake memories. If the actual failure is not known, record the observation in the event trail or debug note, then wait for evidence before promoting it into a reusable rule.

## Related

- [[flowdown-compiler-hardening]]

## History

- 2026-05-20: Created for tool-description versus skill-procedure placement.
- 2026-06-16: Added instance-facing skill boundary.
- 2026-06-20: Added the Engram-records-not-fixes boundary.
