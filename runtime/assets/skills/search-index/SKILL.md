---
name: search-index
description: "Full-text search across jobs, tasks, sessions, chat messages, workspace files, agents, skills, and configuration. Tools for querying, checking status, and triggering reindexes."
metadata:
  {"player-one": {"summary": "The full-text search tools over jobs, tasks, sessions, chat messages, workspace files, agents, skills and configuration (`search_query`, status, reindex). For finding something by keyword or fixing indexing; tuning a `context_search` call is `search-router`.", "emoji": "🔍", "always": true}}
disable-model-invocation: true
---

# Full-Text Search Index

The search index provides fast full-text search across all indexed content: jobs, tasks, sessions, chat messages, workspace files, agents, skills, and configuration. It is powered by Meilisearch and updated automatically via domain events and periodic reindexes. Results are ranked by relevance with recency as a tiebreaker -- newer content surfaces first among equally relevant matches.

## When to use

- Finding jobs, tasks, or files by keyword
- Searching past conversations and chat messages
- Finding what an agent said or discussed in previous sessions
- Locating agents, skills, or configuration by name or content
- Checking whether content has been indexed
- Diagnosing indexing issues
- Forcing a reindex after bulk changes

## Tools

### search_query

Full-text search across all indexed content. Returns ranked results with highlighted matches.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| q | string | yes | Search query string |
| type | string | no | Filter by document type (see types below) |
| filter | string | no | Meilisearch filter expression |
| limit | number | no | Max results (1-100, default 25) |
| offset | number | no | Pagination offset (default 0) |

**Document types:**

| Type | Content |
|------|---------|
| `job` | Job title, description, and metadata |
| `task` | Task title, instructions, and output |
| `session` | Session title, agent, and transcript summary |
| `session_message` | Individual chat messages (user and assistant turns) |
| `workspace_file` | Files in workspaces (text content indexed) |
| `agent` | Agent definitions and configuration |
| `player_one_skill` | Skill definitions |
| `player_one_config` | Runtime configuration files (`1p.json`) |

**Filter examples:**
- `type = "job"` -- only jobs
- `type = "session_message"` -- only chat messages
- `scope_key = "job:abc123"` -- documents belonging to a specific job
- `scope_key = "session:my-session-key"` -- messages from a specific session
- `type = "workspace_file" AND scope_key = "workspace_files:ws-id"` -- files in a specific workspace
- `agent_id = "coder"` -- documents related to a specific agent

### search_index_status

Check the health and statistics of the search index. No parameters.

Returns:
- **configured** -- whether the search indexer URL is set
- **ok** -- whether the indexer is reachable
- **documents** -- total count, last indexed timestamp, counts by type
- **runs** -- total sync runs, success/failure counts, latest run details
- **watchers** -- file watcher count, workspace count, watched roots

### search_reindex

Trigger a full reindex of all content. No parameters.

This re-reads all sources (plugin database, runtime config) and syncs them to the search index. Documents that haven't changed are skipped. Stale documents are removed.

Returns the run ID and counts of indexed/deleted documents, or `skipped: true` if nothing changed.

## Typical workflows

### Search for content

```
1. search_query(q: "deployment script")                        → find matching documents
2. search_query(q: "nginx", type: "workspace_file")            → search only workspace files
3. search_query(q: "email", limit: 5)                          → quick top-5 results
4. search_query(q: "OAuth refresh", type: "session_message")   → find past conversations about a topic
5. search_query(q: "coder", type: "session")                   → find sessions involving an agent
```

### Check index health

```
1. search_index_status()  → check document counts, recent runs, watcher status
```

### Force reindex

```
1. search_reindex()       → trigger full reindex, returns counts
2. search_index_status()  → verify the run completed
```

## How indexing works

Content enters the search index through two paths:

1. **Domain events** -- when jobs, tasks, or workspace files change, the event system pushes incremental updates to the search indexer via the `/ingest/replace` endpoint. Each update is scoped (e.g. `job:abc123`) so only the affected documents are replaced.

2. **Periodic full reindex** -- every 12 hours (and on file watcher triggers), a full reindex collects all documents from the plugin database and runtime config, compares them against the existing index using staleness keys and content hashes, and only upserts documents that have actually changed.

## Important

- The search index is separate from Fold semantic search. This index does keyword/full-text matching; Fold does embedding-based semantic search. Use both for comprehensive results.
- File watchers monitor workspace directories for changes and trigger reindexes. If watchers report errors, check that the workspace paths exist and are accessible.
- The search indexer must be running (`SEARCH_INDEXER_URL` configured) for any of these tools to work. Call `search_index_status` to verify.
