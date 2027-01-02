# Self-hosting

This page installs a complete Player One installation on one machine with Docker Compose: the runtime with the vault broker inside it, the web UI, a reverse proxy, the search indexer, Fold with Qdrant for memory search (part of Arc, always started), and an optional profile for the voice bot (`--profile voice-bot`). See `deploy/README.md` for the full per-service environment reference, volume layout, and smoke check. For what a customer meets afterwards, start at [Your installation](https://docs.1p.dev/parts/your-installation/).

Use the compose route for anything you intend to keep. Running the runtime from source, on [Setting up a development environment](../develop/setup.md), is for editing the code; it reaches a chat without the services and leaves search, semantic memory and voice unconfigured.

## Before you start

Run one Arc per machine: the installer stops before changing anything if it finds one already there.

- A Linux host with Docker Engine 26.0 or later and the Compose plugin 2.26.0 or later (the Compose file mounts one subpath of a volume into Fold, which older versions reject), git, and enough memory for the stack: the runtime, a headless Chromium it starts on demand, the indexer, Fold and Qdrant. Eight gigabytes is a sensible floor.
- A hostname the browser can reach if this is more than a local trial, and a reverse proxy or DNS pointing it at the port you choose below.
- An account with an AI provider to connect once the app is up. Nothing in Player One answers until one is connected, and the credential goes into the vault from the app rather than into a file.

## 1. Clone the repository

```bash
git clone https://github.com/1p-dev/arc.git
cd arc/deploy
```

## 2. Write the environment file

```bash
cp .env.example .env
```

Fill in the required values. Generate every secret with `openssl rand -hex 32`.

| Variable | Set it to |
|---|---|
| `PLAYER_ONE_GATEWAY_TOKEN` | A generated secret. The runtime's own token, which the services present to it |
| `PLAYER_ONE_INTERNAL_SECRET` | A generated secret. The runtime's internal API is authenticated with it |
| `PLAYER_ONE_SEED_USERNAME`, `PLAYER_ONE_SEED_PASSWORD` | The first operator account, created on first start. Both must be set or no user is created |
| `PLAYER_ONE_PUBLIC_URL` | The address the browser will use to reach the installation: `http://localhost:8080` for a local trial, or `https://<your hostname>` behind your own TLS proxy |
| `GOOGLE_API_KEY`, `OPENROUTER_API_KEY` or `OLLAMA_URL` | One of the three: the embedding provider for memory search. The line is commented out in the file |
| `ARC_VERSION` | The release to run, without a leading `v`; uncomment it in the file. From a checkout, use the value in `deploy/versions.env`. Compose refuses to start without it, also with `--build` |

Fold needs one embedding provider: uncomment `GOOGLE_API_KEY`, `OPENROUTER_API_KEY` or `OLLAMA_URL` in `.env` and set it. Nothing on this route asks for it. Optional values (`HTTP_PORT`, `SEARCH_INDEXER_API_KEY`, `FOLD_URL`/`FOLD_TOKEN`, `VOICE_BOT_URL`/`VOICE_BOT_PUBLIC_URL` for `--profile voice-bot`) work untouched out of the box and are documented per service in `deploy/README.md`.

Two lines in the file offer a place for a provider API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`). Leave them unset and connect the account in the app in step 5, so the credential lands in the encrypted vault rather than in a file on disk.

## 3. Start the stack

```bash
# Pull published images (published to ghcr.io/1p-dev/arc/* from public go-live onwards):
docker compose up -d

# Or build Arc's own images locally from this checkout (Traefik, Fold and Qdrant are still pulled):
docker compose up -d --build
```

Verify the installation with `./smoke-check.sh`.

| Service | What it is |
|---|---|
| `traefik` | The front door on `HTTP_PORT`, routing by path to the UI and the runtime (insecure dashboard off by default) |
| `ui` | The web app, built from `Dockerfile.ui` |
| `gateway` | The runtime, built from the root `Dockerfile`, with the vault broker and the document toolchain inside the image |
| `search-indexer` | The full-text index over chats, jobs, agents, skills and workspace files |
| `fold` | The memory store behind search by meaning, part of Arc; summaries use the runtime's own model accounts through its endpoint, embeddings use the one embedding provider in `.env` |
| `qdrant` | Fold's vector store |
| `voice-bot` *(optional, `--profile voice-bot`)* | Real-time voice call service exposed at `/voice-bot` |

Expected result: `./smoke-check.sh` passes, `docker compose ps` shows every service up, and `gateway` reads `healthy` once its warm-up has finished (typically 30–90 seconds on first start).

State lives in Docker named volumes (`player-one-home`, `player-one-state`, `player-one-tools`, `search-indexer-data`, `fold-data`, `qdrant-data`, and `fold-secret` for Fold's token when `.env` has none). Fold mounts only the `workspaces` folder of `player-one-home`, read-only, and runs as the gateway's user, so it reads workspaces and memory notes but never the vault keys, sign-in stores, settings or chat histories. `deploy/README.md` documents what lives in each volume, backups, and forward-only migrations, and [Anatomy of a tenant installation](../architecture/tenant-instance.md) says what each part of it is.

## 4. Sign in

Open `http://localhost:8080`, or your hostname, and sign in with the seeded username and password.

## 5. Connect a provider

Until a provider account is connected the app shows only the provider manager. Connect one there, by signing in to a subscription or pasting an API key; the credential goes to the vault. Then send a first message.

Expected result: a reply, and Admin > Runtime (`/admin/gateway`) showing the component versions, including Fold's. Admin > Chat Index (`/admin/search`, behind the Advanced toggle) reads Healthy and Admin > Fold (`/admin/fold`) opens on its inventory, which fills as agents and spaces are indexed. [Search deployment](search.md) covers the two indexes in depth.

## 6. Add the voice bot

Voice runs either as an optional profile in `deploy/docker-compose.yml` (set `COMPOSE_PROFILES=voice-bot` in `deploy/.env` — or append `,voice-bot` if `COMPOSE_PROFILES` already lists other profiles — then run `docker compose up -d`, adding `--build` when building from a source checkout) or as its own standalone service from `services/voice-bot/` when one deployment serves several installations.

Set two lines in `deploy/.env` and recreate `gateway`: `VOICE_BOT_URL=ws://voice-bot:7860/tunnel` (the runtime connects outward to it) and `VOICE_BOT_PUBLIC_URL` to the address a browser reaches it at (for example `https://<your hostname>/voice-bot`). No shared secret is needed: the runtime proves itself to the voice bot with a credential derived from its own token. Speech credentials are connected in the app afterwards, by asking the assistant. Admin > Voice > Services (`/admin/voice/services?open=checks`) runs the four checks of whether calls can connect.

## 7. Cloud drives

Workspace cloud sync needs nothing set on the server. Google Drive rides the installation's Google Workspace connection; Dropbox, OneDrive and Box each sign in through an app the user creates in the provider's own developer console, set up in chat: clicking a drive in Workspaces opens a setup chat in which the assistant gives the exact redirect URI for this installation, walks through the console, and takes the app's secret through a secure form into the Vault. The providers accept only an https redirect URI, so the installation needs a public https address in `PLAYER_ONE_GATEWAY_PUBLIC_URL` or `PLAYER_ONE_PUBLIC_URL`, and the front door must route `/oauth/` to the runtime (the reference Compose file does).

## Updating

```bash
git pull
docker compose build
docker compose up -d
```

The runtime restarts, which drops any reply in flight and any flow run mid-step; jobs and suspended runs resume. On the next visit the update gate walks the operator through what changed, when a release carries notes: see [Update gate and release notes](../subsystems/update-gate.md).

## If something is wrong

[Health and troubleshooting](health.md) has the endpoints and the first checks. The short version: `docker compose ps` and `docker compose logs gateway` first, then the runtime's `/health` from inside the network, then Admin > Resources (`/admin/resources`) for pressure and disk.

## Related

- [Operating Player One](README.md), [Providers](providers.md), [Search deployment](search.md), [Health and troubleshooting](health.md)
- [Services](../services/README.md), for each service in depth
- [Configuration](../runtime/configuration.md) and [Environment variables](../reference/environment.md)
- [Building and releasing](../develop/build.md), for the images
- [UI assets from a CDN](ui-asset-origin.md), to serve the web UI's build files from another host
