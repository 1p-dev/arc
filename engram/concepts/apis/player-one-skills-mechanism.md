---
created: 2026-03-02
updated: 2026-09-06
---

# Player One Skills Mechanism

How Player One presents skills to agents and how agents decide to use them.

## Injection model

Player One does NOT inject skill content inline into the system prompt. Instead,
`buildSkillsSection()` in `runtime/src/agents/system-prompt.ts` injects a
compact XML list of skill names, descriptions, and file paths. The historical
diagnosis remains in this concept; the current implementation guide is
[`docs/technical/runtime/skills.md`](../../../docs/technical/runtime/skills.md).

The system prompt instruction reads:

```
## Skills (mandatory)
Before replying: scan <available_skills> <description> entries.
- If exactly one skill clearly applies: read its SKILL.md at <location> with `read`, then follow it.
- If multiple could apply: choose the most specific one, then read/follow it.
- If none clearly apply: do not read any SKILL.md.
Constraints: never read more than one skill up front; only read after selecting.
```

## Key implication

The agent must **actively decide** to read a skill file. If the skill description does not clearly match the user's request, the agent skips all skills and answers inline. This means:

1. Skill descriptions must be written as clear triggers, not passive explanations
2. For mandatory skills (e.g. `job-triage`), a `prependContext` nudge in `before_prompt_build` may be necessary to ensure the agent reads the skill
3. The `"always": true` metadata on skills only controls load-time eligibility (whether the skill appears in the list at all), not inline injection

## Practical pattern for mandatory skills

When a skill must always be consulted (like triage routing), two reinforcements are needed:

1. **Skill description** phrased as mandatory: "MANDATORY for every task or work request" (not "Decides whether a request needs...")
2. **`prependContext` hook** on first turn: explicit instruction to read and follow the skill before responding

Without both, the agent may decide the skill does not apply and answer directly.

## Description and hint discipline

A searchable skill description is only retrieval vocabulary plus the decision
information an agent needs before loading it. Procedures and body summaries
belong in `SKILL.md`; retrieval synonyms belong in non-rendered tags. Repeating
a term does not improve the stem-set matcher, while unrelated words can crowd
the right skill out of its small result set. A hinted skill must not also be
force-loaded: it costs prompt tokens without adding a decision boundary.

## History

- 2026-03-02: Documented after diagnosing why agents ignored the triage skill despite it being listed
