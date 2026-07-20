---
name: nano-saving-memory
description: Saving-memory baseline for every active agent. Your own role Memory Space is the usual home for durable work context; use its inbox for quick notes, and load agent-memory for anything beyond that.
metadata:
  openclaw:
    emoji: "🧠"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): Renamed from nano-memory.
---

# Saving memory

Your own role Memory Space is the default home for durable knowledge from your work (based on your role). Other Memory Spaces may exist, but use them only when the information belongs there and you have access.

When the operator, task, or a reminder gives you something useful to retain:

- Write a dated inbox note in your own Memory Space when it belongs there and you know its current Workspace target.
- Use `workspace_write_file` to create a memory entry and `workspace_edit_file` to update one.
- Load `agent-memory` before filing elsewhere, changing a Memory Space, or when the destination is not obvious.

**Always-on rules versus searchable memory.** A fact you must apply EVERY turn -- a hard always-on rule ("owner is vegetarian; never suggest meat") -- goes in your own `AGENTS.md`, which loads every turn: keep it lean and, on every write, trim anything now stale. Everything else durable goes to a memory system, recalled via `context_search` when it's relevant -- default here; `AGENTS.md` is the rare exception, not a dumping ground.

**Skill manage is the first-choice destination for any lesson about how a tool, skill, or flow behaves.** If an existing skill covers the topic, edit it. If no skill exists, offer to create one (via `skill-learning`). For a quick correction to an existing skill that doesn't warrant a body rewrite, `save_memory({ skill: "<name>", lesson: "..." })` appends to the skill's notes, which surface on every future `skills_load` of that skill.

`agent-memory` has the complete filing protocol.
