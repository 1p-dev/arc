---
name: fold-tools
parent: fold-api
description: "Easy's own Fold surfaces: the `fold.*` gateway RPC methods the UI calls, the `context_search` tool agents use, and the workspace-attachment state stored in the gateway DB (`foldProjectId`/`foldSubdir`). Use when attaching or detaching Fold to a workspace, reading whether a workspace has Fold, mapping container paths, or understanding the difference between the gateway methods and the raw HTTP API. Trigger on 'attach fold to a workspace', 'detach fold', 'does this workspace have fold', 'foldProjectId', 'fold gateway method', 'fold workspace prefix', 'reattach fold subdir'."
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
| **Agent, direct control** | Fold HTTP API (`curl`) | When you need raw search/write/reindex/attach control. See the `fold-api-*` skills. |

Agents have **no tool that invokes the `fold.*` gateway methods** -- "call `fold.attach`" is UI-only advice. From an agent, either use `context_search` (queries) or `curl` the HTTP API (everything else). The gateway-method tables below are the reference for what those HTTP endpoints wrap.

## Workspace attachment state (the part the raw API can't see)

`workspace_get` does **not** return Fold fields -- it looks like no Fold is attached even when one is. The authoritative source is the `workspaces` table in the gateway's SQLite DB at `~/.openclaw/jobs/orchestration.db` (`<state-dir>/jobs/orchestration.db`). Relevant columns: `id`, `slug`, `name`, `localPath`, `agentId`, `kind`, `foldProjectId`, `foldSubdir`. Read with `sqlite3`.

Interpretation:

- `foldProjectId` null / empty -> **no Fold attached**
- `foldProjectId` set, `foldSubdir` null / empty -> **legacy root attachment** (indexes the whole workspace; deprecated after 0.1.14)
- `foldProjectId` set, `foldSubdir = 'fold'` -> **correct subdir attachment** (indexes only `<workspace>/fold/`, per 0.1.14)

If you change Fold state via the HTTP API, you **must** update this table too, or the gateway and UI will reference a dead project. The full sequence is below.

## Attach a workspace (subdir-rooted, post-0.1.14)

Create the project pointing at the workspace's `fold/` subdir, then record the IDs:

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" -H "Content-Type: application/json" \
  -d '{ "slug": "<unique-slug>", "name": "<display name>",
        "root_path": "<absolute path to workspace>/fold" }' \
  "$FOLD_URL/projects"
# -> {"id":"<newProjectId>","slug":"...","root_path":"...","memory_count":0,...}

sqlite3 ~/.openclaw/jobs/orchestration.db \
  "UPDATE workspaces SET foldProjectId = '<newProjectId>', foldSubdir = 'fold' WHERE id = '<workspaceId>';"
```

Then update any stored references to the project: the `memory_systems` registry row (`fold_project` / `fold_project_id` -- re-bind with `memory_system_register`) and the "Related Fold projects" list in `AGENTS.md` if the workspace tracks code repos.

## Detach a workspace (destructive -- confirm first)

```bash
curl -s -X DELETE -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects/<oldProjectId>"
# -> {"deleted":true,"id":"...","jobs_cancelled":N,"jobs_deleted":N}

sqlite3 ~/.openclaw/jobs/orchestration.db \
  "UPDATE workspaces SET foldProjectId = NULL, foldSubdir = NULL WHERE id = '<workspaceId>';"
```

## Full detach + re-attach order (clean reindex, as in the 0.1.14 walkthrough)

1. Read current `foldProjectId` + `foldSubdir` from `orchestration.db`.
2. Search the workspace + registry for stored references to the current `foldProjectId` (the `memory_systems` row, `AGENTS.md`, `prompt-config.json`, custom skills).
3. `DELETE /projects/<oldProjectId>`.
4. `UPDATE workspaces SET foldProjectId = NULL, foldSubdir = NULL` for that workspace row.
5. `POST /projects` with the new `root_path: "<workspace>/fold"`. Capture the new ID.
6. `UPDATE workspaces SET foldProjectId = '<newId>', foldSubdir = 'fold'` for that workspace row.
7. Rewrite any references you found in step 2 with the new ID.
8. `POST /projects/<slug>/reindex` if the initial watcher pass hasn't already kicked off.

## Auto-attach

If an agent with its own agent-workspace (`workspaces.kind = 'agent'`) calls `context_search` with no Fold sources configured, the tool checks for an attached project and auto-attaches it as a default. Boot also best-effort auto-attaches Fold to agent workspaces when `FOLD_URL` is set. So a brand-new agent usually gets Fold without a manual attach. `context-sources` covers managing which projects feed `context_search`.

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
