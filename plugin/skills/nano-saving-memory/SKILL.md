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

- Write a dated inbox note in your own Memory Space when it belongs there and you know its current Workspace target.
- Use `workspace_write_file` to create a memory entry and `workspace_edit_file` to update one.
- Load `agent-memory` before filing elsewhere, changing a Memory Space, or when the destination is not obvious. Its `save_memory({})` route identifies writable current-project Spaces.

**Always-on rules versus searchable memory.** A fact you must apply EVERY turn -- a hard always-on rule ("owner is vegetarian; never suggest meat") -- goes in your own `AGENTS.md`, which loads every turn: keep it lean and, on every write, trim anything now stale. Everything else durable goes to a memory system, recalled via `context_search` when it's relevant -- default here; `AGENTS.md` is the rare exception, not a dumping ground.

**Skill manage is the first-choice destination for any lesson about how a tool, skill, or flow behaves.** If an existing skill covers the topic, edit it. If no skill exists, offer to create one (via `skill-learning`). For a quick correction to an existing skill that doesn't warrant a body rewrite, `save_memory({ skill: "<name>", lesson: "..." })` appends to the skill's notes, which surface on every future `skills_load` of that skill.

`agent-memory` has the complete filing protocol.
