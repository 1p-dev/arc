---
name: fold-tools
parent: fold-api
description: "Arc's Fold layer: the fold_status and fold_indexing tools, fold.* runtime RPC methods, the context_search tool, and workspace-attachment state. Use for runtime controls, workspace binding, container path mapping, relocation, or the difference between Arc and the raw Fold API."
metadata:
  player-one:
    emoji: "🔧"
tier: deferred
tags: [fold, player-one, runtime, workspace, attach, detach, tools]
disable-model-invocation: true
---

# Fold on Arc: tools, gateway methods, and workspace state

The `fold-api-*` skills cover the raw Fold HTTP API. This skill covers the **Arc-specific** layer on top: how the platform reaches Fold, and the workspace-attachment bookkeeping the runtime keeps that the raw API knows nothing about.

## The three ways Fold gets reached on Arc

| Caller | Path | Use it for |
|---|---|---|
| **UI / device client** | `fold.*` runtime RPC methods (WebSocket) | What the Control UI calls. The runtime does auth, path translation, and DB write-back for you. |
| **Agent, semantic query** | the `context_search` tool | The normal first stop for "where is X?" or "how does Y work?". See the `player-one-context-search` skill and the `context-sources` skill. |
| **Agent, runtime read/control** | the `fold_status` tool and the `fold_indexing` tool | Health, indexed counts, token usage, pause, resume, incremental indexing and confirmed full re-index. See the `fold-api-runtime` skill. |
| **Agent, direct API work** | Fold HTTP API | Raw search, project administration or memory writes. See the `fold-api-*` child skills. |

The `fold_status` tool and the `fold_indexing` tool are the supported agent runtime surface. They use an opaque Arc `runtime_id` and never expose credentials or endpoints. Agents have no tool that attaches or detaches a workspace. Indexing a workspace is the operator's choice: they press **Index this workspace** on the workspace's Knowledge tab (`/workspaces/<id>?tab=knowledge`), which calls `fold.attach` and keeps Arc's binding state in sync. When the operator wants a workspace searchable, send them there; durable knowledge an agent keeps belongs in a Memory Space instead. Detaching has no button: it deletes the index, so it is done with `fold.detach` only on the operator's explicit request.

## Workspace attachment state (the part the raw API can't see)

`workspace_get` does **not** return Fold fields -- it looks like no Fold is attached even when one is. The authoritative source is the `workspaces` table in `<state-dir>/jobs/orchestration.db`, using the State directory from your system prompt. Relevant columns: `id`, `slug`, `name`, `localPath`, `agentId`, `kind`, `foldProjectId`, `foldSubdir`. Read with `sqlite3`.

Interpretation:

- `foldProjectId` null / empty -> **no Fold attached**
- `foldProjectId` set, `foldSubdir` null / empty -> **legacy root attachment** (indexes the whole workspace)
- `foldProjectId` set, `foldSubdir = 'fold'` -> **correct subdir attachment** (indexes only `<workspace>/fold/`)

`fold.attach` / `fold.detach` keep this table in sync for you -- prefer them to touching it by hand (see below).

## Attaching and detaching (use `fold.attach` / `fold.detach`, not raw SQL)

These two runtime methods do the whole operation atomically, which is exactly why you reach for them instead of scripting it:

- **`fold.attach`** creates the Fold project rooted at the workspace's `fold/` subdir, translates the container path, writes `foldProjectId` + `foldSubdir = 'fold'` back to the `workspaces` row, and starts indexing. Idempotent per workspace.
- **`fold.detach`** cancels jobs, deletes the project and its index, and clears those columns. Destructive -- confirm with the operator first.

**Don't** create a project with a raw `POST /projects` and then hand-patch the `workspaces` table with `sqlite3`: that re-implements `fold.attach` by hand, and a half-applied pair (project created but columns unwritten, or deleted but columns still set) leaves the runtime and UI pointing at a dead project. Re-attaching cleanly is just detach-then-attach -- there is no separate SQL dance.

After an attach, fix the project's other stored references: the `memory_systems` registry row (`fold_project` / `fold_project_id` -- re-bind with `memory_system_register`, though `memory_system_attach_fold` now verifies and heals a stale/half binding itself) and the "Related Fold projects" list in `AGENTS.md` if the workspace tracks code repos.

Reading the columns with `sqlite3 ... SELECT` is fine, and often necessary -- `workspace_get` omits them, so it's the only way to see attachment state. It's hand-**writing** them that the runtime methods exist to prevent.

## Moving an indexed directory without re-indexing

`root_path` is immutable, so moving a Fold-indexed dir used to mean detach + re-attach -- a **full re-index**. It no longer does. Fold's `POST /projects/:id/relocate` (see `fold-api-projects`) swaps `root_path` as a **metadata-only** op (memories key on `slug + relative path`), preserving every memory and vector -- nothing re-embedded.

