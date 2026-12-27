# Search deployment

This page explains how to deploy the search stack behind [Memory](https://docs.1p.dev/parts/memory/).

Player One keeps two indexes. Fold is the semantic one: a separate server with a Qdrant vector store beside it. The chat index is the keyword one, served by `services/search-indexer/`. Both are part of a complete installation. A runtime without either does start, and every surface that depends on one then reports itself unconfigured, which is a state to fix rather than a way to run. What the two indexes hold and how the runtime reads them is [Fold, full-text search and context search](../memory/search.md). This page is the deployment.

You are adding three containers to a runtime that is already serving.

| Container | Image or build | Listens on | Stores |
|---|---|---|---|
| `qdrant` | `qdrant/qdrant` | 6334 on the private network | the vectors |
| `fold` | `ghcr.io/1p-dev/fold-community` | 3030 | `fold.db`, and it reads the workspace files it indexes |
| `search-indexer` | built from `services/search-indexer/` | 4318 | one SQLite database: the FTS5 index, the cursors and the last fifty runs |

All three are defined in `deploy/docker-compose.yml` beside the runtime, and all three start by default (Fold is part of Arc), so a single-host deployment brings the lot up with `docker compose up -d`. The steps below name them one at a time, because the common case is adding search to a runtime that already exists. `services/search-indexer/docker-compose.example.yml` is the indexer on its own.

This layer is not set up by asking the assistant. Once it is running the assistant drives the same runtime methods the Admin pages use, so checking an index or rebuilding one is a question you can ask it, and the pages below are where you confirm the answer.

## Before you start

- A healthy runtime. Fold uses it as its language model provider and the indexer reads chat history from it, so both need it reachable.
- A private network shared by the three containers and the runtime. Neither Fold nor the indexer belongs on a public address; see [Security posture](#security-posture).
- Persistent volumes for `fold.db`, the Qdrant storage directory and the indexer database. The chat index is disposable and can be rebuilt; the Fold database is not, because rebuilding it costs tokens.

## 1. Generate the two shared secrets

Fold takes one admin key and the indexer takes one API key. Both are shared between the service and the runtime, so generate them before anything starts. In the shipped stack the installer writes `FOLD_TOKEN`; an `.env` without one gets it from the runtime's `start.sh`, which makes it once on the `fold-secret` volume that only the runtime and Fold mount.

`FOLD_TOKEN` has a shape Fold recognises, `fold_{8 hex}_{secret}`, and `deploy/.env.example` carries the generator:

```
printf "fold_$(openssl rand -hex 4)_$(openssl rand -base64 32 | tr -d '/+=' | head -c 32)\n"
```

`SEARCH_INDEXER_API_KEY` is compared verbatim against an `Authorization: Bearer` header, so any long random value does. The deployment file generates its other shared secrets with `openssl rand -hex 32`.

Expected result: two values held wherever the deployment keeps its secrets, and neither in version control.

## 2. Start the vector store and Fold

Start Qdrant first, then Fold, which declares `depends_on: qdrant`.

| Variable | Value in the shipped stack | What it is |
|---|---|---|
| `PORT` | `3030` | Fold's listener |
| `DATABASE_PATH` | `/data/fold.db` | Fold's own records, on the persistent volume |
| `QDRANT_URL` | `http://qdrant:6334` | the vector store |
| `ADMIN_BOOTSTRAP_TOKEN` | `FOLD_TOKEN` | provisions the admin key on a first start |
| `ADMIN_API_KEY` | `FOLD_TOKEN` | the key the runtime then presents |
| `LLM_PROVIDER_ARC_TYPE` | `openai_compat` | required: Fold skips a provider without it |
| `LLM_PROVIDER_ARC_BASE_URL` | `http://gateway:18789/v1` | the runtime's OpenAI-compatible endpoint |
| `LLM_PROVIDER_ARC_MODEL` | `agent:passthrough` | routes to the passthrough agent |
| `LLM_PROVIDER_ARC_API_KEY` | the runtime token | how Fold authenticates to it |
| `FILE_WATCHER_ENABLED` | `false` | Fold's own watcher, off by design |

Three of those repay a second look.

The two admin variables carry the same value on purpose: the first bootstraps the key, the second is what is checked afterwards. Point them at one token and the runtime uses that token for everything.

The `LLM_PROVIDER_ARC_*` block sends Fold's LLM calls (summaries) back to the runtime, so they run on the installation's own provider accounts rather than a second set of keys. The endpoint is governed by `gateway.http.endpoints.chatCompletions.enabled`, which the container bootstrap in `runtime/src/config/container-bootstrap.ts` enables when it is absent. Embeddings are separate: Fold needs exactly one embedding provider, `GOOGLE_API_KEY`, `OPENROUTER_API_KEY` or `OLLAMA_URL` (see "Memory search" in `deploy/README.md`). Without one, the shipped entrypoint holds Fold, up but unhealthy, rather than let it index with placeholder vectors. The shipped stack sets `OPENROUTER_LLM_ENABLED` to `false`, so an OpenRouter key is used for embeddings only, and it does not pass `OPENAI_API_KEY` to Fold, which would also turn it on as a language model.

`FILE_WATCHER_ENABLED` is read by Fold without any prefix. A `FOLD_`-prefixed spelling is inert, so a stack that believes it has turned the watcher off with `FOLD_FILE_WATCHER_ENABLED` has not. It is off here because indexing is driven from the runtime side, which keeps the pipeline the same on a developer's machine as in a hosted deployment.

Mount the workspace root into Fold read only at whatever path you intend to use as its prefix (`/player-one/workspaces` in the shipped stack, which mounts only the `workspaces` subpath of `player-one-home`, so the vault keys, sign-in stores and settings beside it are not in Fold's container). Fold runs as the runtime's own user (uid 1000), because the runtime writes workspace folders 700 and files 600: the compose entrypoint starts as root, gives every file in `/data` to 1000:1000 (`chown -h`, so links are never followed), then drops to that user with `setpriv`.

Expected result: the container's health check passes. `GET /health` on port 3030 answers with a 2xx.

## 3. Point the runtime at Fold

| Variable | Read by | Notes |
|---|---|---|
| `FOLD_URL` | `runtime/src/knowledge/fold-client.ts` | falls back to `fold.url` in the config file |
| `FOLD_TOKEN` | `runtime/src/knowledge/fold-endpoint-credentials.ts` | resolved through the vault |
| `FOLD_WORKSPACE_PREFIX` | `runtime/src/canon/paths.ts` | Fold's mount point for the workspace root |

The URL is environment first and configuration second: `FOLD_URL`, else `fold.url` in `1p.json` under `~/.1p` on a fresh install. The runtime reads that file once and caches it, so an edit needs a restart.

Give the token once, in `FOLD_TOKEN` or in `fold.token`. On first resolution the runtime moves it into the vault and removes the plain value from the config file and from the dotenv, unless the installation is on the legacy-compatible vault profile. `FOLD_ENDPOINTS` declares further endpoints, each naming its own token variable.

`FOLD_WORKSPACE_PREFIX` exists because the runtime and Fold see one directory under two mounts. Set it to Fold's mount point and `toFoldPath` translates every path the runtime sends or receives. Leave it unset only where both processes see the same absolute path.

Expected result: after a restart, the Fold tools stop answering `fold_not_configured` with "Fold is not configured on this install (no `FOLD_URL`)", and Admin > Fold (`/admin/fold`) opens on its inventory. The inventory is empty until something is attached in step 7.

## 4. Start the search indexer

| Variable | Value in the shipped stack | What it is |
|---|---|---|
| `SEARCH_INDEXER_PORT` | `4318` | its listener |
| `SEARCH_INDEXER_DB_PATH` | `/data/search-indexer.db` | on the writable volume |
| `SEARCH_INDEXER_API_KEY` | the key from step 1 | guards the write routes |
| `SEARCH_INDEXER_GATEWAY_URL` | `http://gateway:18789` | the runtime, defaulting to `http://127.0.0.1:18789` |
| `SEARCH_INDEXER_GATEWAY_API_KEY_FILE` | the mounted credential file | see below |
| `SEARCH_INDEXER_GATEWAY_HEALTH_URL` | `http://gateway:18789/health` | optional, and it changes the start sequence |
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH` | `/home/node/.1p/1p.json` | required; skill settings, and any agents still kept in `agents.list`, are read from it. Read at exactly this path, with no fallback. In a container deploy it is the link the runtime's setup keeps in the config home onto the real file in the state dir (`1p.json`), so it resolves only where the state dir is mounted at the runtime's own path |
| `SEARCH_INDEXER_PLAYER_ONE_STATE_DIR` | `/data/state` | required; sessions and agent state, including the agent registrations (`agents/<id>/agent.json`, the file winning over an `agents.list` entry with the same id) that the agent documents are built from. The runtime's own path, which the config link above points into |
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME` | `/home/node/.1p` | required; skills live under `<config home>/skills`, NOT under the state dir. Must match the runtime's mount path so persisted workspace paths resolve |
| `SEARCH_INDEXER_PLUGIN_DB_PATH` | `/data/state/jobs/orchestration.db` | required; jobs, tasks and workspace scopes |
| `SEARCH_INDEXER_WORKSPACE_BASE_PATH` | `/home/node/.1p/workspaces` | required; fallback workspace root when a workspace row has no `localPath` |
| `SEARCH_INDEXER_HOME_DIR` | the runtime user's home | required; a further skill root, `<home>/.agents/skills` |
| `SEARCH_INDEXER_REINDEX_INTERVAL_MS` | unset, so hourly | the delta sweep cadence |

**Every path in that table is required, and the indexer works none of them out for itself.** It runs in its own container, so a root it resolved locally would name a directory the runtime has never written to, and a root that is not there indexes nothing rather than failing: that silence is what hid #751 for the life of the service. An unset or blank one is a startup error naming the variable, so a forgotten line is visible at boot rather than as an empty search weeks later. The runtime's own rule lives in `runtime/src/canon/paths.ts`, which this service cannot import; `runtime/src/canon/managed-skills-dir.one-owner.test.ts` pins that it does not keep a copy of it either.

The two names that say gateway, `SEARCH_INDEXER_GATEWAY_URL` and `SEARCH_INDEXER_GATEWAY_HEALTH_URL`, point at the runtime.

Mount the state directory, the credential directory, the orchestration database and the config home / workspace root read only at the same paths the runtime uses (`/data/state:ro` and `/home/node/.1p:ro` in the shipped stack). Mounting the config home elsewhere breaks workspace indexing because `workspaces.localPath` in `orchestration.db` and agent `workspace` fields store absolute paths from the runtime container; reconcile then skips every workspace and sweeps live-ingested `workspace_file` rows as orphans. Only the database volume is writable.

The credential is provisioned for you. The indexer never opens transcripts or session databases: it pages the runtime's reader endpoints, and it does so with a dedicated key. At boot the runtime writes `<state dir>/service-credentials/search-indexer-history-read.token`, mode 0600 inside a 0700 directory, backed by an API key row named `search-indexer history reader` whose only scope is `history.read` (`runtime/src/gateway/session-locator-history-credential.ts`). Mount that directory read only and point `SEARCH_INDEXER_GATEWAY_API_KEY_FILE` at the file; if the variable is unset the path is derived from `SEARCH_INDEXER_PLAYER_ONE_STATE_DIR`. The indexer re-reads the file before every request, so rotation needs no restart of the indexer.

Expected result: the container logs `search-indexer listening on :4318`, followed by `[startup] waiting for gateway health at ...`. `GET /admin/status` returns `ok: true` with `documents.total` at 0.

## 5. Point the runtime at the indexer

`SEARCH_INDEXER_URL` and `SEARCH_INDEXER_API_KEY` are read verbatim by `runtime/src/search/search-indexer.ts`, with no `PLAYER_ONE` prefix. The key must match the one the indexer holds.

Without the URL the runtime logs `search indexer sink disabled (SEARCH_INDEXER_URL not set)` and every search surface reports itself unconfigured.

Expected result: after a restart, Admin > Chat Index (`/admin/search/index`) leads with Healthy rather than Not set up. That page sits behind the Advanced toggle on Admin > Runtime (`/admin/gateway`).

## 6. Let the first index build

The indexer indexes existing content on its own. You do not have to trigger it, and the sequence is deliberately unhurried.

1. It waits for `SEARCH_INDEXER_GATEWAY_HEALTH_URL` to answer 2xx, probing every ten seconds and proceeding anyway after twenty minutes, so a missing health URL can never block indexing forever. With no health URL it uses a fixed delay instead.
2. It then settles until four minutes after its own start, so a rebuild does not land on a runtime still bringing up plugins, channels and workspace sync.
3. An empty index, or one built to an older document version, triggers a full reindex, retried at 30 seconds, 2 minutes and 5 minutes if it does not complete.
4. From then on a delta reconciliation runs hourly, under `SEARCH_INDEXER_REINDEX_INTERVAL_MS`, reading history only for the sessions whose revision, lineage, title or completion changed.

The HTTP server is listening throughout, so `/admin/status` and `/search` answer while all of that waits.

To force a rebuild instead of waiting, press **Rebuild everything** on Admin > Chat Index (`/admin/search/index`), or ask the assistant, which reaches the same `search.index.reindexFull` method through the `search_reindex` tool. The button is disabled while a run is already going.

Expected result: Admin > Chat Index: Recent runs (`/admin/search/runs`) shows a completed run with its counts, and the Search tab breaks the index down by type across `session`, `session_message`, `compaction_report`, `job`, `task`, `workspace_file`, `agent` and `skill`. A full rebuild takes minutes. Judge it by the last progress report and never by elapsed time, which is why the page reads *Working, but quiet* only once a run stops reporting, and shows throughput rather than a percentage: the indexer reports work done, not work remaining.

## 7. Index existing content in Fold

Fold indexes nothing until something is bound to it. Agent workspaces are attached at boot once Fold is configured; Memory Spaces, other workspaces and standalone Fold sources are a decision, so existing content needs one pass to bring it in.

- Ask the assistant to index a Memory Space or a workspace. It drives `fold.attach` and the `fold_indexing` tool, the same methods the pages use.
- On screen, a Space's Fold tab (`/manage/memories/<slug>/fold`) offers **Index changes**, which processes what changed and skips unchanged files, and **Full re-index**, which reprocesses everything behind a confirmation that shows the scale and a token warning.
- Admin > Fold (`/admin/fold`) does the same across every item the operator can reach. **Pause all** and **Resume all** there apply to the whole accessible inventory rather than to the rows the search box has filtered, so say which you mean before confirming.

After the first attach, changes are pushed by the runtime's notifier rather than noticed by Fold, which is why the watcher is off in step 2.

A workspace attach that makes a new Fold project first sets that project's `max_file_bytes` to 2 MiB, then queues its first index. A per-project value overrides Fold's server-wide `INDEXING_MAX_FILE_BYTES` default. Lowering a project's `max_file_bytes`, or `INDEXING_MAX_FILE_BYTES`, later keeps the memories of already-indexed files that have not changed; only new or changed files over the limit are skipped. Raising it is safe.

When a fresh installation has no usable chat model connected yet, that first index pass (and files written before an account is connected) fails in Fold. As soon as the first usable chat model connects, the runtime queues one incremental (non-force) `POST /projects/:id/reindex` for each Fold project it manages; further models, edits and reconnects do not re-queue. At gateway start, when a usable chat model is connected, the runtime checks each managed project's `/projects/:id/health` report and queues an incremental reindex only for projects with failed files, so a normal restart with nothing failed queues nothing.

Expected result: the item reads Ready with a last-indexed timestamp and a non-zero memory count, and its token usage appears under Indexing.

## Health checks

| Check | Where | A healthy reading |
|---|---|---|
| Fold | `GET /health` on port 3030 | 2xx; this is the compose health check |
| Fold, per item | Admin > Fold (`/admin/fold`) | Ready or Updating |
| Vector store | the same page | `Search indexing unavailable` on every item points at Qdrant and `QDRANT_URL` |
| Language route | the same page | `Language service unavailable` points at the runtime's `/v1` endpoint and its provider chain |
| Indexer | `GET /admin/status` | `ok: true`, a rising `documents.total`, `runs.failed` at zero |
| Indexer, from the runtime | Admin > Chat Index (`/admin/search/index`) | Healthy, or Indexing now while a run works |
| Indexer runs | Admin > Chat Index: Recent runs (`/admin/search/runs`) | the last fifty runs; older ones are pruned, so an absent run proves nothing |

The indexer has no `/health` route: a request to it returns 404, and the shipped compose declares no health check for the service. `GET /admin/status` is the endpoint to poll, and it is what the runtime, the Admin page and the `search_index_status` tool all read. When the runtime's own probe of it times out, `search.index.status` answers with the last reading the indexer actually gave, marked stale with its age and the probe named `timeout`, for up to ten minutes; past that, or when the answer is itself an error, it reports the indexer down. The Admin page shows the stale case as Status unavailable with the reading's age, not Unreachable, so a loaded gateway no longer reads as a dead index.

Both Admin pages poll only while they are open, quickly during a run and slowly otherwise, so the live figures belong to whoever is looking at the screen.

## Security posture

The indexer answers `GET /admin/status` and `/search` without any key. The `Authorization` check covers `/admin/reindex/full`, `/ingest/replace`, `/ingest/patch` and `/ingest/reindex-scope` only, and it is skipped entirely when `SEARCH_INDEXER_API_KEY` is empty. Anyone who can reach port 4318 can therefore read every indexed chat message. Keep the service on a private network and never publish it through the ingress. The same applies to Fold, whose `ADMIN_API_KEY` the deployment file describes as a shared admin key rather than a per-project one.

The runtime holds both secrets. `FOLD_TOKEN` is migrated into the vault on first resolution and the plain value is removed from the config file and the dotenv, so it does not sit in `1p.json`; see [Vault](../subsystems/vault.md).

The credential pointing the other way is deliberately narrow. One API key row, one scope, `history.read`, a file at 0600 in a 0700 directory, mounted read only. To rotate it, delete the file and restart the runtime: it provisions a fresh row and revokes the previous one. Everything else the indexer mounts is read only, including the runtime's configuration, its state directory, the orchestration database and the workspace root.

## Related

- [Fold, full-text search and context search](../memory/search.md)
- [Memory overview](../memory/README.md)
- [Services](../services/README.md)
- [Self-hosting](self-hosting.md)
- [Health and troubleshooting](health.md)
- [Providers](providers.md)
- [Configuration](../runtime/configuration.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- [Vault](../subsystems/vault.md)
- [Environment variables](../reference/environment.md)
- [Health endpoints](../reference/health.md)
- Customer page: [Memory](https://docs.1p.dev/parts/memory/)
