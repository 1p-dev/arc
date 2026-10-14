---
name: fold-api-projects
parent: fold-api
description: "Inspect and manage Fold project records over HTTP: list or create projects, review and remove confirmed orphans, relocate local projects, sync remote projects, and inspect background jobs. Runtime health, usage, pause and indexing controls live in the fold-api-runtime skill."
metadata:
  player-one:
    emoji: "📚"
tier: deferred
tags: [fold, api, projects, reindex, sync, jobs]
disable-model-invocation: true
---

# Fold API: projects and jobs

For every protected example below, prefix `curl` with `player-one-vault` and replace `Bearer $FOLD_TOKEN` with the literal `Bearer vault:{item-id}` reference described by `fold-api`.

A Fold project is a unit of indexed content: a local folder, or a GitHub/GitLab repo. Each carries a `provider` (`local`|`github`|`gitlab`), a `root_path`, and a stable `slug`. Most work needs only the slug, which you find by listing.

> Attaching or detaching Fold from an **Player One workspace** is different from creating a raw project. It also updates Player One's binding record. Use the `fold-tools` skill for that.

## Find the project

```bash
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects"          # all you can see
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects/$PROJECT" # one (by slug or UUID)
```

For the project record:

- `GET /projects/$PROJECT/stats` -- counts such as memories and files, plus `files_skipped` and `skipped_by_reason` (files seen but deliberately not indexed, e.g. too small; fold 0.5.50+).
- `GET /projects/$PROJECT/branches` -- branches Fold knows about (remote projects).

For current health, token usage, pause state or indexing controls, use the `fold-api-runtime` skill. On Player One, prefer the `fold_status` tool and the `fold_indexing` tool.

## Remove a genuinely orphaned project

A Fold heal warning is only a candidate: it checks Workspace and Memory Space bindings, while a standalone Fold Source may still register the same project. The heal only auto-deletes the narrow, provable case where another live binding already serves the same root. A missing agent or familiar-looking slug is not enough evidence.

When the operator asks for orphan clean-up:

1. Resolve the exact Fold UUID, then inspect current Workspace, Memory Space and standalone-source bindings. Load the `fold-tools` skill and the `context-sources` skill for the Player One side. If any registry read fails, stop rather than treating an unknown owner as absent. If a Workspace owns the project, use the `fold.detach` runtime method so the Fold project and Player One binding are cleared together; use the supported owner path for any other live binding.
2. Read each candidate's project record, stats, health and active jobs. Present the exact project, root, indexed-content count and anything which may contain unique knowledge.
3. Get explicit confirmation naming the exact UUIDs to delete. If the project is still an intentional custom source, it is not an orphan; remove that Player One registration separately only when the operator asks.
4. Delete confirmed candidates one at a time, then verify `GET /projects/$PROJECT` returns `404`:

```bash
curl -s -X DELETE -H "Authorization: Bearer $FOLD_TOKEN" \
  "$FOLD_URL/projects/$PROJECT"
```

Never bulk-delete by name, slug pattern, root path or a heal warning. Fold deletion removes the stored index and memories, so the itemised preview and confirmation are the recovery boundary.

## Refresh the index

On Player One, use the `fold_indexing` tool. Its `index` action is the ordinary **Index changes** operation: Fold walks the project but skips unchanged files by content hash and index-format version. It processes new, changed or format-outdated files and removes memories for files which no longer exist.

The `fold_indexing` tool's `full_reindex` action is the expensive exception. It re-summarises every file, so token use scales with the indexed size. The tool reads the scale first and requires `confirm_full_reindex: true` after the operator has seen the warning. It also verifies the effective job mode because Fold may deduplicate a request onto an already-running incremental job.

Direct Fold calls enqueue work and return a job reference:

- `POST /projects/$PROJECT/reindex` runs **Index changes**.
- `POST /projects/$PROJECT/reindex` with `{"force": true}` requests a full re-index. Read the returned job and require `metadata.force == true` before reporting that it was accepted.
- `POST /projects/$PROJECT/sync` pulls a remote project and indexes its diff.
- `POST /projects/$PROJECT/sync-commits` refreshes git-history memories.
- `POST /projects/$PROJECT/notify-changes` reports specific local file changes.

