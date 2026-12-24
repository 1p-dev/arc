# Skills System

How skills work in the team orchestration platform, from authoring through to agent runtime.

## What is a skill?

A skill is a SKILL.md file in a named directory. It contains YAML frontmatter (name, description, tier, tags) and markdown instructions that tell an agent how to handle a specific task. Skills are the primary way to give agents domain expertise without hard-coding behaviour into the system prompt.

## Skill sources

Arc loads skills from six directories, checked in precedence order (highest first):

| Priority | Source | Path | What goes here |
|----------|--------|------|----------------|
| 1 | Workspace | `~/.1p/workspaces/<id>/skills/` | Per-workspace skills |
| 2 | Project agents | Project's `agents/<name>/skills/` | Agent-specific skills in a project |
| 3 | Personal agents | `~/.1p/agents/<name>/skills/` | Agent-specific skills (personal) |
| 4 | Managed | `~/.1p/skills/` | Plugin-synced skills (this is where our plugin writes) |
| 5 | Bundled | Arc's built-in `skills/` | Ships with Arc |
| 6 | Extra/Plugin | Extension directories | Discovered by recursive scan of extension dirs |

A skill in a higher-priority source shadows one with the same name from a lower source. The plugin writes to priority 4 (`~/.1p/skills/`).

## Tiered loading

Not all skills need to be in every agent's system prompt. The plugin splits skills into two tiers:

### Core (always in prompt)

Core skills appear in the system prompt's XML skill list. Every session pays their token cost, but they are always available. Use core for:

- Tiny mandatory routing skills, such as `nano-common-router`
- High-frequency task handlers (e.g. `job-worker`)
- Small high-frequency routers that point to families of sub-skills
- The skill catalogue itself

Keep detailed classifiers out of the core set. For example, the execution-shape gate and the detailed classifier both live in the searchable `work-router`, which `context_search` finds when a request looks like a job, rather than in a force-loaded skill.

### Deferred (discoverable via search)

Deferred skills are excluded from the prompt. They exist on disk and are indexed for search. Agents find them by calling the `skills_search` tool at runtime. Use deferred for:

- Domain-specific skills (research, writing, design, sysadmin)
- Sub-skills routed to by a core router
- Skills used in fewer than 20% of sessions

Set `tier: deferred` in the SKILL.md frontmatter. Omitting the tier field (or setting `tier: core`) keeps the skill in the prompt.

**Token savings:** ~50 tokens for the catalogue prompt entry + ~60 tokens for the search tool schema. Zero tokens for deferred skills until searched. Saves 2,500--5,000 tokens per session compared to listing all 65+ skills.

## Discovery flow

When an agent receives a task:

```
1. Agent scans its prompt skills (core tier)
2. If a core skill matches --> uses it and follows instructions
3. If nothing matches --> uses skill-catalogue
4. Catalogue tells agent to call skills_search tool
5. Agent calls skills_search("describe the task")
6. Tool returns matching skill names (paths are debug breadcrumbs)
7. Agent calls skills_load({ skill: "<name>" }) -- or skills_load({ skills: ["a","b"] }) to batch -- never the file-reading tool
8. Agent follows the skill's instructions
```

> **Important:** step 7 must use `skills_load`. The file-reading tool cannot resolve hidden `skill-data/` entries and silently drops the skill's `NOTES.md` (accumulated lessons). See `nano-skill-loading`.

Example with a router skill:

```
User: "Research competitor pricing and write a report"
  --> work-router (found by context_search): its gate recognises job-shaped work
  --> work-router: chooses JOB and hands over to its child job-create
```

Example with search:

```
User: "Write a literature review on X"
  --> nano-loop calls context_search({ brief: "The operator wants a literature review on X. I need a skill for writing one and any past work on X.", query: "literature review" })
  --> The search result returns literature-review
  --> Agent calls skills_load({ skill: "literature-review" }) and follows it
```

## Child skills

Some skills are children of a router skill (e.g. `gws-gmail-send` is a child of `google-workspace`). Children are:

- Stored in `runtime/assets/skill-data/` (not `runtime/assets/skills/`) to avoid Arc's recursive scanner adding them to the prompt
- Synced to `~/.1p/skill-data/` at runtime
- Excluded from the search index (the parent router handles discovery)
- Referenced by their parent skill, which tells the agent which child to read

## Search index

At startup, `skills-sync.ts` builds an in-memory search index of all non-child skills. The index stores name, description, tags, tier, and the absolute path to each SKILL.md.

### Scoring algorithm

When `skills_search` is called, the query is tokenised into lowercase words. Each skill is scored by word overlap:

- +1 point for each query word found in the skill's combined text (name + description + tags)
- +2 bonus if the word appears in the skill name (strongest signal)
- +1 bonus if the word appears in a tag
- Score is normalised by dividing by query word count

Results are sorted by score (descending) and capped at the requested limit (default: 5, max: 20).

An empty or stop-word-only query returns all deferred skills sorted alphabetically.

### Interfaces

Two interfaces expose the search:

| Interface | Consumer | Registration |
|-----------|----------|-------------|
| `skills_search` tool | Agents (via tool calls) | `api.registerTool()` |
| `skills.search` RPC | UI (via WebSocket) | `api.registerGatewayMethod()` |

