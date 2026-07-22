---
name: fold-tools
parent: fold-api
description: "Easy's own Fold surfaces: the `fold.*` gateway RPC methods the UI calls, the `context_search` tool agents use, and the workspace-attachment state stored in the gateway DB (`foldProjectId`/`foldSubdir`). Use when attaching or detaching Fold to a workspace, reading whether a workspace has Fold, mapping container paths, or understanding the difference between the gateway methods and the raw HTTP API. Trigger on 'attach fold to a workspace', 'detach fold', 'does this workspace have fold', 'foldProjectId', 'fold gateway method', 'fold workspace prefix', 'reattach fold subdir', 'relocate fold project', 'move an indexed directory without re-index', 'fold_relocate'."
metadata:
  openclaw:
    emoji: "🔧"
tier: deferred
tags: [fold, easy, gateway, workspace, attach, detach, tools]
disable-model-invocation: true
---

# Fold on Easy: tools, gateway methods, and workspace state

The `fold-api-*` skills cover the raw Fold HTTP API. This skill covers the **Easy-specific** layer on top: how the platform reaches Fold, and the workspace-attachment bookkeeping the gateway keeps that the raw API knows nothing about.

## The three ways Fold gets reached on Easy

| Caller | Path | Use it for |
|---|---|---|
| **UI / device client** | `fold.*` gateway RPC methods (WebSocket) | What the Control UI calls. The gateway does auth, path translation, and DB write-back for you. |
| **Agent, semantic query** | `context_search` tool | The normal first stop for "where is X / how does Y". Fans out to Fold + memory + FTS + skills. See `easy-context-search`, `context-sources`. |
| **Agent, direct control** | Fold HTTP API (`curl`) | When you need raw search / reindex / write control. See the `fold-api-*` skills. |

Agents have **no tool that invokes the `fold.*` gateway methods**, and attaching or detaching a workspace is genuinely an operator action -- the Control UI's Fold panel, or an operator driving `fold.attach` / `fold.detach`, which keep the `workspaces` table in sync. From an agent: `context_search` for queries, `curl` for raw search/reindex, and for attach/detach defer to the operator (or rely on auto-attach, below). The gateway-method tables below are the reference for what those HTTP endpoints wrap.

## Workspace attachment state (the part the raw API can't see)

`workspace_get` does **not** return Fold fields -- it looks like no Fold is attached even when one is. The authoritative source is the `workspaces` table in the gateway's SQLite DB at `~/.openclaw/jobs/orchestration.db` (`<state-dir>/jobs/orchestration.db`). Relevant columns: `id`, `slug`, `name`, `localPath`, `agentId`, `kind`, `foldProjectId`, `foldSubdir`. Read with `sqlite3`.

Interpretation:

- `foldProjectId` null / empty -> **no Fold attached**
- `foldProjectId` set, `foldSubdir` null / empty -> **legacy root attachment** (indexes the whole workspace)
- `foldProjectId` set, `foldSubdir = 'fold'` -> **correct subdir attachment** (indexes only `<workspace>/fold/`)

`fold.attach` / `fold.detach` keep this table in sync for you -- prefer them to touching it by hand (see below).

## Attaching and detaching (use `fold.attach` / `fold.detach`, not raw SQL)

These two gateway methods do the whole operation atomically, which is exactly why you reach for them instead of scripting it:

- **`fold.attach`** creates the Fold project rooted at the workspace's `fold/` subdir, translates the container path, writes `foldProjectId` + `foldSubdir = 'fold'` back to the `workspaces` row, and starts indexing. Idempotent per workspace.
- **`fold.detach`** cancels jobs, deletes the project and its index, and clears those columns. Destructive -- confirm with the operator first.

**Don't** create a project with a raw `POST /projects` and then hand-patch the `workspaces` table with `sqlite3`: that re-implements `fold.attach` by hand, and a half-applied pair (project created but columns unwritten, or deleted but columns still set) leaves the gateway and UI pointing at a dead project. Re-attaching cleanly is just detach-then-attach -- there is no separate SQL dance.

After an attach, fix the project's other stored references: the `memory_systems` registry row (`fold_project` / `fold_project_id` -- re-bind with `memory_system_register`, though `memory_system_attach_fold` now verifies and heals a stale/half binding itself) and the "Related Fold projects" list in `AGENTS.md` if the workspace tracks code repos.

Reading the columns with `sqlite3 ... SELECT` is fine, and often necessary -- `workspace_get` omits them, so it's the only way to see attachment state. It's hand-**writing** them that the gateway methods exist to prevent.

## Moving an indexed directory without re-indexing

`root_path` is immutable, so moving a Fold-indexed dir used to mean detach + re-attach -- a **full re-index**. It no longer does. Fold's `POST /projects/:id/relocate` (see `fold-api-projects`) swaps `root_path` as a **metadata-only** op (memories key on `slug + relative path`), preserving every memory and vector -- nothing re-embedded.

For a **memory system**, the agent-callable **`fold_relocate`** tool wraps it: given the system `slug` + its `new_system_root` (and `new_workspace_path`), it relocates the Fold project (via the container-translated `<new_system_root>/memory/` path) **and** carries the registry `workspace_path`/`system_root` + the full Fold binding through in the same call -- so the row keeps its `fold_project_id`. Move the files **first**; it errors `new_root_missing` rather than relocate onto an empty path, and `fold_not_bound` if the system has no project yet -- for that case use **`memory_system_attach_fold`** (creates a fresh project at `<system_root>/memory/`, collision-safe slugs, stores the binding; on an already-bound system it verifies the binding and heals a broken/stale/half one). Never detach+recreate to move an indexed system. Default is metadata-only; pass `reindex: true` only if files changed in the move. `migrate-memory-systems` is the full move procedure.

