# Plugin Skills

Skills are lazy-loaded playbooks that tell agents how to handle specific tasks. OpenClaw injects a compact XML list of skill names and descriptions into the system prompt (~50-100 tokens each). The full SKILL.md content loads only when the agent reads it.

## The problem

With 65+ skills, the XML list alone costs 3,000-6,000 tokens per session -- even when most skills are never used. Every session pays this cost upfront.

## Solution: tiered loading + search

Split skills into two tiers:

### Tier 1: Core (always in prompt)

These appear in the system prompt XML list as normal. They cover routing, orchestration, and high-frequency tasks.

| Skill | Why it's core |
|-------|--------------|
| `work-router` | Mandatory routing for every work request (replaces `work-router`) |
| `job-worker` | Generic task execution |
| `google-workspace` | Router for 20+ GWS sub-skills |
| `fold-search` | Memory/codebase search |
| `workspace-guide` | File operations |
| `toolbox` | Tool installation |
| `skill-catalogue` | Points agents to `skills_search` tool |
| `skill-router` | Read-only map of skill-management capabilities + cross-cutting rules every SKILL.md must follow |

### Tier 2: Deferred (discoverable via search)

Everything else. These skills are excluded from the system prompt and discoverable via the `skills_search` agent tool.

When an agent's task doesn't match any core skill, it reads the `skill-catalogue` SKILL.md which tells it to use the `skills_search` tool. The tool returns matching skill names; the agent then loads them with `skills_load` (one name in `skill`, several in `skills`) — never via the file-reading tool, which misses hidden `skill-data/` entries and skips each skill's `NOTES.md`.

**Cost:** ~50 tokens in the prompt for the catalogue entry + ~60 tokens for the search tool schema. Zero tokens for deferred skills until searched. Saves ~2,500-5,000 tokens per session vs listing all skills in the prompt.

### How it works

```
User: "Send an email to John"
    |
    v
Agent scans prompt skills:
  - work-router: yes, mandatory --> reads it
  - Triage says: QUICK, do inline
  - google-workspace: yes, matches --> reads it
  - GWS router points to gws-gmail-send --> reads it
  - Agent sends the email

User: "Write a literature review on X"
    |
    v
Agent scans prompt skills:
  - work-router: mandatory --> reads it
  - Nothing else matches
  - skill-catalogue: "capabilities beyond what's listed" --> reads it
  - Catalogue says: use skills_search tool
  - Agent calls skills_search("literature review")
  - Gets back: literature-review with path
  - Agent reads literature-review/SKILL.md --> follows it
```

## Implementation

### Frontmatter fields

```yaml
---
name: literature-review
description: "Conduct structured literature reviews with systematic source discovery."
tier: deferred
tags: [research, academic, writing]
---
```

- `tier: deferred` -- excluded from the prompt, discoverable via search. Omit or set to `core` to keep in prompt.
- `tags` -- optional array used to improve search relevance. The `skills_search` tool matches against name, description, and tags.

Skills without a `tier` field (or with `tier: core`) remain in the prompt as normal.

### Search tool

The `skills_search` tool is registered as an agent tool by the plugin. Agents call it with a natural language query describing what capability they need:

```
skills_search({ query: "write a literature review" })
```

Returns matching skills with names, descriptions, and file paths. The agent loads the chosen skill(s) via `skills_load` by name — single in `skill`, multiple in `skills` — never via the file-reading tool, which misses hidden `skill-data/` entries and each skill's `NOTES.md` lessons.

The search uses word overlap matching on name + description + tags. Name matches get a bonus score, tag matches get a smaller bonus. Simple and fast -- no embeddings needed for short, distinctive skill names.

### Search RPC

The UI can also search skills via the `skills.search` gateway RPC:

```json
{ "method": "skills.search", "params": { "query": "gmail", "limit": 10 } }
```

Returns the same results as the agent tool but includes tier information for display.

### Child skills

Skills nested inside a parent skill directory (e.g. `google-workspace/gws-gmail/`) are synced to `~/.openclaw/skill-data/` (not `skills/`) to avoid OpenClaw's recursive scanner. They are excluded from the search index -- the parent skill acts as a router.

## Per-agent skill preloading

Agents can have skills automatically loaded at session start via `preloadSkills` in their agent profile (`agent-registry.ts`). On the first turn of any session, the `before_prompt_build` hook injects a mandatory directive telling the agent to load them all in a single `skills_load({ skills: [...] })` call (never via the file-reading tool) before starting work.

This is distinct from tier:
- **Tier** controls whether a skill is in the prompt list (core) or discoverable via search (deferred).
- **preloadSkills** controls which skills an agent reads automatically at session start, regardless of tier.

### Built-in defaults

| Agent | Preloaded skills |
|-------|-----------------|
| coder | `job-worker-code`, `git-workspace` |
| researcher | `job-worker-research`, `fact-checker`, `jina-reader` |
| designer | `job-worker-creative`, `frontend-design`, `laws-of-ux` |
| writer | `job-worker-writing`, `british-writing-style` |
| sysadmin | `job-worker-sysadmin`, `toolbox` |
| debugger | `job-debugger` |
| main, coordinator, general | (none) |

### Custom agents

When creating agents via `agent_create`, pass `preloadSkills` to override the default (which is `["job-worker-<domain>"]`):

```json
{
  "agentId": "data-engineer",
  "name": "Data Engineer",
  "domain": "code",
  "preloadSkills": ["job-worker-code", "gws-sheets-read", "gws-sheets-append"]
}
```

## Adding a new skill

1. Create `plugin/skills/<name>/SKILL.md` with frontmatter.
2. Set `tier: deferred` unless it needs to be in every session's prompt.
3. Optionally add `tags: [keyword1, keyword2]` to improve search relevance.
4. Restart the plugin. `skills-sync.ts` picks it up and indexes it automatically.

## Deciding on tier

Use core (`tier: core` or omit) when:
- The skill is mandatory (must be checked every request)
- The skill is a router for a family of sub-skills
- The skill is used in >50% of sessions

Use deferred (`tier: deferred`) when:
- The skill is domain-specific (research, writing styles, design)
- The skill is a sub-skill routed to by a core router
- The skill is used in <20% of sessions
