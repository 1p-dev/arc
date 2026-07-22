---
name: fold-api-projects
parent: fold-api
description: "Inspect and manage Fold projects over HTTP: list projects and find a slug, read a project's stats/status, safely review and delete orphaned projects, trigger a reindex or git sync, and watch the resulting background job to completion. Also covers creating a project (local folder or GitHub/GitLab repo) when you have the rights. Use when you need a project's slug, want to force a refresh, or are checking whether indexing finished. Trigger on 'list fold projects', 'fold project stats', 'clean up/delete an orphaned fold project', 'reindex fold project', 'sync fold repo', 'fold job status', 'is fold done indexing', 'create a fold project', 'relocate/move a fold project without re-index'."
metadata:
  openclaw:
    emoji: "📚"
tier: deferred
tags: [fold, api, projects, reindex, sync, jobs]
disable-model-invocation: true
---

# Fold API: projects and jobs

For every protected example below, prefix `curl` with `easy-vault` and replace `Bearer $FOLD_TOKEN` with the literal `Bearer vault:{item-id}` reference described by `fold-api`.

A Fold project is a unit of indexed content: a local folder, or a GitHub/GitLab repo. Each carries a `provider` (`local`|`github`|`gitlab`), a `root_path`, and a stable `slug`. Most work needs only the slug, which you find by listing.

> Attaching/detaching Fold to an **Easy workspace** is a different operation from creating a raw project here -- it also writes `foldProjectId`/`foldSubdir` back to the gateway DB. For that, use `fold-tools`.

## Find the project

```bash
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects"          # all you can see
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects/$PROJECT" # one (by slug or UUID)
```

For health of the content rather than the record:

- `GET /projects/$PROJECT/stats` -- counts: memories, files, etc. Use this to confirm a project actually has content before blaming search.
- `GET /projects/$PROJECT/status` -- indexing/sync state.
- `GET /projects/$PROJECT/branches` -- branches Fold knows about (remote projects).

## Remove a genuinely orphaned project

A Fold heal warning is only a candidate: it checks Workspace and Memory Space
bindings, while a standalone Fold Source may still register the same project. The
heal only auto-deletes the narrow, provable case where another live binding already
serves the same root. A missing agent or familiar-looking slug is not enough evidence.

When the operator asks for orphan clean-up:

1. Resolve the exact Fold UUID, then inspect current Workspace, Memory Space and
   standalone-source bindings. Load `fold-tools` and `context-sources` for the Easy
   side. If any registry read fails, stop rather than treating an unknown owner as
   absent. If a Workspace owns the project, use `fold.detach` so the Fold project and
   Easy binding are cleared together; use the supported owner path for any other
   live binding.
2. Read each candidate's project record, stats, status and active jobs. Present the
   exact project, root/provider and indexed-content count, including anything which
   may contain unique knowledge.
3. Get explicit confirmation naming the exact UUIDs to delete. If the project is
   still an intentional custom source, it is not an orphan; remove that Easy
   registration separately only when the operator asks.
4. Delete confirmed candidates one at a time, then verify `GET /projects/$PROJECT`
   returns `404`:

```bash
curl -s -X DELETE -H "Authorization: Bearer $FOLD_TOKEN" \
  "$FOLD_URL/projects/$PROJECT"
```

Never bulk-delete by name, slug pattern, root path or a heal warning. Fold deletion
removes the stored index and memories, so the itemised preview and confirmation are
the recovery boundary.

## Refresh the index

Indexing runs as a **background job**. These endpoints enqueue work and return a job reference; they don't block until done.

- `POST /projects/$PROJECT/reindex` -- re-process everything. The big hammer; use when content is stale or the index looks wrong.
- `POST /projects/$PROJECT/sync` -- pull latest from the remote (github/gitlab) and index the diff.
- `POST /projects/$PROJECT/sync-commits` -- refresh git-history (`source: git`) memories.
- `POST /projects/$PROJECT/notify-changes` -- tell Fold specific files changed (for a local project driven by an external watcher).

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects/$PROJECT/reindex"
```

A reindex walks everything but **skips unchanged files** (content hash + index-format version), so it's usually much cheaper than it sounds: only new, changed, or format-outdated files cost LLM calls. To bypass the skip and re-summarise every file:

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" -H "Content-Type: application/json" \
  -d '{"force": true}' "$FOLD_URL/projects/$PROJECT/reindex"
```

The request body is not proof of the effective mode. Fold deduplicates active jobs, so a force request can return an older normal reindex job. Read the returned `job_id`, then inspect `GET /status/jobs/$JOB_ID` and require `metadata.force == true` before reporting a full rebuild. If it is false, the full rebuild was not accepted: let that exact job reach a terminal state, then submit one new force request. If the mode is unavailable, report it as unverified rather than guessing. Easy Memory Spaces should use `memory_system_rebuild_fold`, which enforces this check and resolves the registry's immutable project ID.

`force` IS the heavy hammer -- a **full reindex** that re-summarises every file, so its LLM **token cost scales with the size of the index** (hours, and real money, on a big repo). Don't fire reindex in a loop, and don't reindex to fix an empty search until you've checked `stats` and `fold-api-troubleshooting` first.

**Quantify it before you force, and tell the operator.** `GET /projects/$PROJECT/stats` returns `total_memories` (and `memories_by_source.file`) -- that's how many items a force pass re-summarises, i.e. the order of magnitude of the spend. Show the operator the number ("this re-summarises all 1,079 memories and will cost tokens accordingly") and get an explicit yes before firing `force: true`. A plain incremental reindex needs no such ceremony; only `force` does.

Reindexing also self-maintains: completed passes remove memories for files that no longer exist (orphan cleanup), and files indexed under an older chunking/summary format re-process automatically even when unchanged. So a reindex occasionally does more work than the diff would suggest -- that's the index upgrading itself, not a malfunction.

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
- MCP tool `project_relocate` (`{ project, new_root_path, reindex? }`) hits the same server path.

For an Easy **memory system**, don't drive this raw -- the `fold_relocate` tool relocates the project AND updates the gateway registry + binding in one call (see `fold-tools`).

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
- **A restart-resumed job may run penalised** -- the retry path halves indexing concurrency as an OOM backoff (`retry_count` > 0 on the job is the tell). For a long pass that matters: cancel the penalised job and `POST .../reindex` a fresh one.

The reindex endpoint deduplicates: queueing while a job is active returns the existing job, which may be penalised or may have a weaker mode than the request. Always inspect the effective job metadata. Do not cancel an active job merely to upgrade its mode unless the operator has approved that interruption; normally wait for it to finish, then submit one force request.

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
