---
name: skill-marketplace
parent: skill-router
description: "Find and import existing skills from the public marketplaces (SkillsMP, SkillHub, ClawHub) into the current agent workspace, with a security scan and a first-principles review before anything lands. Activate when the user says: find a skill, search for skills, search the marketplace, browse skills, install a skill, import a skill, is there a skill for X, add a skill from the web. To author a skill from scratch, use skill-learning, not this."
compatibility: "Requires python3, curl, and network access to skillsmp.com, skills.palebluedot.live, and clawhub.ai"
tier: deferred
tags: [skills, install, search, create, build, test, validate, registry, manage, capabilities, plugins]
metadata:
  {"openclaw": {"emoji": "🧩"}, "requires-bins": "python3, curl"}
disable-model-invocation: true
---

# Skill Marketplace

Find and import skills from the public marketplaces into the current agent workspace. This file points you to the right place; the procedures live in the sibling files. For *authoring* a skill (not importing one), the entry is `skill-router` → `skill-learning` + `skill-first-principles`.

Every skill installs into the **current agent workspace's `skills/` directory** and nowhere else. Never write to the global `~/.openclaw/skills/`.

## Authoring a skill (not importing)

This skill imports *existing* skills. To write one from scratch, that is `skill-learning` (the entry is `skill-router` → `skill-learning`, which loads `skill-first-principles` for the rules and its CREATING.md for the mechanics).

## Decision tree

| The user wants to... | Go to |
|---|---|
| Find or search for a skill | [REFERENCE.md § Search](./REFERENCE.md#search) |
| Install a found skill | [REFERENCE.md § Install](./REFERENCE.md#install) |
| Create or write a skill | `skill-learning` |
| Test or validate a skill | `skill-learning` |

## Install destination

Skills install into the **current agent workspace's `skills/` directory**: the `skills/` folder at the root of the workspace you are operating in (`./skills/{skill-name}/SKILL.md`).

To share an imported skill across every agent on the instance, install into the instance `custom-skills/` directory instead. Never install to the bundled `~/.openclaw/skills/`, which is reserved for system and plugin-bundled skills and is overwritten on every redeploy. If you cannot determine the workspace root with confidence, ask the operator rather than guessing a global path.

## Skill sources

| Source | Auth | Search type | Hosting |
|--------|------|-------------|---------|
| **SkillsMP** | API key (`$SKILLSMP_API_KEY`) | Keyword + AI semantic | GitHub |
| **SkillHub** | None | Keyword only | GitHub |
| **ClawHub** | None | Semantic (vector) | Direct (no GitHub) |

If no SkillsMP key is configured, default to SkillHub + ClawHub. Offer all available sources.

## Install mechanics, do not skip

- **Install through the script.** Use `scripts/install_skill.py` (atomic write + path containment) or the documented copy steps in REFERENCE.md. Don't `cp` or `Write` skill files straight into the skills directory.
- **Always scan.** Every install runs `scripts/scan_skill.py` (invisible chars, exfil, prompt injection). Review findings before proceeding.
- **Never overwrite silently.** If a skill already exists at the target, show the diff and ask.
- **Refresh after.** Call `skills_refresh` after any install or removal so the search index picks it up.

## Helper scripts

In `scripts/` within this skill's folder:

| Script | Purpose | Key flags |
|--------|---------|-----------|
| `install_skill.py` | Atomic install from a GitHub URL into the workspace `skills/` dir | `--url`, `--dest`, `--dry-run` |
| `scan_skill.py` | Security scan (invisible chars, exfil, injection) | path to skill folder |

`install_skill.py` and `scan_skill.py` are derived from the open-source [universal-skills-manager](https://github.com/jacob-bd/universal-skills-manager) project.

## Edge cases

- **ClawHub `/file` endpoint returns raw text**, not JSON. Save the response body directly.
- **SkillHub `id` field is not the file path.** Always fetch `/api/skills/{id}` for the real `skillPath` and `branch`.
- **SkillsMP API key prefix:** `sk_live_skillsmp_`. Reject anything else immediately.
- **Install destination is `<workspace>/skills/{name}/`**, the `skills/` folder in the agent's current workspace, not `~/.openclaw/skills/`.
- **Always include `User-Agent: Universal-Skills-Manager`** in curl requests. Cloudflare blocks bare requests.
