---
name: skill-loading
description: "How to load skills with `skills_load`: why it beats reading the SKILL.md file (hidden skill-data entries, attached NOTES.md), when not to reload, batching several skills in one call, finding a skill whose name you do not know, and the path-in-a-search-result mistake."
tags: [skills, skills_load, load, reload, batch, notes, skill-data, discovery, path]
metadata:
  player-one:
    emoji: "📚"
    always: false
    summary: "How to load a skill correctly with `skills_load`: why reading the SKILL.md with the file tool misses hidden skill-data skills and the skill's NOTES.md lessons, when to reload (after a project move) and when not to, loading several skills in one call, finding a skill whose name you do not know, and never opening a path a skill search returned. For an agent about to load, reload or file-read a skill."
disable-model-invocation: true
---

# Skill loading

Moved from the base prompt (nano-skill-loading) on 2026-11-07.

## Why `skills_load` is the only correct tool

`skills_load` does two things the file-reading tool cannot:

1. **Resolves hidden skill-data entries.** Some skills live under `skill-data/` rather than the visible skills folder, so they would not normally appear in the prompt. The file-reading tool cannot find these without you guessing the right path; `skills_load` resolves them by name.
2. **Auto-attaches skill notes.** Accumulated lessons live in per-skill `NOTES.md` files at the applicable project, workspace and shared scopes; `skills_load` attaches the notes that belong to the resolved skill. The file-reading tool returns only the bare `SKILL.md` and silently drops the notes -- you operate on a stale skill and repeat past mistakes.

Reading a skill file directly is therefore not "the same as `skills_load` minus a tool call". It is a strictly worse load that misses content.

## Workflow

- **After a project move:** reload any task-specific skill you still need so it resolves from the destination project.
- **Already loaded? Do not reload unless this chat moved projects.** Before calling `skills_load`, check whether the skill's content is already in your context — loaded earlier this session, force-loaded, or pinned with `persistent: true`. Re-loading re-emits the entire `SKILL.md` + `NOTES.md` for zero new information and burns a large number of tokens. Apart from a project move, only reload if you genuinely need a skill you have not yet loaded this session.
- Know the skill name(s) → `skills_load` by name. When you need more than one skill, batch them in a single call (`skills: ["a", "b"]`) instead of loading sequentially.
- Need to discover a skill → `context_search` (always attached; it covers skills), then `skills_load` by name on the result. `skills_search` is the narrower skills-only search and is no longer attached by default -- reach for it via `tools_load` when the unified search is too broad. Do not pass a returned path to the file-reading tool.

## Common mistake to avoid

A `skills_search` result containing a path like `/home/.../.1p/skills/foo/SKILL.md` is **not** an invitation to read that file. Call `skills_load({ skill: "foo" })` instead — or `skills_load({ skills: ["foo", "bar"] })` if you need several at once.
