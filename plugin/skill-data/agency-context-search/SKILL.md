---
name: agency-context-search
description: "Unified context search system: architecture, providers, source management, query modes, output format."
metadata:
  openclaw:
    emoji: "🔍"
disable-model-invocation: true
---

# Unified Context Search System

`context_search` is the single entry point for all search and context retrieval in the Agency Agent platform. It replaces direct calls to `fold.search`, `search_query`, and `skills_search` with one tool that fans out to all sources in parallel.

## Architecture

### Providers

Two types of search backend, running in parallel:

| Type | Provider | Query input | What it searches |
|------|----------|-------------|-----------------|
| **Keyword** | FTS5 | `keywords` (or `query` as fallback) | 7 document types (see below) |
| **Keyword** | Skills stemmer | `keywords` (or `query` as fallback) | SKILL.md files via Snowball stemming |
| **Semantic** | Fold | `query` (natural language) | Source code, commits, agent memories per project |

### FTS5 document types

FTS5 is backed by SQLite FTS5 with BM25 ranking. It indexes:

| Type | Contents | Example match |
|------|----------|--------------|
| `job` | Job titles, descriptions, status | Active/completed jobs matching keywords |
| `task` | Task titles, descriptions, status, assignee | Tasks assigned to specific agents |
| `session` | Session titles, agent, timestamps | Chat sessions by topic |
| `session_message` | Individual chat messages | Specific messages within sessions |
| `workspace_file` | Workspace file names | Files by name (not content) |
| `agent` | Agent names, descriptions, capabilities | Agents by role or capability |
| `skill` | Skill names, descriptions, tags | Skills by keyword |

All types searched by default. Narrow with `types: ["job", "task"]`.

### Dynamic sources (Fold projects)

Fold projects provide semantic/vector search over codebases. They are:
- Discovered via the Fold API (`listProjects()`)
- Stored in the `context_sources` table in orchestration.db
- Selected per-agent via `agent_context_defaults`

A platform may have dozens or hundreds of Fold projects. Each agent selects which ones to include in its default searches.

## Data model

### `context_sources` table

Registry of dynamic sources. Currently only Fold projects.

| Column | Type | Description |
|--------|------|-------------|
| `id` | TEXT PK | Source identifier, e.g. `fold:agency-agent` |
| `type` | TEXT | Source type: `fold` |
| `name` | TEXT | Human-readable name |
| `description` | TEXT | Description for LLM source selection |
| `config` | TEXT (JSON) | Provider-specific config: `{ slug, projectId, provider, rootPath }` |
| `createdAt` | TEXT | ISO 8601 |
| `updatedAt` | TEXT | ISO 8601 |

### `agent_context_defaults` table

Per-agent source selections.

| Column | Type | Description |
|--------|------|-------------|
| `agentId` | TEXT | Agent identifier |
| `sourceId` | TEXT | FK to context_sources.id |
| `included` | INTEGER | 1 = search by default, 0 = excluded |
| `maxResults` | INTEGER | Per-source limit override (null = use default) |
| `priority` | INTEGER | Higher = appears first in results |

## Tool interface

### Search parameters

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `query` | string | -- | Natural language for semantic backends (Fold) |
| `keywords` | string | -- | Keywords for text backends (FTS5, skills). Falls back to `query` |
| `sources` | string[] | agent defaults | Dynamic source IDs to search (overrides defaults) |
| `limit` | number | auto | Total result cap. Auto-calculated: 7 + 3 per Fold source |
| `timeout` | number | 2000 | Per-provider timeout in ms |
| `types` | string[] | all 7 | FTS5 document types to search |
| `providers` | object | -- | Per-provider limit overrides: `{ fold, fts5, skills }`. Set to 0 to skip. |

### Management parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `action` | string | `"sources"`: list available. `"sync"`: re-discover. `"set_defaults"`: save selections |
| `sourceIds` | string[] | Source IDs for `set_defaults` |

