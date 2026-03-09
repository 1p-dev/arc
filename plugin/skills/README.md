# Plugin Skills

Skills are lazy-loaded playbooks that tell agents how to handle specific tasks. OpenClaw injects a compact XML list of skill names and descriptions into the system prompt (~50-100 tokens each). The full SKILL.md content loads only when the agent reads it.

## The problem

With 65+ skills, the XML list alone costs 3,000-6,000 tokens per session -- even when most skills are never used. Every session pays this cost upfront.

## Solution: tiered loading

Split skills into two tiers:

### Tier 1: Core (always in prompt)

These appear in the system prompt XML list as normal. They cover routing, orchestration, and high-frequency tasks.

| Skill | Why it's core |
|-------|--------------|
| `job-triage` | Mandatory routing for every request |
| `job-coordinator` | Delegation protocol |
| `job-planner` | Planning protocol |
| `job-worker` | Generic task execution |
| `google-workspace` | Router for 20+ GWS sub-skills |
| `fold-search` | Memory/codebase search |
| `workspace-guide` | File operations |
| `toolbox` | Tool installation |

### Tier 2: Deferred (loaded via catalogue)

Everything else. These skills are excluded from the system prompt and listed in a single **`skill-catalogue`** skill instead.

When the agent reads `skill-catalogue/SKILL.md`, it gets a compact table of all deferred skills with one-line descriptions and file paths. It then reads the specific skill it needs.

**Cost:** ~50 tokens in the prompt for the catalogue entry. ~500-800 tokens when the catalogue is read (only when needed). Saves ~2,500-5,000 tokens per session.

### How it works

```
User: "Send an email to John"
    |
    v
Agent scans prompt skills:
  - job-triage: yes, mandatory --> reads it
  - Triage says: QUICK, do inline
  - google-workspace: yes, matches --> reads it
  - GWS router points to gws-gmail-send --> reads it
  - Agent sends the email

User: "Write a literature review on X"
    |
    v
Agent scans prompt skills:
  - job-triage: mandatory --> reads it
  - Nothing else matches
  - skill-catalogue: "capabilities beyond what's listed" --> reads it
  - Catalogue lists literature-review --> reads it
  - Agent follows the skill
```

## Implementation

### Frontmatter field

Add `tier: "deferred"` to any skill that should be excluded from the prompt and listed in the catalogue instead:

```yaml
---
name: literature-review
description: "..."
tier: deferred
---
```

Skills without a `tier` field (or with `tier: core`) remain in the prompt as normal.

### Audience field

Control which agent roles see a skill via the `audience` field:

```yaml
---
name: job-worker-code
description: "..."
tier: deferred
audience: [worker]
---
```

Valid values: `main`, `coordinator`, `worker`. If omitted, the skill is visible to all audiences.

This means different agent sessions get different catalogues:

| Agent role | Core skills | Catalogue contains |
|-----------|------------|-------------------|
| **Main** (chat, Telegram, etc.) | triage, coordinator, google-workspace, fold-search, workspace-guide, toolbox, skill-catalogue | All deferred skills with `audience` containing `main` (or no audience set) |
| **Coordinator** | coordinator, planner, workspace-guide, skill-catalogue | Skills with `audience` containing `coordinator` |
| **Worker** | worker (generic), workspace-guide, toolbox, skill-catalogue | Domain skills (`job-worker-code`, `frontend-design`, etc.) with `audience` containing `worker` |

When the coordinator spawns a worker, it passes the worker's domain skill name. The worker session gets that domain skill as core, plus a worker-scoped catalogue for supplementary skills.

#### Examples

A skill everyone can use:
```yaml
audience: [main, coordinator, worker]
# or just omit audience entirely
```

A skill only relevant for workers doing tasks:
```yaml
audience: [worker]
```

A skill only the main agent needs (user-facing routing):
```yaml
audience: [main]
```

### Catalogue generation

`skills-sync.ts` generates `skill-catalogue/SKILL.md` at startup by scanning all deferred skills and building a markdown table from their frontmatter (name + description + path). The catalogue is regenerated whenever any skill file changes (content hash comparison).

### Splitting the GWS sub-skills

The `google-workspace` router skill already handles this pattern. All `gws-*` sub-skills should be `tier: deferred` -- the GWS router points agents to the right one. The sub-skills never need to be in the prompt directly.

## Per-agent skill preloading

Agents can have skills automatically loaded at session start via `preloadSkills` in their agent profile (`agent-registry.ts`). On the first turn of any session, the `before_prompt_build` hook injects a mandatory directive telling the agent to read those SKILL.md files before starting work.

This is distinct from tier and audience:
- **Tier** controls whether a skill is in the prompt list (core) or in the catalogue (deferred).
- **Audience** controls which catalogue a deferred skill appears in.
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
3. Restart the plugin. `skills-sync.ts` picks it up automatically.
4. The catalogue regenerates to include the new skill.

## Deciding on tier

Use core (`tier: core` or omit) when:
- The skill is mandatory (must be checked every request)
- The skill is a router for a family of sub-skills
- The skill is used in >50% of sessions

Use deferred (`tier: deferred`) when:
- The skill is domain-specific (research, writing styles, design)
- The skill is a sub-skill routed to by a core router
- The skill is used in <20% of sessions
