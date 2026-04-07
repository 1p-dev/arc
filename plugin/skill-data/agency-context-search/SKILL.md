---
name: agency-context-search
description: "Unified context search system: architecture, providers, source management, query modes."
metadata:
  openclaw:
    emoji: "🔍"
disable-model-invocation: true
---

# Unified Context Search System

`context_search` is the single entry point for all search and context retrieval. It replaces direct calls to `fold.search`, `search_query`, and `skills_search` with one tool that fans out to all sources in parallel.

## Providers

| Type | Provider | Query input | What it searches |
|------|----------|-------------|-----------------|
| Keyword | FTS5 | `keywords` (or `query` fallback) | 7 doc types: job, task, session, session_message, workspace_file, agent, skill |
| Keyword | Skills stemmer | `keywords` (or `query` fallback) | SKILL.md files via Snowball stemming |
| Semantic | Fold | `query` (natural language) | Source code, commits, agent memories per Fold project |

## Query routing

| Input provided | Semantic (Fold) | Keyword (FTS5, skills) |
|---------------|-----------------|----------------------|
| `query` only | Uses `query` | Uses `query` as keywords |
| `keywords` only | **Skipped** | Uses `keywords` |
| Both | Uses `query` | Uses `keywords` |

## Dynamic sources (Fold)

Fold projects are discovered from all configured endpoints, stored in `context_sources` table, and selected per-agent via `agent_context_defaults`. A platform may have hundreds of Fold projects across multiple endpoints; each agent selects which to include.

### Multi-endpoint support

Endpoints are configured in `env.vars`:
- `FOLD_URL` + `FOLD_TOKEN` -- default/local Fold instance
- `FOLD_ENDPOINTS` -- JSON array for additional remotes:
  `[{ "url": "https://fold.example.com", "tokenVar": "FOLD_REMOTE_TOKEN", "label": "remote" }]`

Each source's config stores the endpoint `url` and `tokenVar` (the name of the env var holding the API key). Credentials are never stored in the DB -- they are resolved from env vars at search time.

## Data model

**`context_sources`**: `id` (PK, e.g. `fold:agency-agent`), `type`, `name`, `description`, `config` (JSON: `{ slug, projectId, url, tokenVar }`), `createdAt`, `updatedAt`.

**`agent_context_defaults`**: `agentId` + `sourceId` (composite PK), `included`, `maxResults`, `priority`.

## Parameters

Search: `query`, `keywords`, `sources` (dynamic source IDs), `limit`, `timeout` (default 2000ms), `types` (FTS5 filter), `after`/`before` (ISO date -- time-range filter, disables skills search which has no timestamps), `providers: { fold, fts5, skills }` (per-provider limits, 0 = skip).

Management: `action` (`sources` / `sync` / `set_defaults`), `sourceIds`.

## Execution

Resolves sources (built-ins + agent defaults or explicit override), fans out via `Promise.allSettled` with per-provider timeout, deduplicates by file path, interleaves across providers for diversity, caps to limit. Errors and timeouts shown inline in results.

## Score banding (Fold)

Fold results use dynamic trimming based on score distribution rather than a hard cap. Results are grouped into bands by score proximity (gap > 0.05 starts a new band). Complete bands are returned until the soft cap (default 5) is reached -- bands are never split. If 9 results cluster at the same score, all 9 are returned. Hard ceiling of 10 per source. Tuning: `FOLD_BAND_WIDTH` (0.05), `FOLD_HARD_CEILING` (10), `DEFAULT_FOLD_LIMIT` (5).

## Key files

- `plugin/src/tools/context-search.ts` -- tool implementation
- `plugin/src/context-sources.ts` -- source CRUD, sync, agent defaults
- `plugin/src/db.ts` -- schema
- `plugin/skills/context-search/SKILL.md` -- force-loaded agent skill
- `planning/unified-context-search/README.md` -- design document
