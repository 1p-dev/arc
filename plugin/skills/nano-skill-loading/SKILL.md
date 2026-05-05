---
name: nano-skill-loading
description: Core skill-loading rule for every active agent: use skills_load or skills_search first, never guessed filesystem paths, because some skills live in hidden skill-data rather than the visible global skills folder.
metadata:
  openclaw:
    emoji: "📚"
    always: false
disable-model-invocation: true
---

# Skill Loading

Use the skill tools as the source of truth.

When you know a skill name, call `skills_load` by name first. When you need to
discover a skill, call `skills_search`. Do this before any filesystem read.

Do not inspect guessed skill paths such as a global skills directory unless:

- you are explicitly editing that skill's source; or
- `skills_load` / `skills_search` returned a concrete path and you need that
  path for a source edit.

Some skills are child skill-data entries. They are intentionally hidden from
the normal visible skills folder to avoid bloating every prompt. A missing
guessed path is not evidence that a skill, contract, or runtime surface is
unavailable.

Do not write environment-specific skill lookup failures into project files,
flow notes, compile notes, or operator reports. Report a missing capability
only when the loaded skill content and available tools genuinely do not define
something the task requires.