Do not loop indexing calls to repair an empty search. Check the `fold-api-troubleshooting` skill first. For a Player One Memory Space, the `memory_system_rebuild_fold` tool already applies the full-mode verification.

## Move a project (relocate -- no re-index)

`root_path` is otherwise immutable (the generic `PATCH /projects/$PROJECT` can't change it -- change-by-recreate was the old way). To move a **local** project's content to a new path on the server, move the files first, then:

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" -H "Content-Type: application/json" \
  -d '{ "new_root_path": "/data/workspaces/new/fold" }' \
  "$FOLD_URL/projects/$PROJECT/relocate"
```

Default is a **metadata-only** swap: memories are keyed by `slug + relative path`, so the same files at the same relative paths under the new root leave every memory, vector and Qdrant point valid -- **nothing is re-embedded**. The server also quiesces in-flight jobs and re-points its own file watcher. Response: `{ project, job_id, message }` (`job_id` only when a reconcile was queued).

- Add `"reindex": true` **only** if files may have been added/removed in the move -- it queues an **incremental** reconcile (hash-skips unchanged, prunes strays), the same work as calling `/reindex` afterward. **Never `force`** -- that re-embeds everything for nothing.
- Move the files **first**: a missing or unreadable `new_root_path` is rejected with `400` and nothing changes.
- **Local provider only.** Remote (github/gitlab) projects own their clone dir -- move them by changing the remote, not here.
- The `project_relocate` tool (`{ project, new_root_path, reindex? }`) hits the same server path.

For a Player One **memory system**, do not drive this raw. The `fold_relocate` tool relocates the project and updates the Player One registry and binding in one call; see the `fold-tools` skill.

## Watch the job finish

```bash
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects/$PROJECT/jobs"       # jobs for this project
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/status/jobs/$JOB_ID"          # one job's state
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/status/jobs/$JOB_ID/logs"     # its logs
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/status/jobs/$JOB_ID/cancel"
```

Poll the job's status rather than guessing a wait time. Reindex jobs report live progress (`processed_items` / `total_items`, updated every ~10 files) -- that's your real signal. If the counter looks frozen, check the job logs for movement before assuming a stall.

Two job behaviours worth knowing:

- **Server restarts are safe.** A deploy or crash mid-job loses only in-flight files; the re-queued job resumes by skipping everything already done. Never assume a restart lost the index.
- **Cancellation is terminal job control, not a pause.** It discards the active job. Use the durable pause and resume controls in the `fold-api-runtime` skill when the operator wants indexing to stop temporarily.

The reindex endpoint deduplicates: queueing while a job is active can return the existing job with a weaker mode than requested. Inspect the effective metadata. Do not cancel an active job merely to upgrade its mode; normally let it reach a terminal state and then submit one confirmed request.

## Create a project (only if you have the rights)

```bash
# Local folder on the server's filesystem
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" -H "Content-Type: application/json" \
  -d '{ "slug": "my-svc", "name": "My Service", "provider": "local",
        "root_path": "/data/repos/my-svc",
        "exclude": ["target/**", "node_modules/**"] }' \
  "$FOLD_URL/projects"

# Remote GitHub repo
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" -H "Content-Type: application/json" \
  -d '{ "slug": "acme-web", "name": "Acme Web", "provider": "github",
        "remote_owner": "acme", "remote_repo": "web", "remote_branch": "main",
        "connected_account_id": "<id>" }' \
  "$FOLD_URL/projects"
```

Key fields: `slug` + `name` + `provider` are always required. `root_path` is required for `local` (it points at a path **on the server**, which a remote client can't see, so you need to be told it), and auto-generated for remote. For remote auth, supply either `access_token` (a PAT) or `connected_account_id` (a previously connected account on the server). `include` defaults to `["**/*"]`; `exclude` is additive on top of Fold's built-in safety ignores. Creating a project kicks off an initial index job.

Creating and (especially) deleting projects is an operator action. Default to consuming existing projects; only create when explicitly asked, and never `DELETE /projects/{id}` without a clear human instruction.

## Telling a user

"Your project's up to date, indexing finished about a minute ago" is what they want. Job ids, slugs, and endpoints stay behind the curtain.