Both call the same `searchSkills()` function. The RPC also exposes tier information for display.

## SKILL.md frontmatter

```yaml
---
name: literature-review
description: "Conduct structured literature reviews with systematic source discovery."
tier: deferred
tags: [research, academic, writing]
metadata:
  {"player-one": {"emoji": "📖", "category": "research"}}
---
```

| Field | Required | Purpose |
|-------|----------|---------|
| `name` | Yes | Must match the directory name |
| `description` | Yes | One-line summary shown in prompt and search results |
| `tier` | No | `core` (default) or `deferred` |
| `tags` | No | Array of keywords for search relevance |
| `metadata` | No | Arc metadata (emoji, category, tool requirements) |

## Per-agent skill preloading

Agents can have specific skills automatically loaded at session start via `preloadSkills` in their agent profile. On the first turn, the `before_prompt_build` hook injects a directive telling the agent to load them all in a single `skills_load({ skills: [...] })` call before doing anything. Agents must use `skills_load`, not the file-reading tool, so that hidden `skill-data/` entries resolve and `NOTES.md` lessons attach.

This is separate from tier:
- **Tier** controls prompt visibility (core) vs search-only (deferred)
- **preloadSkills** controls which skills an agent reads automatically, regardless of tier

### Defaults by agent role

| Agent | Preloaded skills |
|-------|-----------------|
| coder | `job-worker-code` |
| researcher | `job-worker-research`, `jina-reader` |
| designer | `job-worker-creative`, `frontend-design`, `laws-of-ux` |
| writer | `job-worker-writing`, `british-writing-style` |
| sysadmin | `job-worker-sysadmin`, `toolbox` |
| debugger | `job-debugger` |
| main, coordinator, general | (none) |

Custom agents can override this via `preloadSkills` in their profile.

## Skill lifecycle on disk

### Plugin startup sequence

1. `discoverSkills()` scans `runtime/assets/skills/` for directories containing SKILL.md
2. Child skills are discovered from `runtime/assets/skill-data/`
3. `syncSkillFiles()` writes each skill to `~/.1p/skills/` (or `~/.1p/skill-data/` for children), skipping unchanged files (MD5 hash comparison)
4. `generateCatalogue()` creates the `skill-catalogue` SKILL.md pointing agents to the `skills_search` tool
5. `ensureSkillsEnabled()` updates `1p.json` to enable core skills and disable deferred ones
6. `buildSearchIndex()` populates the in-memory index

### Skill notes (NOTES.md)

A skill's accumulated lessons live in `NOTES.md` files keyed by skill name in exactly two homes, decoupled from where the SKILL.md resolves (`src/skill-notes.ts`): the agent's workspace folder (`<workspace>/skills/<name>/`, `save_memory` `scope: "agent"`) and the instance-shared home (`~/.1p/custom-skills/<name>/`, `scope: "shared"`, default). The notes folder is created on demand and never contains a copied skill body. `skills_load` attaches both under "Skill notes from user's folder" / "Skill notes from shared folder" (jailed agents: workspace side only). A one-time boot sweep (`migrateLegacySkillNotesToShared`, called from `ensureOrchestrationSkills`, gated by `<stateDir>/migrations/skill-notes-shared-migration.done`) moves any NOTES.md out of the deploy-managed dirs (`skills/`, `skills-<role>/`, `skill-data/`) into the shared home, merging dated entries with dedup; once the marker exists the sweep never runs again on that install.

### Snapshot caching

Arc caches each agent's skill list in its session store (`~/.1p/agents/<name>/sessions/sessions.json` under `skillsSnapshot`). These snapshots survive gateway restarts and only refresh when `snapshotVersion` bumps (triggered by the file watcher). After removing or restructuring skills, clear snapshots manually and restart the gateway.

## Adding a new skill

1. Create `runtime/assets/skills/<name>/SKILL.md` with frontmatter
2. Set `tier: deferred` unless it must be in every session's prompt
3. Optionally add `tags: [keyword1, keyword2]` to improve search relevance
4. Restart the gateway. `skills-sync.ts` discovers and indexes it automatically

For child skills (sub-skills of a router):

1. Create `runtime/assets/skill-data/<name>/SKILL.md`
2. Add a reference in the parent router skill's SKILL.md
3. Restart the gateway

## File layout

```
runtime/assets/
  skills/                    # Top-level skills (discovered by skills-sync)
    nano-common-router/SKILL.md # Core: mandatory thin routing
    job-worker/SKILL.md      # Core: generic task execution
    google-workspace/SKILL.md # Core: router for GWS sub-skills
    skill-catalogue/SKILL.md # Core: generated at runtime, points to search
    literature-review/SKILL.md # Deferred: found via search
    ...
  skill-data/                # Child skills (NOT discovered by Arc scanner)
    job-create/SKILL.md      # Child of work-router: how a job is created
    gws-gmail-send/SKILL.md  # Child of google-workspace
    gws-gmail-read/SKILL.md  # Child of google-workspace
    ...
  docs/
    skills-system.md         # This file
runtime/src/agents/skills/
  sync.ts                    # Discovery, sync, index, scoring
  tools/
    search-tool.ts           # Agent tool registration
```
