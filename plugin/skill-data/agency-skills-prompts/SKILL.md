---
name: agency-skills-prompts
description: "Skills system (SKILL.md, tiering, search, preloading) and prompt assembly pipeline (bootstrap, hooks, prompt config, updates)."
metadata:
  openclaw:
    emoji: "📜"
disable-model-invocation: true
---

# Skills & Prompt Assembly

Two interconnected systems: skills give agents domain expertise via SKILL.md files; the prompt assembly pipeline controls what the LLM sees each turn.

## Skills system

### What is a skill?

A SKILL.md file in a named directory. YAML frontmatter defines metadata; markdown body provides instructions. Skills are the primary way to give agents domain expertise without hard-coding behaviour into the system prompt.

### SKILL.md frontmatter

```yaml
---
name: skill-name                # Must match directory name
description: "One-line summary" # Shown in prompt and search results
tier: deferred                  # "core" (default) or "deferred"
tags: [keyword1, keyword2]      # Optional, improves search relevance
metadata:
  openclaw:
    emoji: "📖"
    category: "research"
disable-model-invocation: true  # Prevents model treating as tool
---
```

### Skill sources (precedence order)

| Priority | Source | Path |
|----------|--------|------|
| 1 | Workspace | `~/.openclaw/workspaces/<id>/skills/` |
| 2 | Project agents | Project `agents/<name>/skills/` |
| 3 | Personal agents | `~/.openclaw/agents/<name>/skills/` |
| 4 | Managed | `~/.openclaw/skills/` (plugin writes here) |
| 5 | Bundled | OpenClaw built-in `skills/` |
| 6 | Extra/Plugin | Extension directories |

Higher-priority sources shadow same-named skills from lower sources.

### Tiered loading

**Core** (always in prompt): ~50-100 tokens each. Used for mandatory routing, high-frequency handlers, and router skills. Current core skills: `work-router`, `job-worker`, `google-workspace`, `fold-search`, `workspace-guide`, `toolbox`, `skill-catalogue`, `agency-system`, and others.

**Deferred** (search-only): zero tokens until searched. Found via the `skills_search` tool. Used for domain-specific skills, sub-skills, and anything used in fewer than ~20% of sessions.

**Token savings**: ~2,500-5,000 tokens per session vs listing all 65+ skills.

### Discovery flow

1. Agent scans prompt skills (core tier)
2. If a core skill matches, reads and follows it
3. If nothing matches, reads `skill-catalogue`
4. Catalogue tells agent to call `skills_search` tool
5. Tool returns matching skills with file paths
6. Agent reads the SKILL.md and follows instructions

### Child skills

Children of a router skill (e.g. Google Workspace sub-skills). Stored in `plugin/skill-data/` (not `plugin/skills/`) to avoid OpenClaw's scanner adding them to the prompt. Excluded from search index. The parent router handles discovery.

### Search index

Built at startup by `skills-sync.ts`. Word-overlap scoring: +1 per query word in combined text, +2 bonus for name matches, +1 for tag matches. Normalised by query word count. Capped at 20 results.

Two interfaces: `skills_search` tool (agents) and `skills.search` RPC (UI). Both call the same `searchSkills()` function.

### Per-agent preloading

Agents can have skills auto-loaded at session start via `preloadSkills` in their profile. On the first turn, `before_prompt_build` injects a directive telling the agent to read those SKILL.md files.

### Snapshot caching

OpenClaw caches each agent's skill list in its session store (`skillsSnapshot` in `sessions.json`). Survives gateway restarts. Refresh by bumping `snapshotVersion` (file watcher) or clearing manually.

---

## Prompt assembly pipeline

OpenClaw builds the final LLM prompt through three layers every turn.

### Layer 1: Base system prompt

Built by `buildAgentSystemPrompt()` in `openclaw/src/agents/system-prompt.ts`. Fixed sections: tooling, safety, skills, self-update, workspace, docs, sandbox, date/time, reply tags, heartbeats, runtime, reasoning.

