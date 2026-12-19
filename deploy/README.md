# Self-hosting Arc (Player One)

Arc is a self-hosted workspace and agent runtime: a Node.js runtime (`gateway`) paired with a static web UI (`ui`), a Traefik reverse proxy (`traefik`), and a SQLite FTS5 full-text search indexer (`search-indexer`). Optional Docker Compose profiles add semantic memory search (`fold` + `qdrant`) and real-time voice calls (`voice-bot`).

## Prerequisites

- **Linux (x86_64 or arm64)**, **macOS (Apple Silicon or Intel)**, or **Windows via WSL2** (Ubuntu or another Linux distribution).
- At least 8 GiB of RAM (16 GiB recommended if enabling Fold Community and voice, or building from source) and at least 15 GiB of free disk space.
- `curl`, `tar`, and `openssl`. Docker Engine 26.0 or later with Docker Compose 2.26.0 or later is required (the `fold` service mounts one subpath of a volume, which older versions reject for the whole Compose file). The one-line installer can set up Docker (or Homebrew and Colima on macOS) for you after asking, and `install.sh` and `upgrade.sh` stop before changing anything on an older Docker, naming the versions found and how to update.
- An AI model provider account (API key or subscription) to connect in the app once it is up. Nothing answers until a provider is connected, and credentials are stored in the encrypted vault from the UI rather than in plaintext `.env` files.

## One-line install (recommended)

```bash
curl -fsSL https://1p.dev/install | bash
```

The installer fetches the latest release, checks memory and disk space, offers to set up Docker if it is missing, downloads only `deploy/` for that release into `~/arc`, writes a pinned `.env` with generated secrets (never `latest`), starts the stack, and runs `./smoke-check.sh`. It sends no telemetry.

Re-running the installer will never overwrite an existing `.env`; it offers to run `./upgrade.sh` for the latest release instead.

To install a specific release or run unattended, pass flags directly to the script (run `install.sh --help` for the full list):

```bash
curl -fsSL https://1p.dev/install | bash -s -- \
  --non-interactive --install-docker --username admin --password-file /path/to/password \
  --url https://arc.example.com --with-fold --no-voice \
  --fold-ollama-url http://host.docker.internal:11434
```

