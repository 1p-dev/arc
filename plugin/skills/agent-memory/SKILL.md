---
name: agent-memory
description: Full save-side filing overview for agents with writable memory. Load when nano-saving-memory points here to route durable knowledge to a primary Memory Space, another writable Memory Space, a skill note, or AGENTS.md, using save_memory for discovery and guarded Workspace tools for memory files.
metadata:
  openclaw:
    emoji: "\U0001F9E0"
    always: false
disable-model-invocation: true
---

# Saving memory

`nano-loop` decides **when** to save. `nano-saving-memory` gives the quick routing rule. This skill covers the filing details.

Use `context_search` to recall memory. Load `easy-memory-search` only when you need the wider search and memory architecture. For a guided, multi-turn session that fills a Memory Space from interviews, pasted material or file drops, load `memory-building`.

## Choose the destination

Save where the future recall cue lives:

- **An always-on rule** that must affect every turn belongs in your own `AGENTS.md`. Keep it lean and remove stale rules whenever you edit it.
- **A lesson about a tool, skill or flow** belongs in that skill. Edit a project-owned skill when its body needs correction; use a skill note for a small lesson that should surface on future `skills_load` calls.
- **Project-specific knowledge** belongs in the current project's writable Memory Space when one exists. Prefer it to your primary Memory Space so the knowledge stays with the project.
- **Personal, cross-project or role-specific knowledge** belongs in your own primary Memory Space. A coder keeps reusable coding context, a travel agent keeps travel context, and the main agent keeps broad operator context. Use another Memory Space only when its purpose and audience are the natural home.

Avoid duplicating one fact across destinations unless each copy serves a different recall cue.

## Quick primary-memory route

Your primary Memory Space's `READ.md` is supplied in your prompt. When the knowledge belongs there, the inbox path is clear, and you already have its current guarded Workspace target, create a dated inbox note with `workspace_write_file`. Use `workspace_edit_file` when updating an existing entry.

The inbox is the fast-capture default. File directly into a concept, event or other structured location only when the Memory Space's writer rules clearly allow it.

If the target, destination or filing rule is uncertain, use the guided route below.

## `save_memory` contract

`save_memory` has three useful forms:

- `save_memory({})` lists the Memory Spaces you can write to, labels how each one is available, and puts current-project Spaces first. When only one is writable, it returns that Space's full guide instead.
- `save_memory({ target_slug: "<slug>" })` checks access and returns the selected Space's exact guarded Workspace target, `READ.md`, `WRITE.md`, and any writer-protocol skill. It does not write a memory file.
- `save_memory({ skill: "<name>", lesson: "<clear lesson>" })` writes a skill note immediately. Project-owned skills stay in their project bundle; other skills default to shared notes and may use `scope: "agent"` for a private lesson.

A bare `save_memory({ lesson: "..." })` has no destination and is refused.

Use discovery when the operator has not named a Memory Space and you do not already know the correct target. If the operator names one, request its guide directly. If access is denied, tell the operator rather than routing around the boundary.

## File through a Memory Space guide

When `save_memory` returns a guide:

1. Load the writer-protocol skill if the guide names one, then apply the local `WRITE.md` overrides.
2. Read `READ.md` for the layout and `WRITE.md` for filing, naming and update rules.
3. Use the exact `workspaceId` and `basePath` returned by the guide. Replace only the path placeholder with the destination selected from the rules.
4. Use `workspace_write_file` to create an entry or `workspace_edit_file` to update one. Do not use an unscoped raw file tool for Memory Space content.

For a public Memory Space, remove credentials, personal data, internal infrastructure, security details and unreleased information before writing.

Memory files become available to `context_search` after Fold indexes them. Skill notes surface on the next applicable `skills_load`.

## Evolve a Memory Space when needed

When the current contract no longer describes how the Space should work and you are sure of the change:

- Update `WRITE.md` for filing, naming, voice or deduplication rules.
- Update `READ.md` for structure, categories or consumer guidance.
- Update `README.md` for purpose, audience, ownership or lifecycle.
- Use `memory_system_update_access` for read, write and search access. Do not hand-edit `system/access.json`.

Record a dated line in `system/changelog.md` when changing a contract file. Do not restructure existing content as a side effect of clarifying the contract. If you are unsure, capture the knowledge in the inbox and leave the structural decision for the owner.

Never claim to have remembered something until a file, skill note or always-on rule was actually written.
