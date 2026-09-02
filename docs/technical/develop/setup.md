# Setting up a development environment

This page takes a clean machine from a clone to a signed-in chat: the runtime running from source, the web UI on a dev server, and a first reply. The `setup` dev-skill in the repository holds the fuller procedure, including the guards that bite on unusual hosts.

## Prerequisites

| Component | Version | Pinned in | Check |
|---|---|---|---|
| Node.js | 22.19.0 or later | `engines.node` in `runtime/package.json`, and `.nvmrc` | `node --version` |
| pnpm | 10.23.0 | `packageManager` in `runtime/package.json` | `pnpm --version` |
| npm | the one bundled with Node | | `npm --version` |
| Git | any | | `git --version` |

Nothing else is needed to reach a first chat from source. A complete installation runs the services below as well, and these tools build or run them:

| Tool | Needed for |
|---|---|
| Docker with Compose | the container route below, sandboxed agents, and the search stack |
| Go 1.26 or later | building the vault broker from `services/vault` |
| Python 3.12 | running the voice bot from `services/voice-bot` |

## 1. Clone the repository

```bash
git clone https://github.com/agency-agent/agency-agent.git
cd agency-agent
```

`services/claw-code` is the repository's only submodule and is needed only for the coding harness CLI. Fetch it with `git submodule update --init --recursive` if you want it.

Expected result: a tree with `runtime/`, `ui/`, `services/`, `ops/`, `plugin/` and `scripts/` at the top. There is no `package.json` at the root, so the two installs below are separate and neither is run from here.

## 2. Select the pinned Node version

```bash
nvm install
nvm use
```

Expected result: `node --version` prints the version in `.nvmrc`.

## 3. Install dependencies

```bash
(cd runtime && pnpm install --frozen-lockfile)
(cd ui && npm ci --legacy-peer-deps)
```

`runtime/` is a pnpm workspace covering itself and `extensions/*` (`runtime/pnpm-workspace.yaml`) on a hoisted node linker (`runtime/.npmrc`), and its `postinstall` applies the patches listed in `runtime/package.json`.

There is no separate plugin build step. The plugin package has been retired into the runtime; `plugin/` now holds only container pre-flight scripts and the sandbox shell scripts the image copies.

Expected result: both installs finish, leaving a `node_modules` tree in each directory.

## 4. Start the runtime

From `runtime/`, with the sign-in user and the browser-facing address set:

```bash
EASY_SEED_USERNAME=dev \
EASY_SEED_PASSWORD='<choose a password>' \
EASY_GATEWAY_URL=ws://127.0.0.1:19001/ws \
pnpm gateway:dev
```

| Variable | Effect |
|---|---|
| `EASY_SEED_USERNAME` | username of the seeded admin user (`runtime/src/gateway/easy-auth-service.ts`) |
| `EASY_SEED_PASSWORD` | its password. With only one of the pair set, no user is created and every sign-in fails |
| `EASY_GATEWAY_URL` | the WebSocket address the login response hands the browser. Its default is the standard port 18789, which the dev profile is not using |

`pnpm gateway:dev` rebuilds `dist/` when it is stale, then runs the runtime from source under the `dev` profile. That profile isolates state under `~/.openclaw-dev`, listens on port 19001 instead of the default 18789, and shifts the derived browser and canvas ports, so it never touches a normal install. It also skips channel start, so messaging channels are not loaded in a dev run. Use `pnpm gateway:dev:reset` to start from clean state, or `pnpm gateway:watch` to restart on change.

The runtime generates and persists its own WebSocket auth token on first start, so there is nothing to set for the socket itself.

Expected result:

```bash
$ curl http://127.0.0.1:19001/health
{"ok":true,"status":"live"}
```

`/ready` answers `{"ready":true}` once startup finishes and 503 until then. Both routes are unauthenticated; `/healthz` and `/readyz` are aliases.

## 5. Point the web UI at that runtime

Create `ui/.env` from `ui/.env.example` and set one line:

```bash
VITE_SIDECAR_URL=http://127.0.0.1:19001
```

This is the origin the UI sends login, refresh, logout and device calls to, and it retargets the dev server's WebSocket and file proxies at the same runtime. Without it the dev server proxies `/api` to the local container stack rather than to a runtime started from source, and sign-in fails.

## 6. Start the UI dev server

```bash
(cd ui && npm run dev)
```

