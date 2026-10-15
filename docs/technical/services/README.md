# Services

Player One runs as one main process, the runtime, plus a small set of separate programs. Each has its own directory under `services/` in the repository. This page says what each one is, why it is separate, how the runtime reaches it, what it stores and what it needs to run.

They are not all the same kind of thing. Three are long-running services with an address of their own: the voice bot, the search indexer and the vault broker. Two are binaries baked into the runtime image that agents run as child processes, `player-one-docs` and `claw`. The relay is a Cloudflare Worker the runtime never connects to.

| Directory | Kind | Language | Reached by | Deployed as |
|---|---|---|---|---|
| `services/voice-bot/` | Service | Python | Outbound WebSocket from the runtime | Its own container |
| `services/search-indexer/` | Service | TypeScript on Node | HTTP, both directions | Its own container |
| `services/vault/` | Service | Go | Two unix sockets | Included in the runtime image |
| `services/player-one-docs/` | CLI | Node plus Python | Child process | Included in the runtime image |
| `services/claw-code/` | CLI | Rust (git submodule) | Child process | Included in the runtime image |
| `services/relay/` | Worker | TypeScript | Browser redirect only | A Cloudflare Worker, deployed once |

## Voice bot

Runs the real-time speech pipeline for a call: speech to text, the model turn, speech synthesis and interruption handling, built on `pipecat-ai`. One deployment can serve many installations.