### Query routing

| Input provided | Semantic (Fold) | Keyword (FTS5, skills) |
|---------------|-----------------|----------------------|
| `query` only | Uses `query` | Uses `query` as keywords |
| `keywords` only | **Skipped** | Uses `keywords` |
| Both | Uses `query` | Uses `keywords` |

## Execution flow

1. **Resolve sources**: built-ins (always) + agent defaults (or explicit `sources` override)
2. **Fan out**: `Promise.allSettled` with per-provider timeout
3. **Collect**: fulfilled results included; rejected/timed out shown as error lines
4. **Deduplicate**: same file from multiple providers merged (highest score wins, both providers tagged)
5. **Interleave**: round-robin across provider groups for diversity
6. **Cap**: apply total `limit`
7. **Format**: plain text output

## Output format

### Search results

```
context_search: "how auth works" + kw:"JWT validate" | 45ms | 8 results

[fold:agency-agent] 0.82 | plugin/src/auth/middleware.ts:14-58
  JWT validation middleware, checks Bearer token, attaches user to req

[fts5:job] | job:abc123 "Set up OAuth for workspace sync"
  Active job with 3 tasks, 2 done

[fts5:task] | task:def456 "Implement token refresh middleware"
  Status: done, assignee: coder

[skills] | auth-setup -> plugin/skills/auth-setup/SKILL.md
  Configure OAuth providers and manage API keys

[fold:openclaw] timed out (2000ms)
```

Each result: `[provider:type] score | path` followed by a one-line snippet. Errors inline at the end.

### Source listing

```
context_search: sources | 2 dynamic available | 1 selected

Built-in (always active):
  fts5      | Full-text keyword search: jobs, tasks, sessions, messages, files, agents, skills
  skills    | Stemmed skill matching by capability description

Dynamic (semantic/vector):
  * fold:agency-agent  | Agency Agent codebase -- plugin, UI, planning, engram
    fold:openclaw       | OpenClaw framework -- gateway, agents, protocol, CLI

* = in this agent's defaults
```

## First-run bootstrap

On the first call to `context_search`:
1. Auto-discovers Fold projects via API and populates `context_sources`
2. Runs search with built-ins only (no dynamic sources configured yet)
3. Returns results + inline setup instructions with available sources and configuration commands

No skill load or separate setup step required.

## Timeouts

Default: 2000ms per provider. The LLM can override:

- `timeout: 500` -- fast mode, only local providers (FTS5, skills) likely to return
- `timeout: 5000` -- thorough mode, wait longer for remote Fold sources

Timed-out providers appear as error lines in the output. The agent can decide whether to retry.

## Score handling

- Fold: cosine similarity 0--1 (shown in output)
- FTS5: BM25 scores (not shown -- ranking implicit in result order)
- Skills: word-overlap scores (not shown)

Scores are **not** normalised across providers. Cross-provider ranking uses round-robin interleaving for diversity.

## Deduplication

When the same file path appears from multiple providers:
- Keep the result with the highest relevance score
- Tag with all providers: `[fold:agency-agent+fts5] 0.82 | path`
- Use the longest/richest snippet

## Replaces

| Old tool | Replaced by |
|----------|------------|
| `fold.search` (gateway RPC) | `context_search({ query: "..." })` with Fold sources |
| `search_query` (FTS5 tool) | `context_search({ keywords: "..." })` |
| `skills_search` (skills tool) | `context_search({ keywords: "..." })` -- skills always included |

Old tools remain registered for backwards compatibility. New code should use `context_search`.

## Key files

- `plugin/src/tools/context-search.ts` -- tool implementation
- `plugin/src/context-sources.ts` -- source CRUD, sync, agent defaults
- `plugin/src/db.ts` -- schema (`context_sources`, `agent_context_defaults` tables)
- `plugin/skills/context-search/SKILL.md` -- deferred skill (agent-facing reference)
- `planning/unified-context-search/README.md` -- design document
