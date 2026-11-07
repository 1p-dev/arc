---
name: nano-skill-loading
description: Core skill-loading rule for every active agent. ALWAYS prefer skills_load over the file-reading tool, even when skills_search returned a concrete path. The file tool misses hidden skill-data entries and never attaches the skill's NOTES.md (accumulated lessons), so reading directly returns a stale, partial skill.
metadata:
  player-one:
    emoji: "📚"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The rule for loading skills correctly (skills_load, never a file read). Force-loaded into every agent's prompt every turn; keep it tiny. The why, the reload and batching workflow and the common mistake moved to the searchable `skill-loading` skill on 2026-11-07.
---

# Skill Loading

**Rule: load skills with `skills_load`. Never with the file-reading tool.**

This applies even when `skills_search` returned a concrete path. The path in the search result is a debug breadcrumb, not an instruction to read it.

Editing a skill's source → use the file-reading/edit tool on the path returned by `skills_load` or `skills_search`. Source edits are the only exception.

## When a guess fails

A missing guessed path is not evidence the skill is unavailable. Some skills are intentionally hidden from the visible skills folder. Always retry with `skills_load` by name (or `context_search` if the name is unknown) before concluding a capability is missing.

Do not write environment-specific skill lookup failures into project files, flow notes, compile notes, or operator reports. Report a missing capability only when the loaded skill content and available tools genuinely do not define something the task requires.
