---
name: fold-api-projects
parent: fold-api
description: "Inspect and manage Fold projects over HTTP: list projects and find a slug, read a project's stats/status, trigger a reindex or git sync, and watch the resulting background job to completion. Also covers creating a project (local folder or GitHub/GitLab repo) when you have the rights. Use when you need a project's slug, want to force a refresh, or are checking whether indexing finished. Trigger on 'list fold projects', 'fold project stats', 'reindex fold project', 'sync fold repo', 'fold job status', 'is fold done indexing', 'create a fold project'."
metadata:
  openclaw:
    emoji: "📚"
tier: deferred
tags: [fold, api, projects, reindex, sync, jobs]
disable-model-invocation: true
---

# Fold API: projects and jobs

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

## Refresh the index

Indexing runs as a **background job**. These endpoints enqueue work and return a job reference; they don't block until done.

- `POST /projects/$PROJECT/reindex` -- re-process everything. The big hammer; use when content is stale or the index looks wrong.
- `POST /projects/$PROJECT/sync` -- pull latest from the remote (github/gitlab) and index the diff.
- `POST /projects/$PROJECT/sync-commits` -- refresh git-history (`source: git`) memories.
- `POST /projects/$PROJECT/notify-changes` -- tell Fold specific files changed (for a local project driven by an external watcher).

```bash
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects/$PROJECT/reindex"
```

A full reindex is heavy (it re-embeds everything, which costs provider calls and time). Prefer `sync` for "just pick up recent changes". Don't fire reindex in a loop, and don't reindex to fix an empty search until you've checked `stats` and `fold-api-troubleshooting` first.

## Watch the job finish

```bash
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/projects/$PROJECT/jobs"       # jobs for this project
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/status/jobs/$JOB_ID"          # one job's state
curl -s -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/status/jobs/$JOB_ID/logs"     # its logs
curl -s -X POST -H "Authorization: Bearer $FOLD_TOKEN" "$FOLD_URL/status/jobs/$JOB_ID/cancel"
```

Poll the job's status rather than guessing a wait time. A job sitting in a non-terminal state with no log movement is stuck, see `fold-api-troubleshooting`.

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
