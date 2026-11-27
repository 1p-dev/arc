# Self-hosting

This page installs a complete Player One installation on one machine with Docker Compose: the runtime with the vault broker inside it, the web UI, a reverse proxy, the search indexer, and Fold with its Qdrant vector store. It documents the compose files as they are in `ops/deploy/` today; the deployment layout is being reworked and this page will follow it. For what a customer meets afterwards, start at [Your installation](https://docs.1p.dev/parts/your-installation/).

Use the compose route for anything you intend to keep. Running the runtime from source, on [Setting up a development environment](../develop/setup.md), is for editing the code; it reaches a chat without the services and leaves search, semantic memory and voice unconfigured.

## Before you start

- A Linux host with Docker and the Compose plugin, git, and enough memory for the stack: the runtime, a headless Chromium it starts on demand, the indexer, Fold and Qdrant. Eight gigabytes is a sensible floor.
- A hostname the browser can reach if this is more than a local trial, and a reverse proxy or DNS pointing it at the port you choose below.
- An account with an AI provider to connect once the app is up. Nothing in Player One answers until one is connected, and the credential goes into the vault from the app rather than into a file.

## 1. Clone the repository

```bash
git clone https://github.com/1p-dev/arc.git
cd 1p/ops/deploy
```

## 2. Write the environment file

```bash
cp .env.example .env
```

Fill in these values. Generate every secret with `openssl rand -hex 32` unless the line says otherwise.

| Variable | Set it to |
|---|---|
| `PLAYER_ONE_INTERNAL_SECRET` | A generated secret. The runtime's internal API is authenticated with it |
| `PLAYER_ONE_SEED_USERNAME`, `PLAYER_ONE_SEED_PASSWORD` | The first operator account, created on first start. Both must be set or no user is created |
| `PLAYER_ONE_GATEWAY_URL` | The address the browser will use to reach the runtime: `http://localhost:8080` for a local trial, or `https://<your hostname>` behind your own proxy |
| `HTTP_PORT` | The port Traefik listens on, `8080` by default |
| `PLAYER_ONE_GATEWAY_TOKEN` | A generated secret. The runtime's own token, which the services present to it |
| `SEARCH_INDEXER_API_KEY` | A generated secret, uncommented. Guards the indexer's write routes |
| `FOLD_TOKEN` | Fold's admin key, uncommented, in the shape the file's comment gives (a `fold_` prefix, eight hex characters, a secret). The runtime provisions Fold with it on first start and uses it afterwards |
| `VOICE_BOT_URL`, `VOICE_BOT_PUBLIC_URL` | Leave for step 6 |

One line in the file offers a place for a provider API key. Leave it unset and connect the account in the app in step 5, so the credential lands in the encrypted vault rather than in a file on disk.

## 3. Start the stack

```bash
docker compose up -d --build
```

The first run builds the runtime and UI images from the checkout and pulls the rest.

| Service | What it is |
|---|---|
| `traefik` | The front door on `HTTP_PORT`, routing by path to the UI and the runtime |
| `ui` | The web app, built from `Dockerfile.ui` |
| `gateway` | The runtime, built from the root `Dockerfile`, with the vault broker and the document toolchain inside the image |
| `search-indexer` | The full-text index over chats, jobs, agents, skills and workspace files |
| `fold` | The memory store behind search by meaning, using the runtime's own model accounts through its endpoint |
| `qdrant` | Fold's vector store |

Expected result: `docker compose ps` shows every service up, and the runtime's health check reads `healthy` once its warm-up has finished, which can take a minute or two on first start.

State lives in bind mounts under `.docker-volumes/` at the repository root: the runtime's state directory and tools, the indexer's database, Fold's database and Qdrant's storage. Back that directory up, and [Anatomy of a tenant installation](../architecture/tenant-instance.md) says what each part of it is.

## 4. Sign in

Open `http://localhost:8080`, or your hostname, and sign in with the seeded username and password.

## 5. Connect a provider

Until a provider account is connected the app shows only the provider manager. Connect one there, by signing in to a subscription or pasting an API key; the credential goes to the vault. Then send a first message.

Expected result: a reply, and Admin > Runtime (`/admin/gateway`) showing the component versions, including Fold's. Admin > Chat Index (`/admin/search`, behind the Advanced toggle) reads Healthy and Admin > Fold (`/admin/fold`) opens on its inventory, which fills as agents and spaces are indexed. [Search deployment](search.md) covers the two indexes in depth.

## 6. Add the voice bot

Voice runs as its own service, so that one deployment can serve several installations. From `services/voice-bot/`, `docker compose up -d --build` starts it on port 7860 with Traefik labels of its own; join it to the stack's network with `docker network connect --alias voice-bot <stack network> <voice-bot container>`, or use its override file to join an external Traefik network.

Then set two lines in `.env` and restart the runtime: `VOICE_BOT_URL=ws://voice-bot:7860/tunnel` (the runtime connects outward to it) and `VOICE_BOT_PUBLIC_URL` to the address a browser reaches it at (the browser opens only a WebSocket there; the runtime starts and ends calls over HTTP at `VOICE_BOT_URL`'s host). No shared secret is needed: the runtime proves itself to the voice bot with a credential derived from its own token. Speech credentials are connected in the app afterwards, by asking the assistant. Admin > Voice Models > Health and agents (`/admin/voice/health`) runs the four health checks.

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
