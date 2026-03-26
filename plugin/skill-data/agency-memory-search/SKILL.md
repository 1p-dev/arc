---
name: agency-memory-search
description: "Memory systems: Engram (tiered markdown memory), Fold (semantic vector search), search indexer (FTS5), session index."
metadata:
  openclaw:
    emoji: "🧠"
disable-model-invocation: true
---

# Memory & Search

Four complementary systems for storing and retrieving knowledge: Engram (structured project memory), Fold (semantic code search), the search indexer (full-text search), and the session index (chat metadata).

## Engram (project memory)

Engram is a tiered markdown memory system stored in `engram/` within the project repo (committed to git). It converts work experience into structured knowledge that persists across sessions.

### Memory tiers

| Tier | Purpose | Limit | Management |
|------|---------|-------|------------|
| **Core** | Critical decisions and lessons. Never evicted | ~20 entries | Sleep only |
| **Conscious** | Active project context. Scanned before every response | 36 max | Engram agent |
| **Subconscious** | Background knowledge. Checked when topic feels familiar | 36 max | Engram agent |
| **Short-term** | Recent session context. FIFO | 36 max | Engram agent |
| **Archive** | Notable history that did not make Core | No hard limit | Sleep |

### File structure

```
engram/
  memory.md                    # Main memory file (all tiers, protocol, Fold projects table)
  concepts/                    # Structured knowledge
    apis/                      #   API references
    decisions/                 #   Architecture decisions
    problems/                  #   Known issues and fixes
    projects/                  #   Project-specific knowledge
    tools/                     #   Tool documentation
    workflows/                 #   Process documentation
  events/                      # Session logs
    2026/MM/DD.md              #   Per-day session summaries
  inbox/                       # Drop zone for new learnings
```

### Protocol (every session)

1. Load `engram/memory.md` at session start
2. Scan Conscious tier before every response
3. Check Subconscious if topic feels familiar
4. Search Fold (`memory_search`) before grepping source files
5. Read returned files for detail

### Engram agent

A CLI sub-agent that processes new learnings. Spawned via the Task tool with the engram agent config from `.claude/agents/engram.md`. Four operations:
- **Trim**: remove noise from input
- **Record**: write events to `events/`
- **Analyse**: extract concepts to `concepts/`
- **Update**: promote/demote entries across tiers

**Sleep**: periodic consolidation (nightly or session end). Reviews all tiers, promotes/demotes, archives stale entries.

### Per-agent memory

Each agent has its own `ENGRAM.md` at workspace root (role-specific template). Workers and coordinators have personal learning agents that process their own experiences. Main agent engram is project-scoped (shared).

### Hit tracking

When a memory is referenced, tell Engram: "Bump engram/path/to/file.md". Hits influence promotion during Sleep.

---

## Fold (semantic search)

Fold is a semantic indexing service that indexes workspace files into vector embeddings for meaning-based search. Backed by Qdrant vector database.

### How it works

1. Fold service watches workspace directories for file changes
2. Files are chunked and embedded into vectors
3. Queries are embedded and compared via cosine similarity
4. Returns ranked file paths with relevance scores

### Fold project slugs

| Project | Slug | Use for |
|---------|------|---------|
| Agency Agent | `agency-agent` | This workspace (UI, plugin, planning, engram) |
| OpenClaw | `openclaw` | OpenClaw agent framework (reference only) |

### Agent tools

| Tool | Purpose |
|------|---------|
| `fold_search` | Semantic search within an attached workspace |
| `fold_memories` | Browse Fold memories for a project |

### Gateway RPCs

`fold.status`, `fold.projects`, `fold.attach`, `fold.detach`, `fold.project`, `fold.stats`, `fold.reindex`, `fold.search`

### Infrastructure

- **Service**: port 3030, Docker container
- **Vector DB**: Qdrant (separate container)
- **LLM backend**: uses OpenClaw gateway for embeddings
- **Workspace attachment**: each workspace can link to one Fold project via `foldProjectId`

### Workspace attachment

See `agency-workspaces` child skill for details on how Fold attaches to workspaces.

---

## Search indexer (full-text search)

Standalone TypeScript service that indexes platform data into SQLite FTS5 for full-text search. Replaced Meilisearch + MySQL in 2026-03-23 (~490MB RAM freed, 485ms -> 30ms queries).

### What it indexes

7 document types: sessions, jobs, tasks, workspaces, agents, skills, and per-message content.

### How it works

1. Listens for domain events from the gateway (event-driven updates)
2. Indexes documents into SQLite with FTS5 virtual tables
3. Queries use FTS5 match syntax with BM25 ranking
4. UI sends queries via `search.query` gateway RPC (uses `parseMeiliFilter` for backwards compatibility)

### Features

- Incremental updates for all 7 doc types
- Soft-delete support for sessions
- Run tracking (scope/replace)
- Per-message document indexing
- `humaniseSessionKey` for channel sessions

### Infrastructure

- Docker container (`search-indexer` service)
- SQLite database with WAL mode
- FTS5 virtual tables with triggers for sync
- Domain events from gateway trigger re-indexing

---

## Session index

SQLite-backed metadata index for chat sessions. Enables fast filtering, searching, and pagination without parsing transcript files.

### What it stores

`{ sessionKey, agentId, title, messageCount, tokenCount, duration, firstMessageAt, lastMessageAt, isPinned, lastUsedAt }`

### Hooks

Updated via plugin hooks:
- `session_start` / `session_end` -- lifecycle events
- `before_message_write` -- message counting
- `llm_output` -- token counting

### Features

- Title sync/import from transcript
- Pin sync with UI
- Bulk re-index capability
- Slim mode (`minMessages`, `includeTotal` options)
- Chat history RPCs: fork, deleteMessage, rewind
- `humaniseSessionKey` for human-readable channel session names

### Gateway RPCs

`session_index.list` (with filtering, sorting, pagination), `session_index.get`, `session_index.update`, `session_index.reindex`, `session_index.fork`, `session_index.deleteMessage`, `session_index.rewind`

## Key files

- `engram/memory.md` -- main project memory
- `.claude/agents/engram.md` -- engram agent config
- `plugin/src/tools/fold-manager.ts` -- Fold integration
- `search-indexer/src/index.ts` -- search indexer entry
- `search-indexer/src/db.ts` -- SQLite schema and FTS5 setup
- `plugin/src/session-index.ts` -- session index implementation
- `engram/concepts/projects/search-indexer.md` -- search indexer reference
- `engram/concepts/projects/session-index.md` -- session index reference
