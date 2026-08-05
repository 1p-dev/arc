---
name: nano-skill-loading
description: Core skill-loading rule for every active agent. ALWAYS prefer skills_load over the file-reading tool, even when skills_search returned a concrete path. The file tool misses hidden skill-data entries and never attaches the skill's NOTES.md (accumulated lessons), so reading directly returns a stale, partial skill.
metadata:
  openclaw:
    emoji: "📚"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The rule for loading skills correctly (skills_load, never a file read). Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Skill Loading

**Rule: load skills with `skills_load`. Never with the file-reading tool.**

This applies even when `skills_search` returned a concrete path. The path in
the search result is a debug breadcrumb, not an instruction to read it.

## Why `skills_load` is the only correct tool

`skills_load` does two things the file-reading tool cannot:

1. **Resolves hidden skill-data entries.** Some skills live under
   `skill-data/` rather than the visible skills folder, so they would not
   normally appear in the prompt. The file-reading tool cannot find these
   without you guessing the right path; `skills_load` resolves them by name.
2. **Auto-attaches skill notes.** Accumulated lessons live in per-skill
   `NOTES.md` files at the applicable project, workspace and shared scopes;
   `skills_load` attaches the notes that belong to the resolved skill. The
   file-reading tool returns only the bare `SKILL.md` and silently drops
   the notes -- you operate on a stale skill and repeat past mistakes.

Reading a skill file directly is therefore not "the same as `skills_load`
minus a tool call". It is a strictly worse load that misses content.

## Workflow

- **After a project move:** reload any task-specific skill you still need so it resolves from the destination project.
- **Already loaded? Do not reload unless this chat moved projects.** Before calling `skills_load`, check
  whether the skill's content is already in your context — loaded earlier
  this session, force-loaded, or pinned with `persistent: true`. Re-loading
  re-emits the entire `SKILL.md` + `NOTES.md` for zero new information and
  burns a large number of tokens. Apart from a project move, only reload if
  you genuinely need a skill you have not yet loaded this session.
- Know the skill name(s) → `skills_load` by name. When you need more than
  one skill, batch them in a single call (`skills: ["a", "b"]`) instead of
  loading sequentially.
- Need to discover a skill → `context_search` (always attached; it covers
  skills), then `skills_load` by name on the result. `skills_search` is the
  narrower skills-only search and is no longer attached by default -- reach
  for it via `tools_load` when the unified search is too broad. Do not pass a
  returned path to the file-reading tool.
- Editing a skill's source → use the file-reading/edit tool on the path
  returned by `skills_load` or `skills_search`. Source edits are the only
  exception.

## Common mistake to avoid

A `skills_search` result containing a path like
`/home/.../.openclaw/skills/foo/SKILL.md` is **not** an invitation to read
that file. Call `skills_load({ skill: "foo" })` instead — or
`skills_load({ skills: ["foo", "bar"] })` if you need several at once.

## When a guess fails

A missing guessed path is not evidence the skill is unavailable. Some skills
are intentionally hidden from the visible skills folder. Always retry with
`skills_load` by name (or `context_search` if the name is unknown) before
concluding a capability is missing.

Do not write environment-specific skill lookup failures into project files,
flow notes, compile notes, or operator reports. Report a missing capability
only when the loaded skill content and available tools genuinely do not
define something the task requires.
