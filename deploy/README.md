# Self-hosting Arc (Player One)

Arc is a self-hosted workspace and agent runtime: a Node.js runtime (`gateway`) paired with a static web UI (`ui`), a Traefik reverse proxy (`traefik`), a SQLite FTS5 full-text search indexer (`search-indexer`), and memory search by meaning (Fold Community: `fold` + `qdrant`), which is part of Arc. An optional Docker Compose profile adds real-time voice calls (`voice-bot`).

## Prerequisites

- **Linux (x86_64 or arm64)**, **macOS (Apple Silicon or Intel)**, or **Windows via WSL2** (Ubuntu or another Linux distribution; tested with Ubuntu on Windows 11 with WSL already installed). On Windows, run every command in this guide in the Ubuntu window, not in PowerShell or Git Bash: see [Windows (WSL2)](#windows-wsl2).
- At least 8 GiB of RAM (16 GiB recommended if enabling voice, or building from source) and at least 15 GiB of free disk space. On Windows, this is the memory inside WSL2, which gets half of the PC's memory by default, so use a PC with 16 GiB or more (or see [Windows (WSL2)](#windows-wsl2)).
- **An embedding provider for memory search**, which the install needs: a Google Gemini API key (free tier; see [Getting a free Gemini API key](#getting-a-free-gemini-api-key)), an OpenRouter API key, or your own Ollama. See [Memory search (Fold)](#memory-search-fold).
- `curl`, `tar`, and `openssl`. Docker Engine 26.0 or later with Docker Compose 2.26.0 or later is required (the `fold` service mounts one subpath of a volume, which older versions reject for the whole Compose file). The one-line installer can set up Docker (or Homebrew and Colima on macOS) for you after asking, and `install.sh` and `upgrade.sh` stop before changing anything on an older Docker, naming the versions found and how to update.
- `install.sh`, `upgrade.sh` and `restore.sh` check the Docker endpoint in effect (`DOCKER_HOST` or the active Docker context, which `docker context show` prints) before changing anything, and refuse remote endpoints (`ssh://` or `tcp://` to another host) by default. Switch to a local Docker context (or unset `DOCKER_HOST`), or pass `--allow-remote-docker` if you intend to target that remote host. The check reads your own Docker context, and if the installer has to use `sudo docker`, root's context applies instead.
- An AI model provider account (API key or subscription) to connect in the app once it is up. Nothing answers until a provider is connected, and credentials are stored in the encrypted vault from the UI rather than in plaintext `.env` files.

## Windows (WSL2)

> **Tested on Windows 11 with WSL already installed.** Not tested yet: Windows 10, the first `wsl --install` and the restart after it.

Arc is designed to run on Windows 10 and 11 inside WSL2, with Ubuntu.

The one-line install doesn't work in PowerShell, Command Prompt or Git Bash.

1. Open PowerShell as Administrator (right-click it and select **Run as administrator**) and run `wsl --install`. This turns on WSL2 and installs Ubuntu. See Microsoft's [Install WSL](https://learn.microsoft.com/windows/wsl/install) page.
2. Restart your PC. Then open **Ubuntu** from the Start menu. The first time, it asks you to create a Linux user name and password, which have nothing to do with your Windows ones; nothing appears on screen while you type the password. Remember that password, because the installer asks for it when it sets up Docker.
3. In the Ubuntu window, run the [one-line install](#one-line-install-recommended).
4. When it finishes, open `http://localhost:8080` in your Windows browser.

- If `wsl --install` fails with error `0x80370102`, make sure virtualisation is enabled in your PC's BIOS (usually under the CPU options; your PC maker's instructions say how), then run it again. See Microsoft's [Enable virtualization on Windows](https://support.microsoft.com/windows/c5578302-6e43-4b4b-a449-8ced115f58e1) and [WSL troubleshooting](https://learn.microsoft.com/windows/wsl/troubleshooting) pages.
- WSL2 gets half of your PC's memory by default, and Arc needs 8 GB inside it, so a PC with 16 GB should be enough. On a PC with 12 GB, give WSL2 more in the **WSL Settings** app from the Start menu, or put these two lines in `C:\Users\<you>\.wslconfig`. Then run `wsl --shutdown` in PowerShell and open Ubuntu again:

  ```ini
  [wsl2]
  memory=8GB
  ```

- Docker: the installer offers to install Docker Engine inside Ubuntu. If you already use Docker Desktop, say no, turn on its WSL integration for Ubuntu (**Settings** > **Resources** > **WSL Integration**), and run the installer again. If you let the installer set Docker up, Docker's own script first recommends Docker Desktop and waits 20 seconds; you can leave it and it carries on.
- Closing the Ubuntu window stops Arc. Open Ubuntu again to bring it back.

## One-line install (recommended)

On Windows, run this in the Ubuntu window, not in PowerShell ([how](#windows-wsl2)).

```bash
curl -fsSL https://1p.dev/install | bash
```

The installer fetches the latest release, checks memory and disk space, offers to set up Docker if it is missing, downloads that release and keeps only its `deploy/` files in `~/arc`, writes a pinned `.env` with generated secrets (never `latest`), starts the stack, and runs `./smoke-check.sh`. It sends no telemetry.

Re-running the installer will never overwrite an existing `.env`; it offers to run `./upgrade.sh` for the latest release instead.

Only one Arc installation is supported per machine (every install shares the `arc` Docker Compose project and volumes, and the proxy watches containers across the Docker daemon). If an existing running or stopped `arc` project (or its data volumes) is already present, the installer stops before changing anything and names that folder. To move an installation, stop it (`docker compose stop`), move the folder yourself, and start it again from the new folder (`docker compose up -d --force-recreate`, which updates Docker's folder record while keeping your data volumes); to replace it with a fresh install, back up its data and run `docker compose down -v` (which deletes all existing data volumes) from the existing folder first.

To install a specific release or run unattended, pass flags directly to the script (run `install.sh --help` for the full list):

```bash
curl -fsSL https://1p.dev/install | bash -s -- \
  --non-interactive --install-docker --username admin --password-file /path/to/password \
  --url https://arc.example.com --no-voice \
  --fold-gemini-key-file /path/to/gemini-key
```

Memory search (Fold Community) is part of Arc, and it needs an embedding provider. The installer always asks for one, and the install doesn't finish without it: a Google Gemini API key, an OpenRouter API key, or your own Ollama (keys are typed with hidden input). Unattended installs pass exactly one of `--fold-gemini-key-file <path>`, `--fold-openrouter-key-file <path>` or `--fold-ollama-url <url>`; a key is read from a file, never from the command line. Without one of these flags an unattended install stops before changing anything. See [Memory search (Fold)](#memory-search-fold).

## Upgrading

At start and every 30 minutes a running installation fetches the signed update file from `updates.1p.dev` and, when there is a newer one, the model list from `models.1p.dev` (the request carries the Arc version; set `PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off` in `.env` to stop the model list). New versions of Arc and notices from 1p wait until you choose under **Admin → Installation → Runtime → Updates**; with **"Tell me first"** they arrive in your Inbox. New versions are also on [GitHub Releases](https://github.com/1p-dev/arc/releases) (to get notified there, open the [repository on GitHub](https://github.com/1p-dev/arc), click **Watch** > **Custom**, and select **Releases**). Arc never updates itself: run `./upgrade.sh <version>`.

Once models are configured, a running installation also fetches model prices from `openrouter.ai`, at start and once a day. The web app loads its fonts from Google Fonts in your browser.

Move to a newer pinned release with one command from your install directory (running `docker compose pull` and `docker compose up -d` alone fetches the same version again, because `.env` pins `ARC_VERSION` and companion versions):

```bash
cd ~/arc
./upgrade.sh <version>
```

The upgrade script shows the release notes, offers a full backup of Arc and Fold Community first, pulls the new images, updates your pinned versions (keeping any versions you set yourself in `.env`), restarts the stack, and runs `./smoke-check.sh`.

- **Database changes only go forward; going back needs this backup.**
- Pass `--backup` to back up without prompting, or `--no-backup` to skip the backup.
- Moving to an older version is refused unless you pass `--restore <backup-dir>`.
- **Disk space and memory:** `./upgrade.sh` checks for at least 8 GiB of RAM and 15 GiB of free disk space in the install directory first (pass `--force-preflight` to go on anyway), and when backing up it checks the backup folder (`backups/` by default, or `--backup-dir`) for the combined size of the backed-up volumes plus 20% and 256 MiB before stopping Arc. After the pull, and again after a backup, it checks the disk where Docker keeps Arc's data, which can be another one than the install directory's; see [Disk space for an upgrade](#disk-space-for-an-upgrade) below.
- `upgrade.sh` replaces `.env` by a rename, so a symlinked `.env` becomes a plain file; point the link back afterwards if you keep `.env` elsewhere.

**Fold comes with the upgrade.** An Arc installed without Fold gets Fold and qdrant on its next upgrade, with no `.env` step: the gateway makes Fold's token itself (see [Fold's token](#folds-token)). Fold still needs an embedding provider. If `.env` has none, `./upgrade.sh` stops before changing anything and names the flag to add one, for example:

```bash
./upgrade.sh <version> --fold-gemini-key-file ~/gemini-key
```

An upgrade run by an `upgrade.sh` from an older release can't ask for a provider. Fold then waits, and the smoke check at the end fails with a line saying how to add one; Arc itself keeps working. Put your key in `.env` as `GOOGLE_API_KEY` (or set `OPENROUTER_API_KEY` or `OLLAMA_URL` instead) and run `docker compose up -d`.

## Restoring a backup

Backups are saved under `~/arc/backups/` with SHA-256 checksums and restricted permissions (`700`/`600`). Because a backup contains `.env` and your vault keyring, keep it private and never share or commit it.

To restore a backup:

```bash
cd ~/arc
./restore.sh backups/<backup-folder>
```

**On a new machine:** install Arc there first with the one-line installer, make a `backups/` folder in the install folder, copy the backup folder into it, then run the commands above. The restore replaces the new install's `.env` with the one from the backup, so the address and password you chose there give way to the old ones. If the old install used a local Ollama for memory search, the new machine needs it too.

If the installer set Docker up for you, log out and back in before running backup or restore commands, so that `docker` works without `sudo`.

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

3. **Fill in the six required values and one embedding provider in `deploy/.env`:**

   | Variable | What to set |
   | --- | --- |
   | `PLAYER_ONE_GATEWAY_TOKEN` | Output of `openssl rand -hex 32` |
   | `PLAYER_ONE_INTERNAL_SECRET` | Output of `openssl rand -hex 32` |
   | `PLAYER_ONE_SEED_USERNAME` | Initial operator username (default `admin`) |
   | `PLAYER_ONE_SEED_PASSWORD` | Strong password for the initial operator account |
   | `PLAYER_ONE_PUBLIC_URL` | Browser-facing URL (`http://localhost:8080` locally, or `https://arc.example.com` behind TLS) |
   | `ARC_VERSION` | Pinned release version without a leading `v` (for example `4.1.0`, never `latest`); uncomment it in `.env` and use the latest version from [GitHub Releases](https://github.com/1p-dev/arc/releases) (or `deploy/versions.env` when building from a checkout) |

   Then set exactly one embedding provider for memory search: `GOOGLE_API_KEY`, `OPENROUTER_API_KEY` or `OLLAMA_URL` (see [Memory search (Fold)](#memory-search-fold)). Everything else in `.env.example` is optional and works untouched.

4. **Start the stack:**

   ```bash
   # Pull published images (published to ghcr.io/1p-dev/arc/* from public go-live onwards):
   docker compose up -d

   # Or build Arc's own services locally from this repository (Traefik, Fold and Qdrant are still pulled as images):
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
| `fold` | default | `3030` | — | Memory search by meaning (Fold Community), part of Arc. Waits, unhealthy, until it has an embedding provider. |
| `qdrant` | default | `6333`, `6334` | — | Vector store backing `fold`. |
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

## Memory search (Fold)

Fold Community is part of Arc. It indexes your workspaces so Arc can find things by meaning, and it always runs beside the gateway, together with Arc's full-text search (`search-indexer`).

Fold turns text into vectors with an **embedding provider**, and it needs exactly one. No model is bundled; a local model is your choice, through your own Ollama. Fold's summaries use Arc's own model through the gateway (`LLM_PROVIDER_ARC_*`), whichever embedding provider you pick.

**What Fold can read:** your workspaces only (uploads, imports and agent memory notes), read-only. Fold's container mounts just the `workspaces` folder of `player-one-home` and runs as the gateway's own user (uid 1000), so it never sees the vault keys, sign-in stores, settings (`1p.json`, `.env`) or chat histories. Files a sandboxed agent keeps private to its own user stay unreadable to Fold as well.

**First index:** Memory search starts indexing by itself within a minute of connecting an AI account after sign-in. When your first usable chat model connects, Arc queues one incremental (non-force) pass across the Fold projects it manages, picking up any files added before an AI account was connected; further models, edits and reconnects do not re-queue. After that, changes are pushed as files are written, and a gateway restart only retries projects whose Fold health report shows failed files. The summaries use your Arc model and the vectors use your embedding provider. Files over 2 MiB are skipped; raise `INDEXING_MAX_FILE_BYTES` in `.env` to include them. Rebuild a memory space to index its older files at once.

Each workspace project Arc makes in Fold skips files over 2 MiB (Fold's per-project `max_file_bytes`, set when Arc attaches the workspace). Lowering a project's `max_file_bytes`, or `INDEXING_MAX_FILE_BYTES`, later keeps the memories of already-indexed files that have not changed; only new or changed files over the limit are skipped. Raising it is safe.

| Provider | `.env` variable | Model (768 dimensions) | Cost | Where your text goes |
| --- | --- | --- | --- | --- |
| Google Gemini | `GOOGLE_API_KEY` | `gemini-embedding-001` | Free tier | Google. On the free tier, Google may use what you send to improve its products. |
| OpenRouter | `OPENROUTER_API_KEY` | `openai/text-embedding-3-small` | Paid | OpenRouter, which passes it to the model's provider (OpenAI). |
| Your own Ollama | `OLLAMA_URL`, for example `http://host.docker.internal:11434` | `nomic-embed-text` (run `ollama pull nomic-embed-text` there first) | Your own hardware | The vectors are made on your machines. The `fold` service maps `host.docker.internal` to the Docker host, on Linux too. |

The last column says where the text goes to be turned into vectors. With any of the three, Fold's summaries also send file text to the chat model Arc uses.

OpenAI keys are not offered: Fold would also use an OpenAI key as a language model, with no switch to stop that, and OpenRouter serves the same embedding model with it turned off. Fold doesn't receive the gateway's `OPENAI_API_KEY`.

Without a provider, Fold waits: the `fold` container stays up but unhealthy, its log says what to do, and it indexes nothing, so no useless placeholder vectors are stored. `./smoke-check.sh` fails until a provider is set. Arc's full-text search keeps working meanwhile.

### Getting a free Gemini API key

1. Open https://aistudio.google.com/apikey and sign in with a Google account.
2. Click **Create API key**, then copy the key.
3. Paste it when the installer asks (the input is hidden), or save it in a file only you can read and pass `--fold-gemini-key-file <path>`:

   ```bash
   (umask 077; cat > ~/gemini-key)   # paste the key, press Enter, then Ctrl+D
   ```

The Gemini API's free tier costs nothing; its rate limits are shown in AI Studio. On the free tier, Google may use what you send to improve its products; a key on a paid (billing-enabled) project is not used that way.

### Adding a provider later

If Fold has never had a provider (it is waiting, and `./smoke-check.sh` says so), put one line in `.env`, for example your key as `GOOGLE_API_KEY`, then run `docker compose up -d`. Fold starts and takes it. A new key for the same provider works the same way, or with `./upgrade.sh <version> --fold-gemini-key-file <path>` (or the OpenRouter or Ollama flag) at your next upgrade.

### Changing the embedding provider

> **Not yet run on a real install.** The command and the steps follow Fold Community's code and will be checked on a test machine.

Fold keeps the provider it first started with, and vectors from different models don't mix, so a version upgrade refuses to switch. A switch rebuilds only the vectors (`qdrant-data`) from the summaries Fold already holds: embedding calls only, no calls to your language model. **Never remove `fold-data`:** it holds Fold's project registrations, which Arc points at, memories with no file behind them, and the summaries.

Memory search returns nothing for a project until its rebuild has finished. Take a backup first (`./upgrade.sh` offers one, or see [Backing up](#backing-up)). Then, from your install folder, pass the new provider's flag:

```bash
cd ~/arc
./upgrade.sh --switch-embedding-provider --fold-ollama-url http://host.docker.internal:11434
```

First it estimates what the rebuild sends, and to which provider and `.env` variable, counting the way Fold's rebuild works: for each indexed chunk, the whole source lines it covers plus its summary; for any other memory, its text. It reads every indexed file once inside the Fold container (a few minutes on a very large install), and only the total leaves it. It shows a range, from bytes ÷ 4 to bytes ÷ 1.5 tokens (the provider's own count may differ), and the high end's cost at published prices for Gemini and OpenRouter; an Ollama rebuild has no API cost. Files with very long lines (exports, minified JSON) can make this tens of millions of tokens, which a paid key bills for. A Fold release whose rebuild caps each row at 12,288 bytes is counted with that cap. `--verbose` also prints the byte total, the cap and the Fold version. Then it asks once (y/N, with the number of projects; `--yes` skips the question), removes Fold's old provider, removes `qdrant-data` only, writes the new provider to `.env` and empties the other two (the previous `.env` is kept as `.env.pre-switch.<time>`, mode 600), starts Arc, and rebuilds every project's vectors, waiting until each has finished. Fold's token stays inside the Fold container throughout.

**Stopping cancels the rebuild.** A stopped rebuild would otherwise resume by itself once a rate limit clears, and keep spending on a paid key. Ctrl-C, or any failure part way, cancels every rebuild job the command started and lists them. Start it again with `./upgrade.sh --rebuild-embeddings`, which shows the same estimate and asks first.

**Rows that couldn't be rebuilt in place.** If Fold defers any rows (for example, files indexed under an older chunker or a different chunk size), the command waits for Fold's follow-up reindex to finish and then reports, per project, how many rows in how many files couldn't be rebuilt and the command to run a forced full rebuild (`POST /projects/<id>/reindex` with `{"force":true}`). A forced rebuild re-summarises every file in that project (using LLM tokens as well as embeddings), so `./upgrade.sh` never runs it automatically.

#### By hand

The same steps, one block at a time:

```bash
cd ~/arc

# 1. Remove Fold's current embedding provider (Fold's token stays inside the container, off every command line).
docker compose exec -T fold sh -c 'tok="${ADMIN_API_KEY:-}"; [ -n "$tok" ] || tok="${FOLD_TOKEN:-}"; [ -n "$tok" ] || tok="$(cat /run/fold-secret/token)"
api() { printf "header = \"Authorization: Bearer %s\"\n" "$tok" | curl -s -K - "$@"; }
for id in $(api http://127.0.0.1:3030/providers/embedding | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4); do
  api -o /dev/null -w "removed provider $id: HTTP %{http_code}\n" -X DELETE "http://127.0.0.1:3030/providers/embedding/$id"
done'

# 2. Stop Fold and qdrant, and remove the vectors only (never arc_fold-data).
docker compose stop fold qdrant
docker compose rm -f qdrant
docker volume rm arc_qdrant-data
```

3. In `.env`, set the new provider's variable (`GOOGLE_API_KEY`, `OPENROUTER_API_KEY` or `OLLAMA_URL`) and empty the other two.

```bash
# 4. Start again: Fold takes the new provider from .env.
docker compose up -d
./smoke-check.sh

# 5. Rebuild each project's vectors from its stored summaries.
docker compose exec -T fold sh -c 'tok="${ADMIN_API_KEY:-}"; [ -n "$tok" ] || tok="${FOLD_TOKEN:-}"; [ -n "$tok" ] || tok="$(cat /run/fold-secret/token)"
api() { printf "header = \"Authorization: Bearer %s\"\n" "$tok" | curl -s -K - "$@"; }
off=0
while ids="$(api "http://127.0.0.1:3030/projects?limit=100&offset=$off" | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4)"; [ -n "$ids" ]; do
  for id in $ids; do
    api -o /dev/null -w "rebuilding project $id: HTTP %{http_code}\n" -X POST "http://127.0.0.1:3030/projects/$id/heal"
  done
  off=$((off + 100))
done'
```

To stop a rebuild by hand, cancel its jobs:

```bash
docker compose exec -T fold sh -c 'tok="${ADMIN_API_KEY:-}"; [ -n "$tok" ] || tok="${FOLD_TOKEN:-}"; [ -n "$tok" ] || tok="$(cat /run/fold-secret/token)"
api() { printf "header = \"Authorization: Bearer %s\"\n" "$tok" | curl -s -K - "$@"; }
for job in $(api "http://127.0.0.1:3030/status/jobs?status=active&job_type=heal_embeddings&limit=100" | grep -o "\"id\":\"[^\"]*\"" | cut -d\" -f4); do
  api -o /dev/null -w "cancelled $job: HTTP %{http_code}\n" -X POST "http://127.0.0.1:3030/status/jobs/$job/cancel"
done'
```

Run it again until it cancels nothing.

If you set `COMPOSE_PROJECT_NAME` in `.env`, use that name instead of `arc` in `arc_qdrant-data`.

### Fold's token

The installer writes `FOLD_TOKEN` to `.env`. An Arc without one (installed before Fold was always part of it) gets one from the gateway on its first start, kept in the `fold-secret` volume (mode 600); only the gateway and Fold mount it, Fold read-only. A `FOLD_TOKEN` in `.env` always wins. `./upgrade.sh` and `./restore.sh` carry `fold-secret` with `fold-data`.

## Optional profiles

### Voice bot (`--profile voice-bot`)

To enable real-time voice calls in the same Compose stack:

1. In `deploy/.env`, set (append `,voice-bot` if `COMPOSE_PROFILES` already lists other profiles):

   ```env
   COMPOSE_PROFILES=voice-bot
   VOICE_BOT_URL=ws://voice-bot:7860/tunnel
   VOICE_BOT_PUBLIC_URL=http://localhost:8080/voice-bot
   ```

   Replace `http://localhost:8080` with your `PLAYER_ONE_PUBLIC_URL` when running behind a real domain. No shared secret is required: the runtime authenticates to the voice bot with a credential derived from `PLAYER_ONE_GATEWAY_TOKEN`.

2. Start the stack (add `--build` when building from a source checkout):

   ```bash
   docker compose up -d
   ```

3. Connect speech-to-text and text-to-speech provider credentials inside the app.

## Environment reference by service

Secrets, provider keys, and service wiring come from `.env` only; shell exports of those names are ignored (image overrides such as `PLAYER_ONE_*_IMAGE` and `FOLD_IMAGE`, `HTTP_PORT`, Traefik host labels, and `ui` build arguments remain Compose-interpolated).

If `COMPOSE_PROFILES`, `COMPOSE_PROJECT_NAME`, or `COMPOSE_FILE` is exported in your shell and differs from `.env`, `install.sh`, `upgrade.sh`, and `smoke-check.sh` ignore it and print a note reminding you to `unset` it before running `docker compose` yourself.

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
| `FOLD_URL` | Optional | `http://fold:3030` | Internal URL of Fold. Leave it as it is. |
| `FOLD_TOKEN` | Optional | *(made by the gateway)* | Fold admin token (`fold_<8-hex>_<secret>`). The installer writes one; without it the gateway makes one on the `fold-secret` volume. See [Fold's token](#folds-token). |
| `FOLD_WORKSPACE_PREFIX` | Optional | `/player-one/workspaces` | Path inside the Fold container where runtime workspaces are mounted. Keep the default with the bundled `fold` service, which mounts workspaces there. |
| `VOICE_BOT_URL` | Optional | *(empty)* | Internal WebSocket tunnel URL (`ws://voice-bot:7860/tunnel` with `--profile voice-bot`). |
| `VOICE_BOT_PUBLIC_URL` | Optional | *(empty)* | Browser-facing voice bot URL (`https://arc.example.com/voice-bot`). |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Optional | *(empty)* | First-boot import hints offered once on the Accounts page; leave unset and connect providers in the UI. |
| `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | Optional | *(empty)* | Optional messaging channel tokens. |
| `PLAYER_ONE_STATE_DIR` | Internal | `/data/state` | Container path for persistent runtime state. |
| `PLAYER_ONE_VAULT_KEY_FILE` | Internal | `/home/node/.1p/vault-keys/keyring.json` | Vault key-encryption-key path (stored on `player-one-home`, separate from `vault.db` on `player-one-state`). |
| `PLAYER_ONE_VAULT_AUTO_INIT` | Internal | `1` | Auto-initialise the vault keyring on a fresh volume. |
| `PLAYER_ONE_DEPLOY` | Internal | `compose` | Marks the gateway and UI containers as a self-hosted Compose install, so Arc can show hints that need a shell in the install folder even before the gateway connects. Set in `docker-compose.yml`, not `.env`. |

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
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH` | Internal | `/home/node/.1p/1p.json` | Symlinked runtime configuration path. |
| `SEARCH_INDEXER_PLAYER_ONE_STATE_DIR` | Internal | `/data/state` | Read-only mount of `player-one-state`. |
| `SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME` | Internal | `/home/node/.1p` | Read-only mount of `player-one-home` at the gateway's path (skills and workspaces). |
| `SEARCH_INDEXER_PLUGIN_DB_PATH` | Internal | `/data/state/jobs/orchestration.db` | Runtime orchestration SQLite database path. |
| `SEARCH_INDEXER_WORKSPACE_BASE_PATH` | Internal | `/home/node/.1p/workspaces` | Workspace root read by the indexer (matching the gateway's persisted workspace paths). |
| `SEARCH_INDEXER_HOME_DIR` | Internal | `/home/node` | Runtime user's home directory path for path matching. |

### Fold (`fold`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `FOLD_TOKEN` | Optional | *(made by the gateway)* | Admin bootstrap token and API key (`fold_<8-hex>_<secret>`); see [Fold's token](#folds-token). |
| `FOLD_VERSION` | Optional | `0.6.4` | Pinned Fold Community tag used by default (`ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.4}`). |
| `FOLD_IMAGE` | Optional | `ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.4}` | Override the Fold container image directly (leave unset to follow `FOLD_VERSION`). |
| `GOOGLE_API_KEY` | Exactly one of these three | *(empty)* | Google Gemini API key for Fold's embeddings (free tier; sends your text to Google). See [Memory search (Fold)](#memory-search-fold). |
| `OPENROUTER_API_KEY` | Exactly one of these three | *(empty)* | OpenRouter key for Fold's embeddings only (paid). Fold's LLM calls always use the gateway passthrough below. |
| `OLLAMA_URL` | Exactly one of these three | *(empty)* | Your own Ollama for Fold's embeddings (`nomic-embed-text`), e.g. `http://host.docker.internal:11434`. |
| `PORT` | Internal | `3030` | HTTP listen port inside the Compose network. |
| `DATABASE_PATH` | Internal | `/data/fold.db` | Fold SQLite metadata database on `fold-data`. |
| `QDRANT_URL` | Internal | `http://qdrant:6334` | Qdrant gRPC endpoint. |
| `FILE_WATCHER_ENABLED` | Internal | `false` | Keeps indexing driven by the runtime's change notifier. |
| `INDEXING_MAX_FILE_BYTES` | Optional | `2097152` (2 MiB) | Files larger than this are skipped (Fold records the skip) instead of being embedded and summarised. Workspace projects Arc makes in Fold have their own 2 MiB limit (`max_file_bytes`), which wins over this one. |
| `INDEXING_CONCURRENCY` | Optional | *(empty; Fold default `4`)* | Files indexed at once. **Known issue:** Fold's LLM timeout is 120 s and configurable; if Arc's own chat model is a slow local model and still times out, raise `LLM_REQUEST_TIMEOUT_SECS`, and setting both this and `CHUNK_SUMMARY_CONCURRENCY` to `1` still helps. |
| `CHUNK_SUMMARY_CONCURRENCY` | Optional | *(empty; Fold default `6`)* | Summary LLM calls in flight at once. **Known issue:** if Arc's own chat model is a slow local model and still times out, raise `LLM_REQUEST_TIMEOUT_SECS` and set both this and `INDEXING_CONCURRENCY` to `1` (see above). |
| `LLM_REQUEST_TIMEOUT_SECS` | Optional | *(empty; Fold default `120`)* | Seconds before Fold times out an LLM call. Raise this if Arc's own chat model is a slow local model and indexing times out; lowering `INDEXING_CONCURRENCY` and `CHUNK_SUMMARY_CONCURRENCY` to `1` still helps. |
| `LLM_PROVIDER_ARC_*` | Internal | *(set in Compose)* | Wires Fold's LLM calls (summaries) to `http://gateway:18789/v1` using `PLAYER_ONE_GATEWAY_TOKEN`. Not used for embeddings. |

**When a file is missing from search:** Files pushed to Fold by Arc (`notify-changes`) aren't flagged in Fold's health when they fail yet, so if a file you added is still missing (for example after a slow local model timed out), run a non-force reindex on that project. On screen, click **Index changes** on the memory space's Fold tab (`/manage/memories/<slug>/fold`), or ask the assistant to reindex that workspace (the **Reindex** button in a workspace's Fold panel runs a full re-index rather than an incremental pass). From the command line, send a non-force `POST /projects/<id>/reindex` with the token kept on stdin inside the Fold container:

```bash
docker compose exec -T fold sh -c 'tok="${ADMIN_API_KEY:-}"; [ -n "$tok" ] || tok="${FOLD_TOKEN:-}"; [ -n "$tok" ] || tok="$(cat /run/fold-secret/token)"
api() { printf "header = \"Authorization: Bearer %s\"\n" "$tok" | curl -s -K - "$@"; }
api -o /dev/null -w "reindex: HTTP %{http_code}\n" -X POST "http://127.0.0.1:3030/projects/<id>/reindex"'
```

### Qdrant (`qdrant`)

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
| `player-one-home` | `gateway:/home/node/.1p`, `search-indexer:/home/node/.1p:ro`, `fold:/player-one/workspaces:ro` (the `workspaces` subpath only) | Agent workspaces (`workspaces/`), installed skills (`skills/`), canonical auth profiles, and the vault keyring (`vault-keys/keyring.json`). | **No** — holds workspaces and the vault key-encryption key. |
| `player-one-state` | `gateway:/data/state`, `search-indexer:/data/state:ro` | Live `1p.json` config, SQLite databases (`1p.db`, `sessions.db`, `vault.db`, `jobs/orchestration.db`, `usage.db`, `journal.db`), service credentials, cron state, and persistent tool installs under `/data/state/tools`. | **No** — holds all instance state, chats, and encrypted secrets. |
| `player-one-tools` | `gateway:/data/tools` | Legacy tools mount preserved for older layouts. | Yes, if empty. |
| `search-indexer-data` | `search-indexer:/data` | `search-indexer.db` SQLite FTS5 index. | **Yes** — rebuilt automatically from `player-one-home` and `player-one-state` on next start. |
| `fold-data` | `fold:/data` | `fold.db`: Fold's project registrations (Arc points at them), memories with no file behind them, summaries, users and tokens. | **No** — Arc's links to Fold and memories with no file would be lost. |
| `qdrant-data` | `qdrant:/qdrant/storage` | Qdrant vector collections. | **Yes**, then rebuild the vectors (step 5 of [Changing the embedding provider](#changing-the-embedding-provider)). |
| `fold-secret` | `gateway:/run/fold-secret`, `fold:/run/fold-secret:ro` | Fold's admin token when `.env` has no `FOLD_TOKEN`. | **Yes**, with the stack stopped — the gateway makes a new token on its next start. |

Note that `vault-keys/keyring.json` lives on `player-one-home` while `vault.db` lives on `player-one-state`, so backing up `player-one-state` alone never exposes both the encrypted database and its wrapping key in one archive. Keep backups of both volumes and of Fold's three when you want a restorable full-instance snapshot, and store the keyring backup securely.

### Backing up

If your install has a `docker-compose.override.yml`, keep a copy of it yourself: neither these steps nor `./upgrade.sh` puts it in a backup.

These steps make the same kind of backup `./upgrade.sh` offers, for `./restore.sh` to read: Arc's two volumes, Fold's three, `.env`, `docker-compose.yml`, a list of what is inside and checksums. Arc is stopped while they run. From your install folder:

```bash
(
  set -e
  umask 077
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  dir="$(pwd)/backups/${ts}-manual"
  mkdir -p "$dir"
  docker compose stop
  for vol in player-one-home player-one-state fold-data qdrant-data fold-secret; do
    docker run --rm -v "arc_${vol}:/src:ro" alpine tar czf - -C /src . > "$dir/${vol}.tar.gz"
  done
  cp .env docker-compose.yml "$dir/"
  {
    echo "BACKUP_CREATED_AT=${ts}"
    echo "VOLUMES_INCLUDED=player-one-home,player-one-state,fold-data,qdrant-data,fold-secret"
    grep -E '^(ARC_VERSION|COMPOSE_PROFILES)=' .env
  } > "$dir/manifest.env"
  cd "$dir"
  if command -v sha256sum > /dev/null; then
    sha256sum ./*.tar.gz .env docker-compose.yml manifest.env > SHA256SUMS
  else
    shasum -a 256 ./*.tar.gz .env docker-compose.yml manifest.env > SHA256SUMS
  fi
  echo "Backup complete: $dir"
)
docker compose start
```

It is complete once you see "Backup complete". The folder holds `.env` and your vault keyring, so keep it private. To go back to it, see [Restoring a backup](#restoring-a-backup). If you set `COMPOSE_PROJECT_NAME` in `.env`, use that name instead of `arc` in `arc_${vol}`.

### Upgrading

At start and every 30 minutes a running installation fetches the signed update file from `updates.1p.dev` and, when there is a newer one, the model list from `models.1p.dev`. New versions of Arc and notices from 1p wait until you choose under **Admin → Installation → Runtime → Updates**; with **"Tell me first"** they arrive in your Inbox. New versions are also on [GitHub Releases](https://github.com/1p-dev/arc/releases) (to get notified there, open the [repository on GitHub](https://github.com/1p-dev/arc), click **Watch** > **Custom**, and select **Releases**). Arc never updates itself: run `./upgrade.sh <version>`.

**Published images (recommended):** because `.env` pins `ARC_VERSION` (and companion image versions) to an exact release, running `docker compose pull` and `docker compose up -d` alone fetches the same version again without upgrading. Run `./upgrade.sh <version>` from your install directory instead (it shows the release notes, offers a full backup of Arc and Fold Community first, updates the pinned versions in `.env`, pulls and starts the new images, and runs `./smoke-check.sh`; see [Upgrading](#upgrading) above for all options):

```bash
cd ~/arc
./upgrade.sh <version>
```

**From a source checkout:** take a backup first (see [Backing up](#backing-up), setting `dir="$HOME/arc-backups/${ts}-manual"` so the backup stays outside your checkout), since `docker compose` does not prompt for a backup or run preflight checks. Then update the checkout, rebuild, and verify from `deploy/`:

```bash
cd arc/deploy
git pull
docker compose up -d --build
./smoke-check.sh
```

If you checked out a release tag instead of tracking a branch, fetch and switch to the new tag (`git fetch --tags && git checkout <version>`) instead of `git pull`. `docker compose up -d --build` rebuilds `gateway`, `ui`, and `search-indexer` from the checkout (add `--profile voice-bot` if you run voice without `COMPOSE_PROFILES=voice-bot` in `.env`); `fold`, `qdrant`, and `traefik` use prebuilt images, so if you pinned `FOLD_VERSION`, `QDRANT_IMAGE`, or `TRAEFIK_IMAGE` in `.env`, update them to match `deploy/versions.env` before running `docker compose up -d --build` (updating `ARC_VERSION` to match keeps the local image tags aligned too).

#### Disk space for an upgrade

- **Install directory (`~/arc`):** `./upgrade.sh` checks for at least 15 GiB free here before changing anything (pass `--force-preflight` to skip).
- **Backup folder (`backups/`, or `--backup-dir`):** when taking a backup, `./upgrade.sh` checks before stopping Arc for at least the combined size of the backed-up volumes plus 20% and 256 MiB free.
- **Disk holding Docker's volumes (`player-one-state`):** after pulling the images, and again after a backup, `./upgrade.sh` checks this disk for the size of Arc's databases plus 512 MiB. If there is too little, it stops, says how much is needed, and leaves your installation and data as they were (pass `--force-preflight` to skip). When a release raises the schema version of a database such as `1p.db`, the gateway copies that database into `config-backups/` inside `player-one-state` before changing it (keeping up to three copies and writing the new copy before removing an older one). A manual or source-checkout update checks no disk space, so before one leave enough free space on this disk for the new container images plus at least another full copy of the databases and 512 MiB.

If Docker's disk runs out of space during that pre-migration copy, `1p.db` is not changed, the `gateway` container exits and restarts in a loop, Arc appears offline in the browser, and `./smoke-check.sh` fails. Check the gateway log (`docker compose logs --tail 100 gateway`) for a line starting with:

```text
Gateway failed to start: PreMigrationCopyError: 1p.db was not migrated to schema
```

Free space on the disk holding Docker's volumes, then run `./upgrade.sh <version>` again (or, for a manual or source-checkout install, run `docker compose restart gateway && docker compose up -d` followed by `./smoke-check.sh`).

The runtime applies its own forward-only database and state migrations from `runtime/src/migrations/` automatically on startup under one runner and one marker table; there is no separate migration command or manual step.

**Rollback cost:** Migrations are forward-only. Downgrading to an older image tag against a volume that a newer runtime has already migrated is not supported — take a backup of `player-one-home`, `player-one-state` and Fold's volumes before upgrading (see [Backing up](#backing-up)), and restore that backup if you need to roll back. Fold now runs as uid 1000 and hands every file in `fold-data` to that user on start; an older release's Fold (uid 999) only re-owns the top of `fold-data`, so after rolling back past this change restore `fold-data` from the backup too, or reindex.

### Logs and troubleshooting

```bash
docker compose ps
docker compose logs -f gateway
docker compose logs --tail 100 search-indexer traefik ui
./smoke-check.sh
```

If `gateway` stays unhealthy past 90 seconds, check `docker compose logs gateway` for pre-flight errors (`deploy/start.sh` and `deploy/docker-setup.mjs` log every boot phase with UTC timestamps).

On macOS with Colima, if `docker compose ps` shows Arc running but `http://localhost:8080` does not answer (often after the Mac has slept), run `colima restart` and then `./smoke-check.sh`.