For a **memory system**, the agent-callable **`fold_relocate`** tool wraps it: given the system `slug` + its `new_system_root` (and `new_workspace_path`), it relocates the Fold project (via the container-translated `<new_system_root>/memory/` path) **and** carries the registry `workspace_path`/`system_root` + the full Fold binding through in the same call -- so the row keeps its `fold_project_id`. Move the files **first**; it errors `new_root_missing` rather than relocate onto an empty path, and `fold_not_bound` if the system has no project yet -- for that case use **`memory_system_attach_fold`** (creates a fresh project at `<system_root>/memory/`, collision-safe slugs, stores the binding; on an already-bound system it verifies the binding and heals a broken/stale/half one). It moves only an index this instance made for that system and nothing else here holds: a project shared with a Workspace, another Space or a Fold source is refused `fold_relocate_claimed`, one the system was bound to rather than made for `fold_relocate_not_made_here`, and the refusal's step (register the system at its new root, then `memory_system_attach_fold`) gives it an index of its own and leaves that project as it is. Never detach+recreate to move an indexed system. Default is metadata-only; pass `reindex: true` only if files changed in the move. `migrate-memory-systems` is the full move procedure.

**Why the move is safe from the watcher.** The workspace-watcher only notifies Fold for **workspace-level** attachments (`workspaces.foldProjectId`, and only inside `foldSubdir`). A memory system binds on the `memory_systems` row, never `workspaces.foldProjectId`, so moving its directory fires **zero** notify-changes here -- no pause needed. The one exception: a legacy engram physically inside an agent's watched `fold/` subtree -- moving that DOES notify the agent's corpus project (a correct incremental prune, not corruption).

## Auto-attach

If an agent with its own agent-workspace (`workspaces.kind = 'agent'`) calls `context_search` with no Fold sources configured, the tool checks for an attached project and auto-attaches it as a default. Boot also best-effort auto-attaches Fold to agent workspaces when `FOLD_URL` is set. So a brand-new agent usually gets Fold without a manual attach. `context-sources` covers managing which projects feed `context_search`.

That auto-attach is specific to agent Workspaces. Project default and ordinary standalone Workspaces remain unbound by design unless the operator explicitly chooses to index their files. Memory Spaces are the usual durable semantic store and maintain their own Fold bindings, even when their files live inside a Workspace.

## Container path mapping

The runtime and Fold run in separate containers with different mounts to the same files. `FOLD_WORKSPACE_PREFIX` tells the runtime how to translate a workspace path into the Fold-visible path.

| Container | Mount | Example path |
|---|---|---|
| player-one | `.docker-volumes/player-one` -> `/home/node/.1p` | `/home/node/.1p/workspaces/my-project` |
| fold | `.docker-volumes/player-one/workspaces` -> `/data/workspaces` | `/data/workspaces/my-project` |

When `FOLD_WORKSPACE_PREFIX` is set (e.g. `/data/workspaces`), `fold.attach` translates the workspace's local path to the Fold-visible path automatically. Without it, the raw container path is sent and will fail if the containers mount differently. When you create a project by hand over the HTTP API, you must supply the **Fold-visible** `root_path` yourself.

## `fold.*` runtime methods (UI reference)

These are the WebSocket RPC methods the Control UI calls. Each is a thin wrapper over the HTTP endpoints in the `fold-api-*` skills.

| Method | Params | Does |
|---|---|---|
| `fold.attach` | workspaceId, slug?, name?, description?, include?, exclude? | Create project + start indexing. Idempotent per workspace. Registers a webhook for remote repos. |
| `fold.detach` | workspaceId | Delete project + all data. **Destructive.** |
| `fold.update` | workspaceId, name?, description?, include?, exclude?, project_group? | Update settings (include/exclude **replace**, and queue a reindex). |
| `fold.reindex` | workspaceId, force? | Queue indexing. Default is **Index changes** and skips unchanged files. `force: true` is a full re-index and must follow an indexed-scale token warning. Async, returns a job id. |
| `fold.sync` | workspaceId | Pull new commits for a remote workspace and index the diff. |
| `fold.status` | -- | Whether Fold is configured and reachable. |
| `fold.runtime.list` | refresh? | Deduplicated accessible runtime inventory and Arc associations. |
| `fold.runtime.health` | runtime_ids? | Sanitised health, counts, skipped-file counts by reason, pause phase and current job token amount. |
| `fold.runtime.usage` | runtime_ids?, range?, from?, until? | Per-item and aggregate persisted usage. |
| `fold.runtime.pause` | runtime_ids? or all, until?, operation_id? | Durable one-item or bulk pause with itemised results. |
| `fold.runtime.resume` | runtime_ids? or all, operation_id? | One-item or bulk resume with itemised results. |
| `fold.runtime.reindex` | runtime_id, force?, confirm_full_reindex? | Verified effective indexing mode and pre-action scale. |
| `fold.health` | workspaceId | Full health: db counts, vector sync status, job counts, filesystem, indexing state, issues. |
| `fold.project` | workspaceId | Project record: id, slug, name, provider, root_path, patterns, memory_count. |
| `fold.stats` | workspaceId | Index stats: memories by type/source, links, vectors, and skipped files by reason (fold 0.5.50+). |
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

Indexing uses language and semantic tokens. A full re-index processes the whole item, so the spend scales with its size. Use the `fold_status` tool to show the indexed scale and the `fold_indexing` tool to apply the required confirmation. For pause behaviour and persisted usage, see the `fold-api-runtime` skill. For the live header gauge, see the `player-one-gateway-usage` skill.
