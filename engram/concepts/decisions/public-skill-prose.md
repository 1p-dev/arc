---
created: 2026-05-20
updated: 2026-05-20
---
# Public Skill Prose

Skill files under `plugin/skills/` are public product documentation and procedure. They must not depend on internal sessions, Engram entries, or incident archaeology.

## Rule

Skill prose should be imperative and generic:

- Say what to do.
- Give a short generic reason.
- Use neutral examples when useful.

Skill prose must not reference internal chat session IDs, Engram inbox paths, private failure dates, or named live-flow incidents as authority. Those belong in Engram events and concepts. Public skills are the manual.

## Applies To

- Skill `SKILL.md` files
- Skill frontmatter descriptions
- Compiler templates and comments shipped to other installs
- Acceptance review checklists
- Any `disable-model-invocation: true` skill, because agents read those as procedural authority

## History

- 2026-05-20: User feedback made the rule explicit after compile skills referenced internal sessions and Engram incident notes.