It is a FastAPI application served by uvicorn, entry point `services/voice-bot/src/voice_bot/app.py`. The runtime opens a single outbound WebSocket to `<VOICE_BOT_URL>/tunnel` (`runtime/src/voice/tunnel.ts`) and authenticates with a `credential`, an HMAC of the runtime token, and a `gatewayId`, the first 32 hex characters of the SHA-256 of that credential; the bot refuses a tunnel whose two do not match. The bot never dials the runtime. Over that tunnel it proxies `llm.*` requests to the runtime's own OpenAI-compatible endpoint and sends `control.*` requests that start, acknowledge, end and configure calls. Browser audio does not use the tunnel: the runtime posts each call's `/start` to the bot over HTTP, at the tunnel's own host, signed with the tunnel's credential over the gateway, the agent, the chat and an expiry, which the bot checks against the connected tunnel, and the browser opens only `/ws/<sessionId>` on the bot's public URL. The browser makes no HTTP request to the bot, because on Kubernetes its public URL is another origin that the UI's `connect-src` refuses (#903). Speech credentials, the voice and the agent arrive per call from the runtime, so the bot holds no provider account of its own.

It stores nothing: sessions live in memory.

| Needs | Value |
|---|---|
| Port | 7860, HTTP and WebSocket on the same listener |
| Environment | `VOICE_BOT_HOST`, `VOICE_BOT_PORT`, `VOICE_BOOT_MODE`, `VOICE_CHAT_TARGET`, `VOICE_DEFAULT_STT_PROVIDER`, `VOICE_DEFAULT_TTS_PROVIDER` |
| Runtime side | `VOICE_BOT_URL`, `VOICE_BOT_PUBLIC_URL` |
| Volumes | None |
| Health | `GET /health`; `GET /tunnel/status` counts connected runtimes |

State: shipped. Without `VOICE_BOT_URL` the runtime never opens the tunnel and voice is unavailable; nothing else changes. The mechanism is in [Voice](../subsystems/voice.md).

## Search indexer

Keeps a full-text index of chats, jobs, tasks, agents, skills and workspace file names in embedded SQLite with FTS5. No external search engine is involved, and the index is disposable: it can be rebuilt from the runtime at any time.

It is a Node HTTP server, entry point `services/search-indexer/src/index.ts` with the routes in `src/server.ts`. Traffic goes both ways over HTTP. The runtime's domain-event sink (`runtime/src/search/search-indexer.ts`) posts to `/ingest/replace`, `/ingest/patch` and `/ingest/reindex-scope`, and the `search.query`, `search.index.status` and `search.index.reindexFull` methods call `/search`, `/admin/status` and `/admin/reindex/full`. In the other direction the indexer pages `/sessions/catalog`, `/sessions/<sessionKey>/history` and `/sessions/<sessionKey>/reports` on the runtime using a `history.read` token the runtime writes under the state directory; it re-reads that file before every request, so rotating the token needs no restart. It never reads transcripts or session databases directly.

It stores one SQLite database: the documents, the FTS5 index, per-session cursors and the last fifty sync runs.

| Needs | Value |
|---|---|
| Port | 4318 |
| Environment | `SEARCH_INDEXER_PORT`, `SEARCH_INDEXER_DB_PATH`, `SEARCH_INDEXER_API_KEY`, `SEARCH_INDEXER_GATEWAY_URL`, `SEARCH_INDEXER_GATEWAY_API_KEY_FILE`, `SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH`, `SEARCH_INDEXER_PLAYER_ONE_STATE_DIR`, `SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME`, `SEARCH_INDEXER_PLUGIN_DB_PATH`, `SEARCH_INDEXER_WORKSPACE_BASE_PATH`, `SEARCH_INDEXER_HOME_DIR`, `SEARCH_INDEXER_GATEWAY_HEALTH_URL`, `SEARCH_INDEXER_REINDEX_INTERVAL_MS` |
| Runtime side | `SEARCH_INDEXER_URL`, `SEARCH_INDEXER_API_KEY` |
| Volumes | A writable volume for the database, plus read-only mounts of the state directory, the credential directory, the orchestration database and the workspace root |
| Status | `GET /admin/status`. The compose file declares no healthcheck for this service, so a monitor has to probe it directly |

`SEARCH_INDEXER_GATEWAY_URL` defaults to `http://127.0.0.1:18789` and the credential file is derived from the state directory, so a same-host deployment can leave both out; a split deployment must set them. The API key guards the ingest and full-reindex routes: `/search` and `/admin/status` answer without it, so the service belongs on a private network.

Every path it reads is required and none is derived, because this service cannot import the runtime's path canon and must not keep a copy of it: the config file, the state directory, the config home, the orchestration database, the workspace root and the runtime user's home all arrive as environment variables beside the mounts that provide them, and an unset one is a startup error naming the variable. The config home matters most: the skills trees live under it and not under the state directory, which is a different directory on every container deploy (#751).

State: shipped. Without `SEARCH_INDEXER_URL` the sink is disabled and search reports itself unconfigured. Asking the assistant to check or rebuild the index uses the `search_index_status` and `search_reindex` tools, which call the same runtime methods as Admin > Chat Index (`/admin/search/index`), where the result and the run history are visible. The mechanism is in [Fold, full-text search and context search](../memory/search.md).

## Vault broker

Holds decrypted secret material away from the processes that run agent-authored commands, so a command can use a credential without the value entering a model's context or an agent's environment.

It is a Go binary, `player-one-vault`, entry point `services/vault/cmd/player-one-vault/main.go`. `player-one-vault broker` is the long-running mode; the same binary provides the helper verbs (`request`, `release`, `use`, `proxy`, `ssh`, `sign`, `import`, `health`) that a prepared command invokes. It listens on two unix sockets. The runtime holds one connection to the control socket, `/run/player-one-vault/control.sock`, speaking a length-prefixed binary frame protocol (magic `EVLT`, version 1) implemented in `runtime/src/vault/broker-control.ts`: it registers and revokes sessions and answers the broker's authorisation requests. Agent processes get only the data socket, `/run/player-one-vault/data.sock`, passed to them as `PLAYER_ONE_VAULT_DATA_SOCKET`. The broker checks peer credentials on both.

It stores nothing on disk. The encrypted vault and the keyring belong to the runtime; broker session state is in memory.

| Needs | Value |
|---|---|
| Ports | None; two unix sockets under `/run/player-one-vault` |
| Identity | Its own `player-one-vault` user; the control socket is group `player-one-vault-control`, which the runtime user joins, and `--gateway-uid` names the trusted runtime uid |
| Environment | `PLAYER_ONE_VAULT_KEY_FILE` and `PLAYER_ONE_VAULT_AUTO_INIT` on the runtime side; the broker itself takes flags, not environment |
| Volumes | None of its own |

Unlike the other two services it is not a separate container. The runtime image copies the binary from a prebuilt artefact image chosen by the `PLAYER_ONE_VAULT_SHA` build argument, and `ops/deploy/start.sh` starts and supervises it inside the runtime container under a dropped identity. On a systemd host it is a unit of its own, `ops/deploy/systemd/player-one-vault.service`, hardened with no capabilities and no writable system paths.

State: shipped and on by default. If it fails to start the runtime keeps serving and credential operations report unavailable. The mechanism is in [Vault](../subsystems/vault.md).

## player-one-docs

The deterministic document toolchain: builds, inspects, renders, patches and checks PDF and PowerPoint files. Package `@1p-dev/player-one-docs`, one CLI at `services/player-one-docs/cli.mjs` with a Python side-car, `pdf_ops.py`.

There is no port and no socket. The `document-runtime` Docker stage installs it at `/usr/local/bin/player-one-docs` and agents run it as a shell command under the `pdf` and `presentations` skills. The PowerPoint preview in the web UI is a separate path that shells out to LibreOffice directly (`runtime/src/workspaces/pptx-preview.ts`).

It stores nothing beyond the files it is asked to write, and refuses to overwrite an existing output or render into a directory that is not empty.

| Needs | Value |
|---|---|
| Ports | None |
| Native tools | LibreOffice Impress and Draw, poppler, qpdf, ocrmypdf, tesseract, pandoc, weasyprint, imagemagick and a font set, all installed by the `document-runtime` stage |
| Environment | `PLAYER_ONE_DOCS_PYTHON` overrides the interpreter. An agent's command cannot set it: the exec gate refuses it as an override and asks about an assignment to it, as it does for `PATH`, because it chooses the program `player-one-docs` runs. `PLAYER_ONE_SOFFICE_PATH` belongs to the web preview, not to `player-one-docs` |
| Volumes | None; Python runs from an isolated venv at `/opt/player-one-docs/.venv` so packages installed later cannot shadow it |

`player-one-docs doctor --json` probes every dependency and exits non-zero when one is missing. The image build runs it, so a broken toolchain fails the build rather than the first deck.

State: shipped, part of the standard runtime image. A bare-metal host installs the same toolchain with `scripts/install-player-one-docs.sh`.

## claw-code

`claw` is a coding-agent CLI that edits, compiles and tests code inside a workspace. It is the one component here not built from this repository: `services/claw-code` is a git submodule pointing at `ultraworkers/claw-code`, and this repository consumes it as pinned vendor code.

It is written in Rust. CI compiles the binary and publishes it as a thin image; the runtime image copies `/claw` out of that image, pinned by the `CLAW_SHA` build argument. Agents run it as a child process through `cli_mirror`, normally via the `claw-stream` wrapper, which tails the per-run session JSONL so the work appears live. Its model calls route back through the runtime's own OpenAI-compatible endpoint, so they use the installation's provider configuration and appear in its usage. It is not an ACP harness and has no agent id; the ACP entry points refuse it by name with `ACP_AGENT_NOT_ACP_CAPABLE`.

| Needs | Value |
|---|---|
| Ports | None |
| Environment | None of its own; the skill sets the model routing per invocation |
| State on disk | A `.claw/` directory inside the workspace it runs in |

State: shipped and vendored. It is one of several coding harnesses the platform can drive; see [Coding harness](../subsystems/coding-harness.md).

## Relay

A single fixed HTTPS callback address for OAuth flows, so a provider application can be registered once against one URL while many installations, each on its own hostname, use it.

It is a Cloudflare Worker named `oauth-relay`, one file at `services/relay/src/index.ts`, deployed with wrangler. The runtime never connects to it. `runtime/src/workspaces/sync.ts` builds the provider authorisation URL with the relay's `/cb` as the redirect and a base64url `state` carrying the installation's return URL, a payload and an HMAC-SHA-256 signature over that payload. The provider redirects the browser to the relay; the relay verifies the signature, strips the return URL and signature out of the state and issues a 302 to the installation's `/oauth/callback`. The return URL must be https and must not point back at the relay. Only `GET /cb` and `GET /health` exist.

It stores nothing: no database, no cache, no log of codes.

| Needs | Value |
|---|---|
| Ports | None; it runs on Cloudflare's edge |
| Worker secret | `RELAY_SECRET`, with `HMAC_SECRET` accepted as an older name |
| Runtime side | `RELAY_SECRET` set to the same value, `RELAY_CALLBACK_URL`, and the client id and secret for each cloud provider |

State: shipped. It is used by workspace cloud sync, whose OAuth start path fails with a missing-variable message when the two runtime variables are absent. See [Workspaces and cloud sync](../subsystems/workspaces.md).

## Other containers in the deployment

`ops/deploy/docker-compose.yml` wires four more containers that are not part of `services/`: Traefik, routing by path prefix to the UI or the runtime; the built static web UI; and Fold, the memory store ([Fold](../memory/fold.md)), with its Qdrant vector store, separate images the runtime reaches over HTTP using `FOLD_URL` and `FOLD_TOKEN`. Fold is pointed back at the runtime's `/v1` endpoint as its model provider, so its indexing runs on the installation's own accounts. Without `FOLD_URL` the features that use it report themselves not configured.

## What a complete installation runs

All of it: the runtime and the web UI behind something that routes HTTP to both, the vault broker, `player-one-docs` and `claw` inside the runtime image, the voice bot, the search indexer, Fold with its Qdrant vector store, and the relay deployed once for every installation that uses it. Each backs a feature the product promises: voice, chat and workspace search, semantic memory search, workspace cloud sync.

The runtime does start without one of them. The feature it backs then reports itself unconfigured on the matching Admin page and the rest keeps working, which is useful while a service is being repaired and is not a supported way to run Player One.

## Related

- [Architecture overview](../architecture/README.md)
- [Anatomy of a tenant installation](../architecture/tenant-instance.md)
- [Runtime overview](../runtime/README.md)
- [Voice](../subsystems/voice.md)
- [Vault](../subsystems/vault.md)
- [Workspaces and cloud sync](../subsystems/workspaces.md)
- [Coding harness](../subsystems/coding-harness.md)
- [Fold, full-text search and context search](../memory/search.md)
- [Web UI architecture](../ui/README.md)
- [Self-hosting](../operate/self-hosting.md)
- [Search deployment](../operate/search.md)
- [Environment variables](../reference/environment.md)
