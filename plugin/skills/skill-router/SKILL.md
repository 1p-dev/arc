---
name: skill-router
description: "The map and single search entry for everything to do with skills: how skills work, where they live, and which sub-skill to load for any skill task. Covers the rules of writing skills (first principles), creating or authoring a skill with the operator (mechanics, research, testing), finding and importing a skill from a marketplace, refactoring or splitting a long skill, and configuring skill discovery. Activate when the user says: make a skill, create a skill, write a skill, build a skill, edit a skill, author a skill, capture this as a skill, how do I write a skill, find a skill, search for skills, install a skill, import a skill, refactor a skill, split a skill, the skills system. Load this first; it names the child sub-skill to load next."
tier: core
tags: [skills, routing, map, overview, create, author, write, edit, first-principles, marketplace, import, install, refactor, split, configure, capture, learn]
metadata:
  openclaw:
    emoji: "\U0001F5FA"
    always: false
disable-model-invocation: true
---

# Skill Router — how the skills system works

A thin orientation map and the single search entry for skill work. The sub-skills below are **children of this router** (search surfaces only this map), so load this first, then load the one it names with `skills_load`.

## How it works, briefly

- **Progressive disclosure:** skills are loaded when needed to save on tokens. Router skills like this one point to other skills, and provide an overview of the capabilities.
- A **skill** is stored experience -- the particular way *we* do a thing here (code, writing, a business process, a personal preference, a third-party system). It is a `SKILL.md` with frontmatter (the `description` is the routing signal) and instructions written to a future agent.
- **Finding one to use:** `context_search` (your default first search) indexes every skill an agent can *use*. The skill-management skills below are children of this router, so search routes you here; load them by name.
- **Loading:** always `skills_load` by name, never the file-reading tool. Full rule in `nano-skill-loading`.
- **Where they live:** `plugin/skills/<name>/` (platform), `<workspace>/skills/<name>/` (workspace-local, overrides a platform skill of the same name), and the instance's `custom-skills/` directory for skills this instance's agents create and share -- kept out of the bundled set so a redeploy never clears them.
- **BASE prompt injection** Some skills are loaded into your and other agents base prompts. Usually nano- skills.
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
| Load skills correctly (and why the file tool is wrong) | `nano-skill-loading` |

Pick the one that matches and load it. Each owns its own rules and steps -- this router does not repeat them.
