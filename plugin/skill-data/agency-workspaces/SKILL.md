---
name: agency-workspaces
description: "Workspace types (named, agent, job), bootstrap files, protected paths, Fold semantic search attachment."
metadata:
  openclaw:
    emoji: "📁"
disable-model-invocation: true
---

# Workspaces

Three workspace concepts unified under the named workspaces model. Workspaces provide agents with file storage, bootstrap configuration, and optional Fold semantic search indexing.

## Workspace types

### 1. Named Workspaces (SQLite `workspaces` table)

Core entity: `{ id, slug, name, localPath, isDefault, isManual, agentId?, createdAt, updatedAt }`.

- **Default workspace** (`isDefault`): auto-created, stores job subdirectories
- **Manual workspace** (`isManual`): user-created via UI
- **Agent workspace** (`agentId`): registered for each agent
- Full file browser, cloud sync mounts, CRUD operations

### 2. Agent Workspaces

Physical directories at `~/.openclaw/workspaces/<agentId>`. Each agent gets its own workspace containing:

- Bootstrap files (AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md, USER.md, etc.)
- `engram/` directory for agent memory
- `ENGRAM.md` at workspace root (per-role template)
- `prompt-config.json` for prompt assembly control

**Bootstrap flow**:
1. Templates loaded from `plugin/workspace-templates/{main,worker,coordinator}/`
2. Files written via seed-once model (`writeIfMissing` using flag `wx` -- never overwrites existing)
3. Re-runs on every gateway restart for existing agents (fills missing files only)
4. `ensureAgentWorkspaces()` in `workspace-manager.ts` handles startup registration

### 3. Job Workspaces (basePath model)

Jobs do not create per-job named workspace DB entries. Instead, each job gets a subdirectory under the default workspace addressed via `basePath`.

- `Job.workspaces: WorkspaceRef[]` with `{ provider, uri, mountPath?, label?, workspaceId?, path? }`
- `resolveRef()` in `workspace-files.ts` combines `workspace.localPath + basePath`
- Primary workspace = `workspaces[0]` (implicit)
- Coordinator and planner skills pass `workspaceId` + `basePath` in spawn prompts

## Protected paths

Server-side enforcement via `getWorkspaceProtection()` / `isProtectedPath()` in `plugin/src/workspace.ts`.

Two protection modes:
- **`protectedPaths`** (recursive): entry + all children protected. Used for agent structural files: AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md, USER.md, HEARTBEAT.md, ENGRAM.md, MEMORY.md, `engram/`
- **`protectedExact`**: only the entry itself is protected, children are free. Used for `jobs/` on the default workspace (users can manage files within job directories)

The UI's `isPathProtected()` in `WorkspaceExplorer.tsx` handles both modes.

## Workspace discovery by agents

- **Coordinator**: full workspace list via `buildJobSystemPrompt()` on first turn
- **Task worker**: filtered subset via `buildTaskWorkerContext()`, only sees workspaces matching `task.workspaceIndexes`
- **Agent's own workspace**: `agents.list[].workspace` in `openclaw.json`, set as CWD

## Fold attachment

Workspaces can have a Fold project attached for semantic code search. Fold indexes workspace files into vector embeddings (via Qdrant).

### How it works

1. **Attach**: call `fold.attach` gateway RPC with `{ workspaceId, foldProjectId }`. Sets `foldProjectId` on the workspace record.
2. **Index**: Fold service watches for file changes and indexes into embeddings. Reindex via `fold.reindex` RPC.
3. **Search**: agents call `fold_search` tool (or `fold.search` gateway RPC) with a natural-language query. Returns ranked file paths with relevance scores.
4. **Detach**: call `fold.detach` to remove the link.

### Fold project IDs

Each Fold project has a slug (e.g. `agency-agent`, `openclaw`). The mapping lives in `engram/memory.md` under the "Fold projects" table.

### Gateway RPCs

| Method | Purpose |
|--------|---------|
| `fold.status` | Health check and version |
| `fold.projects` | List all Fold projects |
| `fold.attach` | Attach a Fold project to a workspace |
| `fold.detach` | Detach Fold from a workspace |
| `fold.project` | Get project details |
| `fold.stats` | Get project statistics |
| `fold.reindex` | Trigger reindex |
| `fold.search` | Semantic search within a project |

### Agent tools

| Tool | Purpose |
|------|---------|
| `fold_search` | Semantic search across attached workspace |
| `fold_memories` | Browse Fold memories |
| `search_query` | Full-text search via the search indexer (SQLite FTS5) |

### UI

`FoldPanel.tsx` in the workspace explorer provides attach/detach, search, reindex, and stats display.

### Infrastructure

- **Fold service**: runs on port 3030, backed by Qdrant vector database
- **Docker**: `fold` and `qdrant` services in `deploy/docker-compose.yml`
- **LLM provider**: uses the OpenClaw gateway as its LLM backend for embedding generation

## Workspace pinning

Workspaces can be pinned for quick access:
- `isPinned` and `lastUsedAt` columns
- `workspaceSetPinned` / `workspaceTouch` / `workspaceAutoPinMain` gateway RPCs
- Default workspace and main agent workspace are auto-pinned on startup

## Cloud sync

Workspaces can mount cloud storage via rclone + OAuth relay:
- Configured per-workspace
- OAuth credentials live on the Cloudflare relay
- `RELAY_SECRET` and `RELAY_CALLBACK_URL` env vars required in Docker

## Key files

- `plugin/src/workspace.ts` -- workspace CRUD, protection, file operations
- `plugin/src/workspace-manager.ts` -- startup registration, ensure defaults
- `plugin/src/agent-workspace-bootstrap.ts` -- template writing, engram setup
- `plugin/workspace-templates/` -- bootstrap file templates per role
- `plugin/src/tools/fold-manager.ts` -- Fold integration tools
- `ui/src/components/workspace/FoldPanel.tsx` -- Fold UI panel
- `engram/concepts/projects/workspace-architecture.md` -- detailed reference
