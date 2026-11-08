# Skills

Skills are lazy-loaded playbooks: a folder with a `SKILL.md` that tells an agent how to do one thing well. The agent does not need a skill to act, but a skill captures the specifics (output format, edge cases, the exact CLI flags, the contract) that an agent cannot reliably guess. Player One keeps the cost low by listing only a few skills in the prompt and letting the agent search for the rest on demand.

This README orients both **agents** who wander into this folder and **developers** who add or change skills. For the rules of *what makes a good skill*, read the `skill-first-principles` skill; for *authoring one with an operator*, read `skill-learning`. Both are reachable from `skill-router`.

## Where skills live

There are several skill locations. Each has a clear owner and lifetime.

| Location (source in this repo) | Synced to (runtime) | What it holds |
|---|---|---|
| `plugin/skills/` | `~/.1p/skills/` | Universal bundled skills, visible to every agent. Core ones sit in the prompt; deferred ones are found by search. (Forge-created pack skills do **not** land here — they install into the agent's own `<workspace>/skills/`.) |
| `plugin/skill-data/` | `~/.1p/skill-data/` | **Child** skills. Excluded from search; a parent router skill points to them. Lives outside `skills/` so the harness scanner does not surface dozens of entries. |
| `plugin/skills-agent/<role>/` | `~/.1p/skills-<role>/` | Role-scoped skills (`main`, `worker`, `sandbox`, `coordinator`). Only visible to agents of that role. |
| `plugin/skills-lanonly/` | (not synced) | Holding area for skills that need the operator's local network (Hue, Sonos, cameras). Nothing scans, syncs, or indexes this dir. Move a folder into `plugin/skills/` to activate it. |

Two runtime-only locations are never bundled in this repo:

| Runtime location | What it holds |
|---|---|
| `~/.1p/custom-skills/` | Instance-shared skills authored by an agent or operator. Survives redeploys, shared across every agent on the instance. |
| `<workspace>/skills/` | Per-agent, workspace-local skills. Only that agent sees them. |

`~/.1p/skills/` is **mixed**: alongside the synced bundled skills it also holds any operator-authored skill from before `custom-skills` existed. (Forge no longer installs pack skills here — a created agent's template-pack skills go to its own `<workspace>/skills/` instead.) That is why cleanup never blanket-deletes it (see Pruning below).

### Resolution precedence

When a skill is loaded by name, the first match wins, in this order:

```
workspace (<workspace>/skills/) > role (~/.1p/skills-<role>/) > custom (~/.1p/custom-skills/) > global (~/.1p/skills/) > child (~/.1p/skill-data/)
```

So a workspace-local skill shadows a custom one of the same name, which shadows a bundled one. (A stale bundled copy shadowing a renamed child is exactly the bug the prune fixes.)

## How agents find and load skills (the tiered model)

Listing every skill in the system prompt would cost thousands of tokens per session, most of it never used. Instead skills are split into two tiers:

- **Core** (`tier: core`, or no tier): listed in the prompt. Reserved for routers and high-frequency, mandatory skills.
- **Deferred** (`tier: deferred`): kept out of the prompt, found at runtime via the `skills_search` tool. Costs nothing until searched.

The flow:

```
1. The agent scans the core skills already in its prompt. If one matches, it reads it.
2. If nothing matches, it uses skills_search({ query: "..." }) to find a deferred skill.
3. It loads the chosen skill with skills_load (one name in `skill`, several in `skills`).
```

Always load with `skills_load`, never the file-reading tool: `skills_load` resolves hidden `skill-data/` children and attaches each skill's `NOTES.md` (accumulated lessons); reading the path directly drops both.

Search scores word overlap on name, description, and tags, with a bonus for name and tag hits. Short, distinctive names and a sharp description matter far more than length. The same index backs the `skills.search` runtime RPC the UI uses.

## Frontmatter

```yaml
---
name: literature-review
description: "Conduct structured literature reviews with systematic source discovery. Activate when the user says: review the literature on X, find the research on Y. Produces a referenced markdown report."
tier: deferred
tags: [research, academic, writing]
metadata: { "player-one": { "emoji": "📚" } }
---
```

- `name`: lowercase-kebab-case, matches the folder.
- `description`: the skill's one text about itself, and the single most important line. The keyword matcher scores it, `skills_search` shows it, the hydrated `context_search` judge reads it whole to decide whether an agent needs the skill, and a pointer or hinted row shows its first sentence. Write it from the whole body: lead with a first sentence that says what the skill is for, then the cases and the words a request would use. One double-quoted line, at most 1,200 characters (`SKILL_DESCRIPTION_MAX_CHARS`, which the index build enforces), no `<` or `>`. There is no separate summary field: `metadata.player-one.summary` is refused.
- `tier`: `deferred` keeps it out of the prompt (the default choice for most skills); `core` or omitted keeps it in.
- `tags`: improve search relevance.
- `metadata["player-one"]`: the platform metadata namespace. `emoji` shows in the UI; `requires` (bins/config) gates whether the skill is offered. It is structural, not decoration, so keep the shape.

## Lifecycle (for developers)

1. **Build time.** `scripts/build-skills-index.mjs` scans `skills/`, `skill-data/`, and `skills-agent/<role>/` and emits `plugin/skills-index.json`: the metadata for every bundled skill plus an md5 of each `SKILL.md` and the `retired` prune list. It runs automatically in every build path (`npm run build`, `build:dev`, `build:index`, and the Docker build via `build.mjs`).
2. **Boot.** `skills-sync.ts` reads `skills-index.json` instead of walking the tree, prunes stale synced folders (see below), syncs each bundled skill to its runtime dir (skipping unchanged ones by md5), and builds the in-memory search index. Workspace and `custom-skills` are scanned live, not from the index.
3. **Runtime.** `skills_search` / `skills.search` query the in-memory index; `skills_load` resolves a skill by the precedence above.

### Pruning

`skills-sync` removes stale synced folders left behind by renames or removals on persisted volumes, using `skills-index.json` as the authoritative bundled set:

- `~/.1p/skill-data/` and `~/.1p/skills-<role>/` are plugin-exclusive, so anything not in the index is deleted (full-set).
- `~/.1p/skills/` is mixed (forge packs, operator skills), so only the names on the `retired` list are removed (surgical). Add a name to `RETIRED_UNIVERSAL` in `build-skills-index.mjs` when you rename or move one of our bundled universal skills.

The prune is skipped entirely if the index is missing or looks unhealthy, and never touches `custom-skills` or workspace dirs.

## Per-agent preloading

Separate from tier, an agent profile can list `preloadSkills`: skills loaded automatically at session start (the `before_prompt_build` hook injects a single `skills_load` directive). Tier decides prompt-vs-search; preload decides what an agent reads up front regardless of tier. Pass `preloadSkills` to `agent_create` to override the per-domain default.

## The skill-management skills

Managing skills is itself a small skill cluster, all reachable from one searchable entry:

- `skill-router`: the map. The only skill-management entry that search surfaces; it routes to the rest.
- `skill-first-principles`: the rules. What belongs in a skill, what to leave out.
- `skill-learning`: authoring a skill with an operator (research, draft, trigger-test, install), plus its `CREATING.md` mechanics.
- `skill-marketplace`: finding and importing skills from public hubs, behind a security scan and a first-principles review.
- `skill-refactor`: splitting a skill that has grown past ~200 lines.

## Adding a skill (developer quickstart)

1. Create `plugin/skills/<name>/SKILL.md` with the frontmatter above.
2. Default to `tier: deferred` unless it must be in every prompt.
3. Build (`npm run build`, or just `npm run build:index` to refresh the manifest) and restart the plugin. `skills-sync` indexes and syncs it; the prune leaves it alone (it is in the index).
4. Test that it triggers: a handful of should-fire and should-not-fire phrases against the description. The fix for poor triggering is almost always the description.

For anything beyond the mechanics, read `skill-first-principles`.
