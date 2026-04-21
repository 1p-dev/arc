---
name: agency-workspaces
description: "Workspace types, file tools, protected paths, Fold attachment, cloud sync. Read when working with files or understanding workspace architecture."
metadata:
  openclaw:
    emoji: "📁"
disable-model-invocation: true
---

# Workspaces

Workspaces are managed directories on the server. Whenever a task involves files -- cloning a repository, building a website, writing documents, storing data, producing output -- use a workspace. Three workspace concepts are unified under the named workspaces model, providing agents with file storage, bootstrap configuration, and optional Fold semantic search indexing.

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

## Workspace tools

### Discovery

- `workspace_list` -- list all workspaces (IDs, names, paths, types)
- `workspace_get(workspaceId)` -- get details of a single workspace

### File operations

- `workspace_list_files(workspaceId, path?)` -- list directory contents
- `workspace_read_file(workspaceId, path)` -- read a file (text or base64)
- `workspace_write_file(workspaceId, path, content)` -- write or overwrite a file
- `workspace_search(workspaceId, query, path?)` -- search file names and content

### Visibility

- `workspace_preview(workspaceId, path, mode?)` -- open a single workspace file in a live preview pane beside the chat. The preview updates automatically when the file changes. Use `mode="wide"` for HTML pages, dashboards, or documents that benefit from more screen space (collapses sidebar, gives preview 80% of screen). Default mode is `"standard"` (60/40 split).
- `preview_url(url)` -- open any URL in the operator's iframe preview pane (always wide mode). Use for running websites, dev servers, deployed pages, or any URL the operator's browser can reach.
- `workspace_show(workspaceId, path?)` -- open the workspace file browser in the operator's UI. Use when the operator needs to browse multiple files.

### Management

- `workspace_create(name, description?)` -- create a new workspace
- `workspace_delete(workspaceId)` -- remove a workspace record (cannot delete default or agent workspaces)

### Repair

- `job_workspace_repair(jobId)` -- check and repair broken workspace links on a job

### Bash fallback

For operations not covered by tools (rename, delete individual files, move), use bash with the workspace `localPath` from `workspace_list` or `workspace_get`.

## Workspace links in chat

Make file references clickable using workspace links:

```markdown
[report.md](workspace://workspaceId/reports/report.md)
[src/](workspace://workspaceId/src/)
[My Project](workspace://workspaceId)
```

Format: `[label](workspace://workspaceId/path)` -- renders as clickable cards that open the workspace file browser.

## Live preview

The `workspace_preview` tool opens a file in a live preview pane beside the chat. The pane updates automatically when the file changes -- no need to call preview again after edits.

### Standard vs wide mode

- **Standard** (`mode="standard"`, default): preview takes ~40% of screen, chat keeps ~60%. Good for code files, markdown, images.
- **Wide** (`mode="wide"`): preview takes ~80% of screen, sidebar collapses, chat input goes edge-to-edge. Best for HTML pages, dashboards, data visualisations, documents.

### Write-then-preview pattern

The most common pattern: write a file, then open it in preview. The operator sees the result immediately and can ask for changes. Subsequent writes to the same file refresh the preview automatically -- do not call `workspace_preview` again unless you need to change the mode or switch to a different file.

```
workspace_write_file(id, "dashboard.html", content)
workspace_preview(id, "dashboard.html", "wide")
// ... operator asks for changes ...
workspace_write_file(id, "dashboard.html", updatedContent)
// preview refreshes automatically, no second preview call needed
```

### When to use wide mode -- MANDATORY triggers

**Always** open wide preview when:
- The user asks to edit a document, letter, report, article, or any text content → `workspace_preview` with `mode="wide"`
- The user asks to make a website, page, landing page, or web app → `preview_url` (always wide, serves the directory)
- The user says "use a canvas", "can we edit together", "let's work on this together", or similar collaborative phrasing → `workspace_preview` with `mode="wide"`
- The user asks to build a dashboard, visualisation, or interactive demo → `preview_url` if multi-file, `workspace_preview` with `mode="wide"` if single HTML
- Any task where the output is a document or page the user will read, review, or iterate on

This is not optional. These triggers always result in wide preview mode.

### Choosing between workspace_preview and preview_url

- **Single file** (one `.html`, `.md`, or text file): use `workspace_preview` with `mode="wide"`
- **Running website or web app** (served at a URL — dev server, deployed site, hosted page): use `preview_url(url)` — opens the URL in an iframe

### Document editing rules

When editing documents or text (markdown, HTML articles, reports, letters):
- The preview pane automatically applies readable width constraints (720px max-width, centred) for markdown and text files in wide mode. No special styling needed from the agent.
- For HTML files, include your own readable width styling (e.g. `max-width: 720px; margin: 0 auto; padding: 2rem;`) since HTML controls its own layout.
- Use clean, readable typography. The preview pane is the user's editing surface -- treat it like a word processor.
- After the first write+preview, all subsequent edits auto-refresh. Keep iterating without re-calling preview.

### When to use standard mode

Use standard mode (or omit mode) only for:
- Code files the operator wants to glance at while chatting
- Images, PDFs, small previews
- Quick file checks where the operator does not need to focus on the preview

### Important

- Always call `workspace_list` first to get the real workspace ID. Never pass a name or slug as workspaceId.
- The preview pane has refresh, toggle-mode, and close controls. The operator can switch between standard and wide themselves.
- In wide mode, the operator can restore the sidebar via the panel icon in the header.

## Typical workflow

```
1. workspace_list                          -> find existing workspaces
2. workspace_create("my-project")          -> create if needed
3. workspace_write_file(id, "index.html", content)  -> write files
4. workspace_list_files(id)                -> verify contents
5. workspace_search(id, "TODO")            -> find specific content
6. workspace_read_file(id, "config.json")  -> read files back
7. workspace_preview(id, "index.html", "wide") -> preview single file
8. preview_url("https://example.com")       -> show running site in iframe
9. workspace_show(id, "src/")              -> open browser for operator
```

**Re-use before creating**: always call `workspace_list` first. Only create a new workspace when no suitable one exists.

## Important

- **Workspace IDs are opaque identifiers, not words.** Every workspace tool parameter called `workspaceId` expects the actual `id` value from the `workspaces` table (a UUID or similar opaque string). **NEVER** pass a human-readable name, slug, or descriptive word as a workspace ID. Always call `workspace_list` first, find the workspace you need, and use the `id` field from the result. This is especially critical for `workspace_preview` -- passing a word instead of a real ID will silently fail or open nothing. If you do not have a workspace ID, call `workspace_list` to get one. No exceptions.
- Always prefer workspace tools over raw bash for file operations. Tools integrate with the UI and trigger real-time updates.
- Keep workspaces tidy. Use clear directory structures and meaningful file names.
- Do not create throwaway workspaces for temporary files. Use your agent workspace instead.

## Key files

- `plugin/src/workspace.ts` -- workspace CRUD, protection, file operations
- `plugin/src/tools/workspace-files.ts` -- workspace tool implementations
- `plugin/src/workspace-manager.ts` -- startup registration, ensure defaults
- `plugin/src/agent-workspace-bootstrap.ts` -- template writing, engram setup
- `plugin/workspace-templates/` -- bootstrap file templates per role
- `plugin/src/tools/fold-manager.ts` -- Fold integration tools
- `ui/src/components/workspace/FoldPanel.tsx` -- Fold UI panel
- `engram/concepts/projects/workspace-architecture.md` -- detailed reference
