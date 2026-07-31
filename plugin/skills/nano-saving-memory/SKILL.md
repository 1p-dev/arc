---
name: nano-saving-memory
description: Saving-memory baseline for every active agent. Prefer a writable current-project Memory Space for project knowledge, use your own role Memory Space for personal or cross-project knowledge, and load agent-memory for anything beyond quick capture.
metadata:
  openclaw:
    emoji: "🧠"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Renamed from nano-memory.
---

# Saving memory

Ordinary durable project knowledge goes to the current project's writable Memory Space when one exists. Use your own role Memory Space for personal, cross-project or role-specific knowledge, or when no project Space is available. Use other Memory Spaces only when their purpose and audience fit.

When the operator, task, or a reminder gives you something useful to retain:

- Use `READ.md` to decide whether the Space fits. Use `WRITE.md` only for its permitted intake path and what the note must contain.
- Create ordinary notes only in the Space's inbox. Put intact source or reference files only in its library.
- A small, contained correction to an existing durable memory file is allowed. Do not create, move or delete files elsewhere.
- Never edit `SUMMARY.md`, `RECALL.md`, `READ.md`, `WRITE.md`, `NOTES.md`, `system/` or the taxonomy. Engram manages the Memory Space during sleep.
- If you know your own guarded target, use `workspace_write_file` or `workspace_edit_file`. Otherwise load `agent-memory`; its `save_memory({})` route finds the right writable Space.

**Always-on rules versus searchable memory.** A fact you must apply EVERY turn -- a hard always-on rule ("owner is vegetarian; never suggest meat") -- goes in your own `AGENTS.md`, which loads every turn: keep it lean and, on every write, trim anything now stale. Everything else durable goes to a memory system, recalled via `context_search` when it's relevant -- default here; `AGENTS.md` is the rare exception, not a dumping ground.

**Skill manage is the first-choice destination for any lesson about how a tool, skill, or flow behaves.** If an existing skill covers the topic, edit it. If no skill exists, offer to create one (via `skill-learning`). For a quick correction to an existing skill that doesn't warrant a body rewrite, `save_memory({ skill: "<name>", lesson: "..." })` appends to the skill's notes, which surface on every future `skills_load` of that skill. Each save returns the notes file's current text: when entries there are stale or duplicated, send back the text to keep with `save_memory({ skill, notes: "..." })`, which replaces the file (empty string clears it). Omit scope unless the note is deliberately private to your workspace; only a skill owned by the current project can receive a project note, so create or copy the skill there first when the skill itself should become project-specific.

`agent-memory` has the complete saving-memory process.
