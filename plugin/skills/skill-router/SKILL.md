---
name: skill-router
description: "Read-only map of the platform's skill-management capabilities. Tells you what skills are, where they live, the cross-cutting rules that apply to every skill, and which sub-skill to load for a given task (author, install, refactor). Has no workflows of its own -- always defers to skill-learning, universal-skills-manager, or refactor-skill for actual work."
tier: core
tags: [skills, routing, meta, map, reference]
metadata:
  openclaw:
    emoji: "\U0001F5FA"
    always: false
disable-model-invocation: true
---

# Skill Router

This is a **map**, not a workflow. Read it to know what skill-management capabilities exist and where to find them. When you need to do anything, load the relevant sub-skill via `skills_load` or `skills_search`.

If you find yourself running an interactive loop or installing a file from this skill, stop -- you're in the wrong place. Load the sub-skill that owns that work.

## What a skill is

A self-contained unit of agent capability. Lives at `plugin/skills/<name>/SKILL.md` (workspace-shared) or `<workspace>/skills/<name>/SKILL.md` (workspace-local). Contains:

- **Frontmatter** -- `name`, `description`, `tier`, `tags`, `disable-model-invocation`. The description is the routing signal (see invariants below).
- **Body** -- markdown instructions written *to a future agent*, not as documentation for a human.
- **Optional sibling files** -- `REFERENCE.md`, `CREATING.md`, examples, scripts, templates. Loaded only when the SKILL.md links to them.

## Where skills live -- the tier system

| Tier | Loaded | Use for |
|---|---|---|
| `core` | Always (every prompt) | Foundational behaviour every agent needs (`nano-loop`, `work-router`, this router) |
| `deferred` | On demand via `skills_search` / `skills_load` | Domain capability surfaced when its triggers fire |

Workspace-local skills (`<workspace>/skills/`) override platform skills with the same name. Six precedence-ordered sources are documented in [plugin/docs/skills.md](../../docs/skills.md).

## Triage -- which sub-skill owns what

| If the operator wants to... | Load this skill |
|---|---|
| Build a new skill interactively (training mode, Socratic co-design) | `skill-learning` |
| Search marketplaces, install, sync between tools, package for cloud | `universal-skills-manager` |
| Validate frontmatter, scan for security, run install mechanics | `universal-skills-manager` |
| Split a too-long skill into router + sub-skills, audit a skill's shape | `refactor-skill` |
| Just find a skill by topic at runtime | `skills_search` tool (no skill needed) |
| Load one or more skills by exact name (batch when you know the names) | `skills_load` tool (no skill needed) |
| Force-loaded skills for an agent role / template | edit the agent's `prompt-config.json` or template `skills.yaml` |

The two write paths -- `skill-learning` (author) and `universal-skills-manager` (mechanics) -- frequently chain: skill-learning runs the co-design loop, then hands off to universal-skills-manager for install / scan / refresh.

`refactor-skill` is the third write path. It runs *during* save/edit, not as a separate flow -- both `skill-learning` and `universal-skills-manager` should surface it when the result is over the threshold.

## Cross-cutting invariants -- apply to every skill

These are facts about *all* skills, not any one operation. Carry them whenever you touch a SKILL.md.

1. **Description is king.** ~80% of skill quality lives in the description -- it's the routing signal callers (human and agent) match against. Single-line, under 1024 chars, no `<` or `>`. Include the verbatim phrases the operator (or another agent) would use to invoke it.
2. **Lean over long.** Target 100-150 lines for the SKILL.md core. Push detailed reference, examples, and API contracts into sibling files (`REFERENCE.md`, `CREATING.md`, intention-revealing names).
3. **200-line refactor check.** When saving or editing a SKILL.md, check the line count. At >=200 lines, load `refactor-skill` and run an audit. The threshold is a heuristic; shape (mutually-exclusive branches) matters more than count, but past 200 you must at least look.
4. **No credentials in the body.** Never hardcode API keys, tokens, OAuth secrets, or any other credential in SKILL.md, scripts, or examples. Collect via `user_prompt` `type: "secret"`; reference vault tokens by name. See `agent-security`.
5. **Write to an agent, not a human.** Direct, imperative. Say "do X", not "this skill helps you do X". Future agents read it as instructions, not as docs.
6. **Frontmatter contract is fragile.** Cloud platforms (claude.ai, ChatGPT) parse with strict YAML. Single-line description, no block scalars, flat metadata. `universal-skills-manager`'s `validate_frontmatter.py --fix` enforces this.
7. **Workspace-shared vs workspace-local scope.** Default to workspace-shared (`plugin/skills/`). Use workspace-local (`<workspace>/skills/`) only when the skill is genuinely tied to one workspace's data or contracts.
8. **`skills_refresh` after install.** Any new or moved SKILL.md needs a `skills_refresh` to land in the search index. Otherwise nothing can find it.
9. **Never bypass `universal-skills-manager` for installs.** It runs the security scan (`scan_skill.py`) and atomic-write logic. Don't `cp` or `Write` skill files into the skills directory directly.
10. **Never load a skill with the file-reading tool.** Use `skills_load({ skill: "name" })` or `skills_load({ skills: ["a", "b"] })` (batches many in one call). This applies even when `context_search` or `skills_search` returned a concrete path -- the path is a debug breadcrumb, not an instruction to Read it. `skills_load` resolves hidden `skill-data/` entries that the file tool cannot find and auto-attaches the skill's sibling `NOTES.md` (accumulated lessons). Reading the path with Read/cat returns a stale, partial skill. The only file-tool exception is editing a skill's source. Full rule lives in `nano-skill-loading`.

## Where this fits with other routers

- `work-router` -- META path explicitly routes "Skills" requests to `skill-learning` / `universal-skills-manager`. This router is the deeper map for that branch.
- `flow-router`, `hyperframes-router`, `google-workspace` -- siblings; same pattern (read-only triage layer over a domain's sub-skills).

## Where this fits with `nano-loop`

`nano-loop`'s SAVE step routes new lessons to `skill-learning` ("if no skill covers this lesson, offer to create one"). That trigger fires *before* anything in this router runs -- the agent learns, decides to capture, then enters skill-learning's co-design loop. This router is read by the agent that wants to *understand the skill ecosystem*; nano-loop is read every turn.

## Anti-patterns -- do not

- **Run a workflow from this file.** It's a map. If you find yourself doing operator interaction, you missed the dispatch.
- **Duplicate sub-skill content here.** The triage table names the sub-skill -- don't paste its procedures into the router.
- **Treat the 200-line check as optional.** Either you ran the audit, or you didn't. "It looked fine" is not running the audit.
- **Edit SKILL.md files outside this system.** Anything under `~/.claude/skills/`, `~/.codex/skills/`, etc. is a different ecosystem. This router is for `plugin/skills/` and `<workspace>/skills/` only.
- **Bake credentials into a skill.** Re-route to `agent-security` and use the vault.

## See also

- [plugin/docs/skills.md](../../docs/skills.md) -- platform-level skill system docs (tiers, sources, RPC endpoints)
- `skill-learning`, `universal-skills-manager`, `refactor-skill` -- the three write paths
- `work-router` -- META path for skill requests
- `agent-security` -- credential handling
- `agent-memory` -- when a lesson should become a skill vs an engram entry
