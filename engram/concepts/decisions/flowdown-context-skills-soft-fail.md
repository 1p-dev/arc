---
created: 2026-04-11
updated: 2026-04-11
---

# Flowdown context skills: soft-fail, not strict

**Decision (2026-04-11, Flowdown spec v1.3):** `> Skills:` step-level advisories are an **unenforced** list. The linter parses them into `FlowStep.contextSkills: string[]` but has no rules checking them, and the runtime `flowdown_check_capabilities` tool excludes them from the readiness check. If a skill is genuinely required for a step to function, the author uses `**RUN SKILL:**` -- which IS enforced by C2 (must be in `## Requires`) and by the runtime check.

## The debate

Initial proposal: strict per-step skill declaration with two new rules:
- **C6** -- every step's `**Skills:**` entries must appear in `## Requires`
- **C7** -- LLM verifies the skills match the step's needs

The user pushed back: *"what happens if a skill changes or something, can it handle that? should we be this strict? maybe just the hint is better..."*

## Why strict enforcement was wrong

Failure modes if we enforced context skills:

1. **Skill renamed** (`email-templates` -> `email-composition`) breaks every flow that referenced it.
2. **Skill split** (`client-tone-guide` -> `formal-tone` + `casual-tone`) breaks every flow.
3. **Skill merged** (two skills become one) makes flows reference a phantom skill.
4. **Skill reorganised** under a new tag/category breaks flows.

Each of these would force a migration tax every time the skill library evolves. Worse, authors would learn to over-declare defensively ("just in case") and the advisory signal would become noise.

## The key insight

**Context skills are not runtime requirements.** They are style and knowledge hints -- the kind of thing that makes output better but doesn't stop the flow from running. A missing context skill is a quality hit, not a correctness failure. An agent can execute the step without `email-templates` loaded; the email will just be less polished.

By contrast, `**RUN SKILL: send-email**` IS a runtime requirement. If that skill is missing, the step cannot execute. That's correctness, and the linter + runtime check enforce it strictly (C2 in Pass 1, plus the capability check at runtime).

## Resolution: three-tier action taxonomy

| Construct | Purpose | Strict? | Enforced by |
|-----------|---------|---------|-------------|
| `> Hint: ...` | Free-text tribal knowledge | No | Nothing |
| `> Skills: \`a\`, \`b\`` | Knowledge to load into context | No (soft-fail) | Nothing |
| `**RUN SKILL:** X` | Invoke a skill as an action | Yes | C2 (lint) + runtime check |

The agent executor is expected to **load what it can, log what it can't, and continue**. Missing context skills should produce observability signal, not hard failures.

## Implementation consequences

- Parser in `flowdown/lib/parser.ts` reads `> Skills:` into `FlowStep.contextSkills` (comma-separated, backticks stripped).
- No pass1/pass2 rule references `contextSkills`.
- `checkCapabilities(flow, availableIds)` in `flowdown/lib/capabilities.ts` iterates `flow.steps` but deliberately skips `step.contextSkills`.
- Plugin tool `flowdown_check_capabilities` inherits this -- the `ready` boolean is not affected by missing context skills.

## Related

- [Flowdown project](../projects/flowdown.md) -- spec v1.3 overview
- [Flowdown linter](../tools/flowdown-linter.md) -- rule set including C1-C5 + Q1
- [flowdown_check_capabilities](../tools/flowdown-check-capabilities.md) -- runtime readiness check