Three modes:
- `full` -- primary agent sessions
- `minimal` -- sub-agent sessions
- `none` -- skip entirely

### Layer 2: Bootstrap file injection ("Project Context")

Handled by `loadWorkspaceBootstrapFiles()` in `openclaw/src/agents/workspace.ts`. Files read from agent workspace root.

**Always injected**: AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md, USER.md, HEARTBEAT.md

**Conditional**: BOOTSTRAP.md (new workspaces only), MEMORY.md / memory.md (if present)

**Sub-agents only get**: AGENTS.md, ROLE.md, USER.md (via `MINIMAL_BOOTSTRAP_ALLOWLIST` at workspace.ts:535). All other bootstrap files are filtered out.

**Caps**: per-file `bootstrapMaxChars` (default 20,000), total `bootstrapTotalMaxChars` (default 150,000).

**Hook**: `agent:bootstrap` can intercept and mutate files before injection.

### Layer 3: Plugin hook injection (`before_prompt_build`)

Fires every turn. Returns:
- `systemPrompt` -- full override (replaces entire system prompt)
- `prependSystemContext` -- prepended to system prompt (cache-friendly)
- `appendSystemContext` -- appended to system prompt (job/task context goes here)
- `prependContext` -- prepended to user message (pollutes history, avoid)

### Final prompt layout

```
SYSTEM PROMPT
  +-- prependSystemContext (plugin hook)
  +-- Base system prompt (Layer 1)
  |   +-- Project Context (Layer 2: bootstrap files)
  +-- appendSystemContext (plugin hook)
MESSAGE HISTORY
CURRENT USER MESSAGE
```

## Prompt config system

Per-agent, UI-driven control over prompt assembly. Stored as `prompt-config.json` in each agent's workspace root.

### What it controls

- **Base prompt mode**: full, minimal, none, or custom text
- **Bootstrap files**: toggle individual standard files on/off; add custom files
- **Plugin injection**: toggle job context, updates, skill preloading, custom prepend/append text
- **Force-disabled files**: SOUL.md, IDENTITY.md, TOOLS.md always stripped (ROLE.md used instead)

### ROLE.md

ROLE.md replaces SOUL.md/IDENTITY.md/TOOLS.md. It is injected via the `agent:bootstrap` hook as a custom file. A gateway patch also adds it as a backup.

### LLM Input Capture

The `llm_input` hook captures the full payload sent to the LLM (system prompt, user prompt, history count, provider, model). Stored in-memory (`globalThis.__llmInputCache`) and persisted to `.prompt-capture.json`. Viewable in the UI's Prompt tab.

### UI

`PromptTab.tsx` -- combined config editor + inspector. Shows token breakdown (bootstrap, tools, skills, total), captured LLM input, and toggle switches for all config options.

## Update delivery system

One-time messages pushed to agents via `before_prompt_build` injection.

- Markdown files in `plugin/updates/system/` (main agent only) and `plugin/updates/agent/` (all agents)
- Scanned on startup, checked against `applied_updates` DB table
- Unapplied updates injected on first turn of each session
- Emergency updates (filename contains "emergency") run first
- Completed updates archived to `completed/` subfolder with timestamp prefix

## Key files

- `plugin/src/skills-sync.ts` -- discovery, sync, search index
- `plugin/docs/skills-system.md` -- full skills documentation
- `plugin/src/prompt-config.ts` -- types, defaults, read/write/cache
- `plugin/src/updates.ts` -- update scanning and injection
- `plugin/index.ts` -- all hooks (agent:bootstrap, before_prompt_build, llm_input)
- `openclaw/src/agents/system-prompt.ts` -- base system prompt builder
- `openclaw/src/agents/workspace.ts` -- bootstrap file loading
- `ui/src/components/PromptTab.tsx` -- prompt config editor + inspector