**Why the move is safe from the watcher.** The workspace-watcher only notifies Fold for **workspace-level** attachments (`workspaces.foldProjectId`, and only inside `foldSubdir`). A memory system binds on the `memory_systems` row, never `workspaces.foldProjectId`, so moving its directory fires **zero** notify-changes here -- no pause needed. The one exception: a legacy engram physically inside an agent's watched `fold/` subtree -- moving that DOES notify the agent's corpus project (a correct incremental prune, not corruption).

## Auto-attach

If an agent with its own agent-workspace (`workspaces.kind = 'agent'`) calls `context_search` with no Fold sources configured, the tool checks for an attached project and auto-attaches it as a default. Boot also best-effort auto-attaches Fold to agent workspaces when `FOLD_URL` is set. So a brand-new agent usually gets Fold without a manual attach. `context-sources` covers managing which projects feed `context_search`.

That auto-attach is specific to agent Workspaces. Project default and ordinary standalone Workspaces remain unbound by design unless the operator explicitly chooses to index their files. Memory Spaces are the usual durable semantic store and maintain their own Fold bindings, even when their files live inside a Workspace.

## Container path mapping

The gateway and Fold run in separate containers with different mounts to the same files. `FOLD_WORKSPACE_PREFIX` tells the gateway how to translate a workspace path into the Fold-visible path.

| Container | Mount | Example path |
|---|---|---|
| agency-agent | `.docker-volumes/openclaw` -> `/home/node/.openclaw` | `/home/node/.openclaw/workspaces/my-project` |
| fold | `.docker-volumes/openclaw/workspaces` -> `/data/workspaces` | `/data/workspaces/my-project` |

When `FOLD_WORKSPACE_PREFIX` is set (e.g. `/data/workspaces`), `fold.attach` translates the workspace's local path to the Fold-visible path automatically. Without it, the raw container path is sent and will fail if the containers mount differently. When you create a project by hand over the HTTP API, you must supply the **Fold-visible** `root_path` yourself.

## `fold.*` gateway methods (UI reference)

These are the WebSocket RPC methods the Control UI calls. Each is a thin wrapper over the HTTP endpoints in the `fold-api-*` skills.

| Method | Params | Does |
|---|---|---|
| `fold.attach` | workspaceId, slug?, name?, description?, include?, exclude? | Create project + start indexing. Idempotent per workspace. Registers a webhook for remote repos. |
| `fold.detach` | workspaceId | Delete project + all data. **Destructive.** |
| `fold.update` | workspaceId, name?, description?, include?, exclude?, project_group? | Update settings (include/exclude **replace**, and queue a reindex). |
| `fold.reindex` | workspaceId, force? | Queue a reindex. Default is **incremental** (skips unchanged files, cheap). `force: true` is a **full rebuild** -- re-summarises every file, so the token cost scales with the index size. The UI's Reindex button sends `force: true` and gates it behind a confirmation that shows how many memories will be re-summarised. Async, returns a job id. |
| `fold.sync` | workspaceId | Pull new commits for a remote workspace and index the diff. |
| `fold.status` | -- | Whether Fold is configured and reachable. |
| `fold.health` | workspaceId | Full health: db counts, vector sync status, job counts, filesystem, indexing state, issues. |
| `fold.project` | workspaceId | Project record: id, slug, name, provider, root_path, patterns, memory_count. |
| `fold.stats` | workspaceId | Index stats: memories by type/source, links, vectors. |
| `fold.search` | workspaceId, query, limit?, min_score?, source?, tags?, author?, created_after?, created_before? | Semantic search (the UI search box). |
| `fold.memories` | workspaceId, limit?, offset?, source?, author?, tags?, q?, sort_by?, sort_dir? | Browse memories without a query. |
| `fold.context` | workspaceId, memoryId, depth? | A memory plus its linked + vector-similar neighbours. |
| `fold.bootstrap` | token, email, name | First-admin bootstrap on a fresh instance (one-time). |
| `fold.tokens.{list,create,revoke}` | workspaceId (+ name/project_ids/tokenId) | Manage API tokens for the current user. |

Notes that bite:

- **Always resolve workspace UUIDs first.** `fold.*` methods take workspace **UUIDs**, not slugs/names. List workspaces to get the UUID.
- `fold.attach` is idempotent -- calling it on an attached workspace returns the existing project.
- Reindex is asynchronous: returns a job id immediately, work happens in the background.
- Safety ignores always apply on top of user excludes and can't be overridden (`node_modules`, `.git`, build dirs, binaries, lock files, etc.). Include/exclude: max 200 patterns, max 500 chars each, valid glob only.

## Token cost

Every method that triggers indexing spends LLM tokens (summaries + embeddings). `fold.reindex` with `force: true` is the big one -- it re-summarises the **whole** index in a single pass, so the spend scales with its size. Read `fold.stats` first and tell the operator how many memories will be re-summarised before forcing. For pausing/throttling that spend, and for explaining the gateway-clients plug icon to a user, see `fold-api-troubleshooting` and `easy-gateway-usage`.
