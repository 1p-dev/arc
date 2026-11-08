---
name: skill-router
description: "Entry point for the skills system: make, create, write, build, edit, author, capture, find, search, install, import, refactor or split a skill, and configure skill discovery. Names the child skill that owns the task."
tier: core
tags: [skills, routing, map, overview, create, author, write, edit, first-principles, marketplace, import, install, refactor, split, configure, capture, learn]
metadata:
  player-one:
    emoji: "\U0001F5FA"
    always: false
    summary: "Router for working on skills themselves: create or write a new skill, turn a repeatable process into one, edit, refactor or split a too-long skill, find, import or install one from a marketplace (SkillsMP, SkillHub, ClawHub), synthesize a craft knowledge pack (PEK), the rules for writing skills, and enabling, disabling or configuring skill discovery. Maps the request to the child skill that owns it (skill-learning, skill-marketplace, synthesise-peks, skill-refactor, skill-first-principles, config-skills). Not for loading a skill to do other work."
disable-model-invocation: true
---

# Skill Router — how the skills system works

A thin orientation map and the single search entry for skill work. The sub-skills below are **children of this router** (search surfaces only this map), so load this first, then load the one it names with `skills_load`.

## How it works, briefly

- **Progressive disclosure:** skills are loaded when needed to save on tokens. Router skills like this one point to other skills, and provide an overview of the capabilities.
- A **skill** is stored experience -- the particular way *we* do a thing here (code, writing, a business process, a personal preference, a third-party system). It is a `SKILL.md` with frontmatter (the `description` is the routing signal) and instructions written to a future agent.
- **Finding one to use:** `context_search` (your default first search) indexes every skill an agent can *use*. The skill-management skills below are children of this router, so search routes you here; load them by name.
- **Loading:** always `skills_load` by name, never the file-reading tool. Full rule in `skill-loading`.
- **Where they apply:** project skills serve every agent working in that project; workspace skills serve one agent; shared custom skills serve the whole instance; bundled skills ship with the platform. For ordinary agents, a same-named project skill wins over workspace, role, shared and bundled versions. A sub-project also finds and loads its parent projects' skills (the nearest project wins a name), but only its own are ever always-loaded or hinted. Protected runtime skills cannot be shadowed.
- **How they surface:** force-loaded skills put their body in the base prompt; hinted skills expose routing metadata; searchable skills appear in search; routed `skill-data` entries load only by exact name. Progressive disclosure is the default. Do not force-load a library just to make it available.
- **Project changes:** moving a chat changes its base prompt and skill scope. Session-pinned skills are cleared and the transcript receives a system notice. Re-check task-specific skills after a move instead of relying on a body loaded under the previous project.
- **The rules for writing one** live in `skill-first-principles`. This router holds none of them.

## Which skill owns what

| Task | Load |
|---|---|
| The rules -- how we write skills here | `skill-first-principles` |
| Create or author a skill (co-design with the operator, the mechanics, testing) | `skill-learning` |
| Capture a repeatable process (nano-loop already prompts this) | `skill-learning` |
| Find and import a skill from a marketplace (SkillsMP / SkillHub / ClawHub) | `skill-marketplace` |
| **Synthesise** a PEK (Process Experience Knowledge) — one skill, or a whole craft pack: seed from marketplaces, distil, interview, research the experts, synthesise | `synthesise-peks` |
| Split a too-long skill into router + subs, or audit its shape | `skill-refactor` |
| Enable/disable a skill, change discovery dirs or load limits | `config-skills` |
| Load skills correctly (and why the file tool is wrong) | `skill-loading` |

Pick the one that matches and load it. Each owns its own rules and steps -- this router does not repeat them.