When you choose Fold, the installer asks once for its embedding provider: your own Ollama URL, a free Google Gemini API key (hidden input), or skip. Unattended installs pass `--fold-ollama-url <url>` or `--fold-embedding-key-file <path>` (a file holding the Gemini key; the key itself never goes on the command line). See [Fold embedding provider](#fold-embedding-provider).

## Upgrading

Move to a newer pinned release with one command from your install directory:

```bash
cd ~/arc
./upgrade.sh v4.2.0
```

The upgrade script shows the release notes, offers a full backup of Arc and Fold Community first, pulls the new images, updates your pinned versions (keeping any versions you set yourself in `.env`), restarts the stack, and runs `./smoke-check.sh`.

- **Database changes only go forward; going back needs this backup.**
- Pass `--backup` to back up without prompting, or `--no-backup` to skip the backup.
- Moving to an older version is refused unless you pass `--restore <backup-dir>`.

## Restoring a backup

Backups are saved under `~/arc/backups/` with SHA-256 checksums and restricted permissions (`700`/`600`). Because a backup contains `.env` and your vault keyring, keep it private and never share or commit it.

To restore a backup:

```bash
cd ~/arc
./restore.sh backups/<backup-folder>
```

## Five-step quick start (manual)

1. **Clone the repository and enter `deploy/`:**

   ```bash
   git clone https://github.com/1p-dev/arc.git
   cd arc/deploy
   ```

2. **Create `.env` from the template:**

   ```bash
   cp .env.example .env
   ```

3. **Fill in the five required values in `deploy/.env`:**

   | Variable | What to set |
   | --- | --- |
   | `PLAYER_ONE_GATEWAY_TOKEN` | Output of `openssl rand -hex 32` |
   | `PLAYER_ONE_INTERNAL_SECRET` | Output of `openssl rand -hex 32` |
   | `PLAYER_ONE_SEED_USERNAME` | Initial operator username (default `admin`) |
   | `PLAYER_ONE_SEED_PASSWORD` | Strong password for the initial operator account |
   | `PLAYER_ONE_PUBLIC_URL` | Browser-facing URL (`http://localhost:8080` locally, or `https://arc.example.com` behind TLS) |

   Everything else in `.env.example` is optional and works untouched.

4. **Start the stack:**

   ```bash
   # Pull published images (published to ghcr.io/1p-dev/arc/* from public go-live onwards):
   docker compose up -d

   # Or build every service locally from this repository (works today with no registry credentials):
   docker compose up -d --build
   ```

   Published prebuilt images at `ghcr.io/1p-dev/arc/{gateway,ui,search-indexer,voice-bot}` are published from public go-live onwards. Building from source with `docker compose up -d --build` compiles the runtime, the Go credential broker (`services/vault`), the web UI, and the search indexer entirely from public base images and this repository.

5. **Run the smoke check and open the app:**

   ```bash
   ./smoke-check.sh
   ```

   First boot warms up the runtime and runs initial SQLite migrations, which typically takes 30–90 seconds. Once `./smoke-check.sh` reports all checks passing, open your `PLAYER_ONE_PUBLIC_URL` (default `http://localhost:8080`), sign in with your seeded username and password, and connect a model provider on the Accounts page.

## Services and ports

| Service | Profile | Internal port | Host port | Role |
| --- | --- | ---: | ---: | --- |
| `traefik` | default | `80` | `${HTTP_PORT:-8080}` | Front-door reverse proxy routing `/` to `ui` and runtime routes (`/api`, `/health`, `/ws`, `/v1`, `/mcp`, `/webhooks`, `/hooks/`, `/oauth/`, `/proxy/`, `/__a2a__`, `/__apps__`, `/__avatars__`, `/__avatar-pool__/`, `/__branding__`, `/__files__`, `/__jobs__`) to `gateway`. Its insecure dashboard is disabled by default. |
| `ui` | default | `80` | — | Static single-page web app served by nginx with per-build CSP headers. |
| `gateway` | default | `18789` | — | Arc runtime, including the embedded `player-one-vault` credential broker and the document toolchain. |
| `search-indexer` | default | `4318` | — | SQLite FTS5 full-text search index over chats, jobs, agents, skills, and workspace files. |
| `fold` | `fold` | `3030` | — | Optional semantic memory indexer (`--profile fold`). |
| `qdrant` | `fold` | `6333`, `6334` | — | Vector store backing `fold` (`--profile fold`). |
| `voice-bot` | `voice-bot` | `7860` | — | Optional real-time voice gateway exposed at `/voice-bot` (`--profile voice-bot`). |

### What else is in the system

- **Credential broker (`services/vault/`) and document runtime:** Both ship inside the `gateway` container image and need no separate Compose service. `deploy/start.sh` supervises `player-one-vault` under its own Linux user (`player-one-vault`) with isolated Unix sockets under `/run/player-one-vault`. For bare-metal Linux installs without Docker, `deploy/systemd/player-one-vault.service` provides the hardened systemd unit (installed by `scripts/install-player-one-vault.sh`).
- **Coding harnesses:** External CLI harnesses (such as Claude Code, Codex, or Antigravity CLI) are invoked by the runtime when enabled and persist their tool installations under the `player-one-tools` / `player-one-state` volumes.
- **Hosted relay (optional, not self-hosted):** Mobile push notifications and cloud OAuth relays are hosted services rather than self-hosted containers; core self-hosted Arc runs without them, and OAuth connections work directly through your own `PLAYER_ONE_PUBLIC_URL` (`/oauth/`).
- **Sandbox images (built, not run by Compose):** Agent sandboxes use standalone images defined in `runtime/Dockerfile.sandbox`, `runtime/Dockerfile.sandbox-common`, and `runtime/Dockerfile.sandbox-browser`. Build them on the host when you want isolated per-session container sandboxes:

  ```bash
  docker build -t player-one-sandbox:bookworm-slim -f runtime/Dockerfile.sandbox runtime
  docker build -t player-one-sandbox-common:bookworm-slim -f runtime/Dockerfile.sandbox-common runtime
  docker build -t player-one-sandbox-browser:bookworm-slim -f runtime/Dockerfile.sandbox-browser runtime
  ```

## Optional profiles

### Fold semantic memory (`--profile fold`)

Arc runs cleanly without Fold: when `FOLD_URL` is unset, every Fold hook skips silently and `context_search` uses the bundled SQLite FTS5 `search-indexer` and local catalogues.

**What Fold can read:** your workspaces only (uploads, imports and agent memory notes), read-only. Fold's container mounts just the `workspaces` folder of `player-one-home` and runs as the gateway's own user (uid 1000), so it never sees the vault keys, sign-in stores, settings (`1p.json`, `.env`) or chat histories. Files a sandboxed agent keeps private to its own user stay unreadable to Fold as well.

**First index:** Fold indexes each project once, on its next index pass (a change in it, or a rebuild). The summaries use your Arc model and the vectors use your embedding provider. Files over 2 MiB are skipped; raise `INDEXING_MAX_FILE_BYTES` in `.env` to include them. Rebuild a memory space to index its older files at once.

To enable semantic memory search with Fold and Qdrant:

1. Ensure you have pull access to `ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.3}` (or set `FOLD_IMAGE` to point at a custom Fold image).
2. In `deploy/.env`, set `FOLD_URL=http://fold:3030` and generate `FOLD_TOKEN`:

   ```bash
   printf "fold_%s_%s\n" "$(openssl rand -hex 4)" "$(openssl rand -base64 32 | tr -d '/+=' | head -c 32)"
   ```

3. Give Fold an embedding provider in `deploy/.env` (see [Fold embedding provider](#fold-embedding-provider)).
4. Start the stack with the `fold` profile:

   ```bash
   docker compose --profile fold up -d
   ```

#### Fold embedding provider

Fold needs an embedding provider; summaries use Arc's own model. Fold's semantic search turns text into vectors with an embedding provider, and Fold Community has no built-in one. Without a provider, Fold starts and Arc keeps working, but Fold memory search is off: Fold-backed searches return an error, not results. Arc's built-in search (the SQLite FTS5 `search-indexer`) still works. Fold's summaries and other LLM calls go through Arc's own model via the gateway passthrough (`LLM_PROVIDER_ARC_*`), which needs no extra key.

Choose one provider and set it in `deploy/.env`:

1. **Your own Ollama** (stays on your machines): `OLLAMA_URL=http://host.docker.internal:11434`, after running `ollama pull nomic-embed-text` on that machine. The `fold` service maps `host.docker.internal` to the Docker host, so an Ollama on the same host works on Linux as well as Docker Desktop and Colima.
2. **A free Google Gemini API key**: `GOOGLE_API_KEY=<key>`, from [Google AI Studio](https://aistudio.google.com/apikey). Note: this sends your text to Google for embedding.

Fold also reads `OPENAI_API_KEY` and `OPENROUTER_API_KEY` for embeddings. If you set more than one, Fold indexes with the first in this order: Gemini, OpenAI, OpenRouter, Ollama.

Then run `docker compose up -d`. `./smoke-check.sh` prints a warning (not a failure) while Fold has no working embedding provider.

Set the provider before Fold's first start with one: Fold copies it from `.env` into its own database then, and later picks up only a new key for that same provider. To add or switch to a different provider later, use Fold's provider API (`/providers/embedding`; see Fold Community's provider docs) and reindex, since vectors from different providers don't mix.

Each workspace project Arc makes in Fold skips files over 2 MiB (Fold's per-project `max_file_bytes`, set when Arc attaches the workspace). Lowering a project's `max_file_bytes`, or `INDEXING_MAX_FILE_BYTES`, later removes the memories of already-indexed files that are now over it. Raising it is safe.

### Voice bot (`--profile voice-bot`)

To enable real-time voice calls in the same Compose stack:

1. In `deploy/.env`, set:

   ```env
   VOICE_BOT_URL=ws://voice-bot:7860/tunnel
   VOICE_BOT_PUBLIC_URL=http://localhost:8080/voice-bot
   ```

   Replace `http://localhost:8080` with your `PLAYER_ONE_PUBLIC_URL` when running behind a real domain. No shared secret is required: the runtime authenticates to the voice bot with a credential derived from `PLAYER_ONE_GATEWAY_TOKEN`.

2. Start (or build and start) with the `voice-bot` profile:

   ```bash
   docker compose --profile voice-bot up -d --build
   ```

3. Connect speech-to-text and text-to-speech provider credentials inside the app.

## Environment reference by service

### Runtime (`gateway`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PLAYER_ONE_GATEWAY_TOKEN` | Required | — | Runtime bearer token shared with internal services (`openssl rand -hex 32`). |
| `PLAYER_ONE_INTERNAL_SECRET` | Required | — | Secret authenticating the runtime's internal compatibility API (`openssl rand -hex 32`). |
| `PLAYER_ONE_SEED_USERNAME` | Required | `admin` | Username for the initial operator account seeded on first boot. |
| `PLAYER_ONE_SEED_PASSWORD` | Required | — | Password for the initial operator account seeded on first boot. |
| `PLAYER_ONE_PUBLIC_URL` | Required | `http://localhost:8080` | Browser-facing base URL (no trailing slash), used for redirects, webhooks, and OAuth callbacks. |
| `PLAYER_ONE_GATEWAY_URL` | Optional | *(empty)* | Browser-facing websocket URL. Empty means `ws(s)://<PLAYER_ONE_PUBLIC_URL host>/ws`. Set it only when the browser must reach the runtime elsewhere, and include the `/ws` path. |
| `PLAYER_ONE_CONTENT_URL` | Optional | *(empty)* | Isolated origin URL for agent-hosted web pages (for example `https://pages.example.net`). |
| `PLAYER_ONE_CONTENT_HOST` | Optional | `content.invalid` | Hostname matching `PLAYER_ONE_CONTENT_URL`, routed to `gateway` by Traefik. |
| `PLAYER_ONE_ROUTER_URL` | Optional | *(empty)* | Isolated origin URL for the model-router management UI (distinct from UI and content origins). |
| `PLAYER_ONE_ROUTER_HOST` | Optional | `router.invalid` | Hostname matching `PLAYER_ONE_ROUTER_URL`, routed to `gateway` by Traefik. |
| `PLAYER_ONE_GATEWAY_IMAGE` | Optional | `ghcr.io/1p-dev/arc/gateway:${ARC_VERSION}` | Container image tag for `gateway` (requires `ARC_VERSION` unless overridden). |
| `SEARCH_INDEXER_URL` | Optional | `http://search-indexer:4318` | Internal URL of `search-indexer` (fixed in Compose). |
| `SEARCH_INDEXER_API_KEY` | Optional | *(empty)* | Shared key guarding `search-indexer` write routes. |
| `FOLD_URL` | Optional | *(empty)* | Internal URL of Fold (`http://fold:3030` when using `--profile fold`). Unset disables Fold cleanly. |
| `FOLD_TOKEN` | Optional | *(empty)* | Fold admin token (`fold_<8-hex>_<secret>`), used when `FOLD_URL` is set. |
| `FOLD_WORKSPACE_PREFIX` | Optional | `/player-one/workspaces` | Path inside the Fold container where runtime workspaces are mounted. Keep the default with the bundled `fold` service, which mounts workspaces there. |
| `VOICE_BOT_URL` | Optional | *(empty)* | Internal WebSocket tunnel URL (`ws://voice-bot:7860/tunnel` with `--profile voice-bot`). |
| `VOICE_BOT_PUBLIC_URL` | Optional | *(empty)* | Browser-facing voice bot URL (`https://arc.example.com/voice-bot`). |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Optional | *(empty)* | First-boot import hints offered once on the Accounts page; leave unset and connect providers in the UI. |
| `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | Optional | *(empty)* | Optional messaging channel tokens. |
| `PLAYER_ONE_STATE_DIR` | Internal | `/data/state` | Container path for persistent runtime state. |
| `PLAYER_ONE_VAULT_KEY_FILE` | Internal | `/home/node/.1p/vault-keys/keyring.json` | Vault key-encryption-key path (stored on `player-one-home`, separate from `vault.db` on `player-one-state`). |
| `PLAYER_ONE_VAULT_AUTO_INIT` | Internal | `1` | Auto-initialise the vault keyring on a fresh volume. |
| `PLAYER_ONE_DEPLOY` | Internal | `compose` | Marks the gateway as a self-hosted Compose install, so Arc can show hints that need a shell in the install folder. Set in `docker-compose.yml`, not `.env`. |

### Search indexer (`search-indexer`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PLAYER_ONE_SEARCH_INDEXER_IMAGE` | Optional | `ghcr.io/1p-dev/arc/search-indexer:${ARC_VERSION}` | Container image tag for `search-indexer` (requires `ARC_VERSION` unless overridden). |
| `SEARCH_INDEXER_API_KEY` | Optional | *(empty)* | Shared API key matching `gateway`'s `SEARCH_INDEXER_API_KEY`. |
| `SEARCH_INDEXER_PORT` | Internal | `4318` | HTTP listen port inside the Compose network. |
| `SEARCH_INDEXER_DB_PATH` | Internal | `/data/search-indexer.db` | SQLite FTS5 index file path on `search-indexer-data`. |
| `SEARCH_INDEXER_GATEWAY_URL` | Internal | `http://gateway:18789` | Runtime HTTP base URL. |
| `SEARCH_INDEXER_GATEWAY_HEALTH_URL` | Internal | `http://gateway:18789/health` | Readiness URL waited on before initial reconciliation. |
| `SEARCH_INDEXER_GATEWAY_API_KEY_FILE` | Internal | `/data/state/service-credentials/search-indexer-history-read.token` | Read-only history credential generated by the runtime on `player-one-state`. |
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH` | Internal | `/player-one/1p.json` | Symlinked runtime configuration path. |
| `SEARCH_INDEXER_PLAYER_ONE_STATE_DIR` | Internal | `/data/state` | Read-only mount of `player-one-state`. |
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME` | Internal | `/player-one` | Read-only mount of `player-one-home` (skills and workspaces). |
| `SEARCH_INDEXER_PLUGIN_DB_PATH` | Internal | `/data/state/jobs/orchestration.db` | Runtime orchestration SQLite database path. |
| `SEARCH_INDEXER_WORKSPACE_BASE_PATH` | Internal | `/player-one/workspaces` | Workspace root read by the indexer. |
| `SEARCH_INDEXER_HOME_DIR` | Internal | `/home/node` | Runtime user's home directory path for path matching. |

### Fold (`fold`, `--profile fold`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `FOLD_TOKEN` | Required with profile | — | Admin bootstrap token and API key (`fold_<8-hex>_<secret>`). |
| `FOLD_VERSION` | Optional | `0.6.3` | Pinned Fold Community tag used by default (`ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.3}`). |
| `FOLD_IMAGE` | Optional | `ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.3}` | Override the Fold container image directly (leave unset to follow `FOLD_VERSION`). |
| `OLLAMA_URL` | One embedding provider needed for search | *(empty)* | Your own Ollama for Fold's embeddings (`nomic-embed-text`), e.g. `http://host.docker.internal:11434`. See [Fold embedding provider](#fold-embedding-provider). |
| `GOOGLE_API_KEY` | One embedding provider needed for search | *(empty)* | Free Google Gemini API key for Fold's embeddings (sends your text to Google). |
| `OPENAI_API_KEY` | Optional | *(empty)* | OpenAI key for Fold's embeddings. |
| `OPENROUTER_API_KEY` | Optional | *(empty)* | OpenRouter key for Fold's embeddings only. Fold's LLM calls always use the gateway passthrough below. |
| `PORT` | Internal | `3030` | HTTP listen port inside the Compose network. |
| `DATABASE_PATH` | Internal | `/data/fold.db` | Fold SQLite metadata database on `fold-data`. |
| `QDRANT_URL` | Internal | `http://qdrant:6334` | Qdrant gRPC endpoint. |
| `FILE_WATCHER_ENABLED` | Internal | `false` | Keeps indexing driven by the runtime's change notifier. |
| `INDEXING_MAX_FILE_BYTES` | Optional | `2097152` (2 MiB) | Files larger than this are skipped (Fold records the skip) instead of being embedded and summarised. |
| `LLM_PROVIDER_ARC_*` | Internal | *(set in Compose)* | Wires Fold's LLM calls (summaries) to `http://gateway:18789/v1` using `PLAYER_ONE_GATEWAY_TOKEN`. Not used for embeddings. |

### Qdrant (`qdrant`, `--profile fold`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `QDRANT_IMAGE` | Optional | `qdrant/qdrant:v1.13.6` | Pinned Qdrant image compatible with Fold's `qdrant-client`. |
| `QDRANT__TELEMETRY_DISABLED` | Internal | `true` | Disables Qdrant's default anonymised usage telemetry. |

### Web UI build arguments (`ui`)

| Build argument | Required | Default | Description |
| --- | --- | --- | --- |
| `PLAYER_ONE_UI_IMAGE` | Optional | `ghcr.io/1p-dev/arc/ui:${ARC_VERSION}` | Container image tag for `ui` (Compose variable, not a Vite build arg; requires `ARC_VERSION` unless overridden). |
| `VITE_API_URL` | Optional | *(empty)* | Override API base URL only when hosting the UI on a separate origin from the runtime. |
| `VITE_SITE_URL` | Optional | *(empty)* | Base URL substituted into Open Graph meta tags in `index.html`. |
| `VITE_AUTH_MODE` | Optional | *(empty)* | Authentication UI mode override. |
| `VITE_ENABLE_DEVELOPMENT` | Optional | *(empty)* | Set to `1` or `true` to enable the sidebar Development menu. Rebuild `ui` after changing any `VITE_*` value. |

### Voice bot (`voice-bot`, `--profile voice-bot`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PLAYER_ONE_VOICE_BOT_IMAGE` | Optional | `ghcr.io/1p-dev/arc/voice-bot:${ARC_VERSION}` | Container image tag for `voice-bot` (requires `ARC_VERSION` unless overridden). |
| `VOICE_BOT_LOG_LEVEL` | Optional | `info` | Uvicorn and application log level (`debug`, `info`, `warning`, `error`). |
| `VOICE_BOT_HOST` | Internal | `0.0.0.0` | Listen address inside the container. |
| `VOICE_BOT_PORT` | Internal | `7860` | Listen port inside the container. |
| `VOICE_BOOT_MODE` | Internal | `live` | Runs the production voice pipeline. |
| `VOICE_CHAT_TARGET` | Internal | `player-one` | Routes voice turns to the Arc runtime. |

### Reverse proxy (`traefik`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `HTTP_PORT` | Optional | `8080` | Host TCP port mapped to Traefik's `web` entrypoint (`:80`). |
| `TRAEFIK_IMAGE` | Optional | `traefik:v3.6.25` | Pinned Traefik v3.6+ image (multi-arch; compatible with Docker Engine 29+ / API >= 1.40). |
| `ARC_VERSION` | Required | — | Pinned release tag for `ghcr.io/1p-dev/arc/*` images (never `latest`; Compose refuses to start if unset). |

## Putting Arc behind a real domain and TLS

Traefik in `deploy/docker-compose.yml` listens on plain HTTP (`${HTTP_PORT:-8080}`) so it works immediately on localhost or behind an existing TLS terminator (Caddy, nginx, Cloudflare Tunnel, or a load balancer).

1. Terminate TLS on your public reverse proxy and forward all paths — including WebSocket upgrades on `/ws` (and `/voice-bot` if enabled) — to `http://127.0.0.1:${HTTP_PORT:-8080}`. Preserve the `Host`, `X-Forwarded-For`, and `X-Forwarded-Proto` headers.
2. Set `PLAYER_ONE_PUBLIC_URL=https://arc.example.com` in `deploy/.env` and restart `gateway` (`docker compose up -d gateway`).
3. For agent-hosted web pages on a separate origin (recommended so untrusted scripts cannot share browser storage with the operator UI), point a second domain at the same proxy, set `PLAYER_ONE_CONTENT_URL=https://pages.example.net` and `PLAYER_ONE_CONTENT_HOST=pages.example.net`, and recreate `gateway`.

## State, volumes, backups, and upgrades

All persistent data lives in Docker named volumes declared in `deploy/docker-compose.yml`:

| Volume | Mount point(s) | What lives here | Safe to delete? |
| --- | --- | --- | --- |
| `player-one-home` | `gateway:/home/node/.1p`, `search-indexer:/player-one:ro`, `fold:/player-one/workspaces:ro` (the `workspaces` subpath only) | Agent workspaces (`workspaces/`), installed skills (`skills/`), canonical auth profiles, and the vault keyring (`vault-keys/keyring.json`). | **No** — holds workspaces and the vault key-encryption key. |
| `player-one-state` | `gateway:/data/state`, `search-indexer:/data/state:ro` | Live `1p.json` config, SQLite databases (`1p.db`, `sessions.db`, `vault.db`, `jobs/orchestration.db`, `usage.db`, `journal.db`), service credentials, cron state, and persistent tool installs under `/data/state/tools`. | **No** — holds all instance state, chats, and encrypted secrets. |
| `player-one-tools` | `gateway:/data/tools` | Legacy tools mount preserved for older layouts. | Yes, if empty. |
| `search-indexer-data` | `search-indexer:/data` | `search-indexer.db` SQLite FTS5 index. | **Yes** — rebuilt automatically from `player-one-home` and `player-one-state` on next start. |
| `fold-data` | `fold:/data` | `fold.db` semantic index metadata (when `--profile fold` is used). | **Yes** — re-indexed from workspaces (requires re-embedding). |
| `qdrant-data` | `qdrant:/qdrant/storage` | Qdrant vector collections (when `--profile fold` is used). | **Yes** — rebuilt alongside `fold-data`. |

Note that `vault-keys/keyring.json` lives on `player-one-home` while `vault.db` lives on `player-one-state`, so backing up `player-one-state` alone never exposes both the encrypted database and its wrapping key in one archive. Keep backups of both volumes when you want a restorable full-instance snapshot, and store the keyring backup securely.

### Backing up

Stop the stack briefly for a consistent SQLite snapshot (or back up after `docker compose stop`), then archive both irreplaceable volumes:

```bash
docker compose stop gateway search-indexer
for vol in arc_player-one-home arc_player-one-state; do
  docker run --rm -v "${vol}:/src:ro" -v "$(pwd)/backups:/dst" alpine \
    tar czf "/dst/${vol}-$(date -u +%Y%m%dT%H%M%SZ).tar.gz" -C /src .
done
docker compose start gateway search-indexer
```

### Upgrading

```bash
# Published images:
docker compose pull
docker compose up -d

# Or from a source checkout:
git pull
docker compose up -d --build
```

The runtime applies its own forward-only database and state migrations from `runtime/src/migrations/` automatically on startup under one runner and one marker table; there is no separate migration command or manual step.

**Rollback cost:** Migrations are forward-only. Downgrading to an older image tag against a volume that a newer runtime has already migrated is not supported — take a backup of `player-one-home` and `player-one-state` before upgrading, and restore that backup if you need to roll back. Fold now runs as uid 1000 and hands every file in `fold-data` to that user on start; an older release's Fold (uid 999) only re-owns the top of `fold-data`, so after rolling back past this change restore `fold-data` from the backup too, or reindex.

### Logs and troubleshooting

```bash
docker compose ps
docker compose logs -f gateway
docker compose logs --tail 100 search-indexer traefik ui
./smoke-check.sh
```

If `gateway` stays unhealthy past 90 seconds, check `docker compose logs gateway` for pre-flight errors (`deploy/start.sh` and `deploy/docker-setup.mjs` log every boot phase with UTC timestamps).
