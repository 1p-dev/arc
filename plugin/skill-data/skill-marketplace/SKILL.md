---
name: skill-marketplace
parent: skill-router
description: "Find and import existing skills from the public marketplaces (SkillsMP, SkillHub, ClawHub) into the active project, current agent workspace or shared instance library, with a security scan and a first-principles review before anything lands. Activate when the user says: find a skill, search for skills, search the marketplace, browse skills, install a skill, import a skill, is there a skill for X, add a skill from the web. To author a skill from scratch, use skill-learning, not this."
compatibility: "Requires python3, curl, and network access to skillsmp.com, skills.palebluedot.live, and clawhub.ai"
tier: deferred
tags: [skills, install, search, create, build, test, validate, registry, manage, capabilities, plugins]
metadata:
  {"openclaw": {"emoji": "🧩"}, "requires-bins": "python3, curl"}
disable-model-invocation: true
---

# Skill Marketplace

Find and import skills from public marketplaces into a deliberately chosen scope. This file points you to the right place; the procedures live in the sibling files. For *authoring* a skill rather than importing one, use `skill-router` → `skill-learning` + `skill-first-principles`.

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

Choose scope with the operator before writing:

- **Active project:** use `project_skills_admin` with the complete scanned bundle. The tool owns the project path and lifecycle; never construct its state-directory path.
- **Current agent only:** install into the current workspace's `skills/` directory.
- **Every agent on the instance:** install into the instance `custom-skills/` directory.

Never install to bundled `~/.openclaw/skills/`, which is overwritten on redeploy. If the requested scope is unclear, ask rather than defaulting to a broader destination.

## Skill sources

| Source | Auth | Search type | Hosting |
|--------|------|-------------|---------|
| **SkillsMP** | Approved vault binding | Keyword + AI semantic | GitHub |
| **SkillHub** | None | Keyword only | GitHub |
| **ClawHub** | None | Semantic (vector) | Direct (no GitHub) |

SkillsMP needs a proxy binding with bearer injection for `https://skillsmp.com/api/v1/` and harmless alias `SKILLSMP_API_KEY`; load `vault-use`. If no matching item or binding is available, default to SkillHub + ClawHub without blocking.

## Install mechanics, do not skip

- **Install through the supported lifecycle.** Use `project_skills_admin` for a project. Use `scripts/install_skill.py` (atomic write + path containment) or the documented copy steps for workspace/shared scope. Do not write a project state path directly.
- **Always scan.** Every install runs `scripts/scan_skill.py` (invisible chars, exfil, prompt injection). Review findings before proceeding.
- **Never overwrite silently.** If a skill already exists at the target, show the diff and ask.
- **Refresh after workspace/shared changes.** Call `skills_refresh` after those installs or removals. Project mutations emit their own scoped refresh event.

## Helper scripts

In `scripts/` within this skill's folder:

| Script | Purpose | Key flags |
|--------|---------|-----------|
| `install_skill.py` | Atomic download/install from a GitHub URL into a workspace/shared destination or temporary project staging directory | `--url`, `--dest`, `--dry-run` |
| `scan_skill.py` | Security scan (invisible chars, exfil, injection) | path to skill folder |

`install_skill.py` and `scan_skill.py` are derived from the open-source [universal-skills-manager](https://github.com/jacob-bd/universal-skills-manager) project.

## Edge cases

- **ClawHub `/file` endpoint returns raw text**, not JSON. Save the response body directly.
- **SkillHub `id` field is not the file path.** Always fetch `/api/skills/{id}` for the real `skillPath` and `branch`.
- **SkillsMP API key prefix:** `sk_live_skillsmp_`. Reject anything else immediately.
- **Project destination uses `project_skills_admin`.** Workspace destination is `<workspace>/skills/{name}/`; bundled `~/.openclaw/skills/` is never a mutable destination.
- **Always include `User-Agent: Universal-Skills-Manager`** in curl requests. Cloudflare blocks bare requests.