Expected result: Vite serves on port 3248, bound to `0.0.0.0` (`ui/vite.config.ts`). A clean clone has no local TLS certificates in `dev-certs/`, so the dev server is plain HTTP at `http://localhost:3248`.

## 7. Sign in and connect a provider

Open `http://localhost:3248` and sign in with the seeded username and password.

Until a provider is connected, the app does not open. The runtime answers `onboard.status` (`runtime/src/gateway/server-methods/onboard.ts`), the UI asks it on every connect (`ui/src/gateway/useGatewayReadiness.ts`), and while it reports no credentials the app is replaced by the same provider manager that Admin > Providers (`/admin/providers`) uses (`ui/src/components/setup/OnboardingGate.tsx`). Connect one account there, by OAuth or by API key.

Easy works with a wide range of providers and which one you connect is your choice. Credentials go to the vault and apply live, with no restart. Once the first one is connected, the assistant can add and remove further accounts through the same runtime methods that page uses, and Admin > Providers is where you check the result.

Expected result: the chat opens, and a first message gets a reply.

## The container route

If you want the whole stack rather than a checkout to edit, `ops/deploy` runs it under Compose: the runtime, the UI, a Traefik front door putting both on one origin, the vault broker, the search indexer, and Fold with its Qdrant vector store.

```bash
cd ops/deploy
cp .env.example .env
# set EASY_INTERNAL_SECRET, EASY_SEED_USERNAME, EASY_SEED_PASSWORD, EASY_GATEWAY_TOKEN
# and EASY_GATEWAY_URL=http://localhost:8080
docker compose -f docker-compose.yml up -d --build
```

Expected result: the app answers on `http://localhost:8080` (`HTTP_PORT` in `.env`), `/health` answers as above, and the same provider gate applies. Leave the provider key lines in `.env` unset and connect a provider in the app instead, so the credential lands in the vault rather than in a file.

To reset, run `docker compose down` and delete `ops/.docker-volumes`. To rebuild one service, `docker compose build ui` or `docker compose build gateway`, then bring that service up again.

`runtime/docker-compose.yml` and `runtime/docker-setup.sh` are a different thing: a runtime-and-CLI container pair inherited from the fork, on the default ports and with no web UI. Use `ops/deploy` for a full local stack.

## The other components

| Piece | Where | Notes |
|---|---|---|
| Voice | `services/voice-bot` | A Python service the runtime connects out to. Voice is hidden in the UI when it is not configured. See [Voice](../subsystems/voice.md) |
| Vault broker | `services/vault` | A Go secrets broker, installed on systemd hosts by `scripts/install-easy-vault.sh`. See [Vault](../subsystems/vault.md) |
| Search stack | `services/search-indexer`, with Fold and Qdrant | Compose services in `ops/deploy/docker-compose.yml`. See [Fold, full-text search and context search](../memory/search.md) and [Search deployment](../operate/search.md) |
| OAuth relay | `services/relay` | A Cloudflare Worker, deployed with wrangler. See [Services](../services/README.md) |

A complete installation runs all of them. The runtime starts without one and the feature it backs then reports itself unconfigured, which is an incomplete installation rather than a supported mode.

## Checks before you commit

Match the checks to what you changed rather than running everything. From `runtime/`:

```bash
pnpm typecheck
pnpm test -- <the test files your change touches>
pnpm check
```

From `ui/`:

```bash
npm run typecheck
npm run lint
npm test
```

Batch test files into one invocation instead of running a suite per file. [Testing](testing.md) covers the suites and their configuration, and [Building and releasing](build.md) covers `pnpm build` and the images.

## Where the fuller procedure lives

The `setup` dev-skill is the maintained on-ramp: the port table, the container variants, and the startup guards that turn a bad config write or a missing symlink into a boot loop. The `build` dev-skill covers component builds and install invariants, and `operations` covers deployment pitfalls and runtime debugging. Read them before fighting a boot failure.

## Related

- [Repository layout](../architecture/repository.md)
- [Runtime overview](../runtime/README.md)
- [Configuration](../runtime/configuration.md)
- [Web UI architecture](../ui/README.md)
- [Services](../services/README.md)
- [Building and releasing](build.md)
- [Testing](testing.md)
- [Conventions and contributing](contributing.md)
- [Operating Easy](../operate/README.md)
- [Self-hosting](../operate/self-hosting.md)
- [Providers](../operate/providers.md)
- [Health and troubleshooting](../operate/health.md)
