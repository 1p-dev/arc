# Skills System

How skills work in the Player One platform, from discovery through to agent prompts.

## Skill tiers

Every skill has a **tier** that determines when and how it reaches the agent:

| Tier | In prompt? | Token cost | Discovery |
|------|-----------|------------|-----------|
| **Core** | Always, every turn | ~50-100 tokens each | Listed in the agent's system prompt XML |
| **Deferred** | Never, until explicitly read | 0 until used | Found via `skills_search` tool or preloaded at session start |

Tier is set in `SKILL.md` frontmatter:

```yaml
---
name: frontend-design
description: "Create production-grade frontend interfaces"
tier: deferred
tags: [design, ui, css, react, frontend]
metadata:
  {"easy": {"emoji": "🎨"}}
---
```

Core skills use `metadata.easy.always: true` rather than a `tier` field (Easy convention). The older `openclaw` spelling of that key is still read, so an imported skill keeps working.

## Skill sources (precedence order)

Player One loads skills from six directories, highest precedence first:

1. **Workspace** -- `<agent-workspace>/skills/` (per-agent, operator-managed)
2. **Project agents** -- project-level agent skill directories
3. **Personal agents** -- `~/.agents/skills/`
4. **Managed** -- `~/.openclaw/skills/managed/` (installed via package managers)
5. **Bundled** -- shipped with Player One itself
6. **Extra/plugin** -- `~/.openclaw/skills/` (synced by this plugin)

A skill in a higher-precedence directory overrides one with the same name below it. Our plugin syncs skills to source 6 (extra/plugin).

Note: for an Easy agent created from a template pack, the forge installs the pack's skills into that agent's own `<workspace>/skills/` (source 1, highest precedence), shadowing the global paths above — not the shared global `~/.openclaw/skills/`.

## Skill discovery at runtime

Agents find skills through the `skills_search` tool:

```
Agent calls: skills_search({ query: "design a landing page" })
Returns: [{ name: "frontend-design", description: "...", path: "...", emoji: "🎨", tags: [...] }]
Agent then loads the skill: skills_load({ skill: "frontend-design" })
   (or skills_load({ skills: ["frontend-design", "laws-of-ux"] }) to batch)
```

Agents must use `skills_load` rather than the file-reading tool: `skills_load` resolves hidden `skill-data/` entries and auto-attaches the skill's `NOTES.md` (accumulated lessons). Reading the path directly silently misses both.

The search index is built at startup from all plugin-managed skills. It uses word overlap scoring on name + description + tags (no embeddings needed -- skill names are distinctive short strings).

The `skill-catalogue` core skill tells agents to use `skills_search` when they need a capability not covered by their loaded skills.

## Preloaded skills

Each agent profile can list `preloadSkills: string[]`. These skills are auto-loaded (via `skills_load`) at the start of every session for that agent. The agent receives a directive to `skills_load` them before starting work -- never to file-read the path.

Preloaded skills are configured per-agent via the UI (Agent Detail > Skills tab) or the `agent.profile.update` RPC.

## Skill import flow

Operators can import external skills by dropping a `SKILL.md` file onto the Skills tab drop zone. This triggers an LLM-assisted review:

1. The file content is sent as a chat message to the agent
2. The agent runs `scan_skill.py` (security scanner from skill-marketplace)
3. The agent reviews for prompt injection, credential exfiltration, invisible unicode
4. If clean, the agent installs it to the workspace skills directory
5. The skills list refreshes automatically

The operator watches the review in a live chat session and can intervene.

## Child skills

Some skills have sub-skills that live in `plugin/skill-data/` (not `plugin/skills/`). This avoids Player One's recursive directory scanner picking them up as standalone skills. The parent skill routes to child skills internally.

Example: a research skill might have child skills for different research methodologies, each in `plugin/skill-data/research-methods/`.

Child skills are excluded from the search index. Only parent skills appear in search results.

## RPC endpoints

| Endpoint | Purpose |
|----------|---------|
| `skills.search` | Search the skill index by query string. Returns matching skills with metadata. |
| `skills.status` | Full skill list with requirements, missing deps, install specs. Used by the UI. |
| `skills.files` | Browse one skill's directory for the UI preview. Without `path`, lists the skill's files (recursive, capped). With `path`, returns that file's content (sandboxed to the skill dir, base64 for binary). |
| `skills.update` | Enable/disable a skill. |
| `skills.installDep` | Install a missing dependency for a skill. |

## Agent tool

| Tool | Purpose |
|------|---------|
| `skills_search` | Agent-facing wrapper around `skills.search` RPC. Agents call this to find skills matching their current task. |

## File layout

```
plugin/
  skills/              # Skill directories synced to ~/.openclaw/skills/
    skill-catalogue/   # Core skill pointing agents to skills_search
    frontend-design/   # Example deferred skill
    skill-marketplace/  # External skill registry management
    ...
  skill-data/          # Child skills (not scanned by Player One)
    ...
  src/
    skills-sync.ts     # Discovery, sync, search index
    tools/
      skills-search.ts # Agent tool implementation
  docs/                # You are here
```
