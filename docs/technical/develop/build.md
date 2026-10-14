# Building and releasing

This page covers building each part of Player One from a checkout, the container images a release produces, and how a published release reaches a customer's installation.

Deployment and hosting operations are private and are not documented here. The public story stops where the images are published: registries, hosts, clusters and the platform that rolls an installation onto a new build are not part of this documentation.

## Before you start

| Requirement | Version | Needed for |
|---|---|---|
| Node.js | `>=22.19.0` (`runtime/package.json` engines) | Everything |
| pnpm | `10.23.0` (`runtime/package.json` `packageManager`) | The runtime |
| npm | Ships with Node | The UI |
| Docker | Any recent release | Container images, sandbox images |
| Go | `1.26.6` in `.github/workflows/player-one-vault-build.yml` | Building the vault broker yourself |
| Rust | Stable toolchain | Building the `claw` CLI yourself |

Activate pnpm from the pin rather than installing it separately: `corepack enable && corepack prepare "$(node -p "require('./runtime/package.json').packageManager")" --activate`.

`services/claw-code` is a git submodule, so run `git submodule update --init --recursive` after cloning. The container build does not need it, because it consumes a prebuilt binary image named by the `CLAW_SHA` build argument; you need the submodule to build that binary yourself, and CI initialises it to resolve the pin.

Install dependencies once per checkout:

1. `pnpm install --frozen-lockfile` in `runtime/`.
2. `npm ci --legacy-peer-deps` in `ui/`.

There is no separate plugin build. `plugin/` holds container pre-flight scripts only; its former content ships as runtime assets and its former bundle compiles inside the runtime build.

## Build the runtime

Run these from `runtime/`.

1. `pnpm typecheck`. It runs `tsgo` over `tsconfig.json` and must report no errors. Types are the one gate nothing else covers, because the bundler strips them.
2. `pnpm build`. This is the full chain, and it is the command to use. Do not ship a `dist` produced by the tsdown helper alone: the post-build steps stage runtime dependencies and copy assets, and skipping them leaves stale hashed chunks behind.

The chain runs in this order, each step wired into `runtime/package.json`:

- `runtime/scripts/sync-bootstrap-template.mjs`, then `runtime/scripts/tsdown-build.mjs`, which bundles core entrypoints, the plugin-sdk subpaths, the bundled extension entrypoints and the bundled hooks in one graph, so runtime singletons are emitted once. `runtime/tsdown.config.ts` keeps a short `neverBundle` list (the email transports, LanceDB and the Lark SDK) external, to be resolved at runtime from staged `node_modules`.
- `runtime/scripts/runtime-postbuild.mjs`, which writes the plugin-sdk root alias and the bundled plugin metadata, generates the official channel catalogue, and stages each bundled extension's runtime dependencies into `dist/extensions/<id>/node_modules`.
- `runtime/scripts/build-stamp.mjs`, then the plugin-sdk type declarations (`pnpm build:plugin-sdk:dts` and `runtime/scripts/write-plugin-sdk-entry-dts.ts`).
- The asset copies: hook metadata, export HTML templates, bootstrap templates, Engram prompts, compaction prompts, job prompts and workspace templates, each into `dist/assets/`.
- `runtime/scripts/build-skills-index.mjs`, `runtime/scripts/write-build-info.ts` and `runtime/scripts/write-cli-startup-metadata.ts`.

Expect these results:

| Path | What it is |
|---|---|
| `runtime/dist/index.js` | The compiled runtime, the package `main` |
| `runtime/dist/extensions/<id>/` | Each bundled extension, compiled, with its staged runtime dependencies |
| `runtime/dist/plugin-sdk/` | The plugin SDK subpath entries and their declarations |
| `runtime/dist/build-info.json` | Version, commit and build timestamp |
| `runtime/dist/.buildstamp` | Build time and the git head at build |
| `runtime/assets/skills-index.json` | The bundled-skill index (see below) |
| `runtime/dist-runtime/extensions/` | A runtime-complete overlay of the bundled extensions |

`pnpm build:docker` is the same chain without the two plugin-sdk declaration steps, and is what the image build runs.

`dist-runtime/` is rebuilt on every build and touched at no other time, so a checkout last built before an extension was added keeps answering with the older set. If a script, a development runtime or a test run reports an extension list you do not recognise, rebuild or delete `runtime/dist-runtime`.

Staging those runtime dependencies used to dominate a production build: six opted-in extensions (`bundle.stageRuntimeDependencies` under the `player-one` key of their `package.json`), one `npm install` each, in series, about twenty minutes of a twenty-five minute bare-metal deploy. Almost all of it was `npm audit`, which installs nothing and which nobody reads during a deploy: measured on one extension with an empty npm cache both times, the old flag set took 424 seconds and the same install with `--no-audit --no-fund` took 6.6 seconds. `runtime/scripts/stage-bundled-plugin-runtime-deps.mjs` passes those two flags and installs at most four extensions at a time; `PLAYER_ONE_STAGE_DEPS_CONCURRENCY=<n>` changes the width, and `1` restores the old serial behaviour. Resolution is untouched, same ranges, same flags, same resolved trees, and a failed install is still fatal, so a half-staged `dist` never reaches the install step. `PLAYER_ONE_SEQUENTIAL`, the deploy's existing switch for a host that cannot take parallel build work (host.example.com sets it), forces the width to 1 unless `PLAYER_ONE_STAGE_DEPS_CONCURRENCY` names one explicitly; it is read as non-empty, the way `build-on-host.sh` reads it, because `deploy-remote.sh` forwards the variable to every host whether or not it is set.

The conscious trade in `--no-audit`: those six installs used to produce an npm advisory report over the extensions' dependency trees, and that signal is gone from the deploy path. It was never read, the install runs `--silent` with its output captured and printed only when the install fails, but it is worth naming that **nothing in CI audits these trees**: no workflow runs `npm audit`, `pnpm audit` or a dependency review, and the only vulnerability scan in `.github/workflows` is `govulncheck` over the Go vault service. The gap is now unwatched rather than watched-and-discarded, and closing it belongs in CI, where a report can be read, not in a deploy step where it cost twenty minutes and reached nobody.

The checked-in `runtime/package.json` version is the sentinel `0.0.0` and no build modifies it. Version stamping happens on the staged copy inside the image build, so version churn never lands in a commit.

## Build the UI

Run these from `ui/`.

1. `npm run build`. It runs `npm run typecheck` (`tsc -b`), then `eslint .`, then `vite build`.
2. Expect `ui/dist/` holding the static app: content-hashed files under `assets/`, plus a `.br` and a `.gz` beside each text asset, pre-compressed at build time so nginx can serve them without spending CPU per request.
3. If a local build fails on type errors while CI is green on the same commit, run `npm ci` to restore the pinned toolchain before editing any source. `tsc -b` is version-sensitive and this is the usual cause.
4. For a deployment that logs in with a direct URL and token rather than the runtime's login surface, build with `VITE_AUTH_MODE=none npm run build`, then rebuild normally afterwards so local development returns to the managed login.

## Rebuild the skills index

Both runtime build chains bake `runtime/assets/skills-index.json`, and `node --import tsx scripts/build-skills-index.mjs` from `runtime/` rebuilds it on its own.

The index exists so boot reads one JSON file instead of frontmatter-parsing every bundled `SKILL.md`. Each entry carries an md5 of its source file, so a warm boot skips files that have not changed, and the sync pass gets an authoritative set of what the build bundles. Workspace skills and the installation's own custom-skills directory are not indexed here: they are dynamic and stay live-scanned. See [Skills mechanism](../runtime/skills.md).

## Build the sandbox images

These are optional and need Docker running. Run them from `runtime/`.

1. `runtime/scripts/sandbox-setup.sh` builds `player-one-sandbox:bookworm-slim` from `Dockerfile.sandbox`: a Debian slim base pinned by digest, with bash, curl, git, jq, Python 3 and ripgrep, running as the unprivileged `sandbox` user.
2. `runtime/scripts/sandbox-common-setup.sh` builds `player-one-sandbox-common:bookworm-slim` from `Dockerfile.sandbox-common`, and builds the base first if it is missing. Every build argument has an environment override (`BASE_IMAGE`, `TARGET_IMAGE`, `PACKAGES`, `INSTALL_PNPM`, `INSTALL_BUN`, `INSTALL_BREW`, `FINAL_USER`). To use the result, set `agents.defaults.sandbox.docker.image` to the image name and restart.
3. `runtime/scripts/sandbox-browser-setup.sh` builds `player-one-browser-login:bookworm-slim` from `Dockerfile.sandbox-browser` (override the name with `PLAYER_ONE_BROWSER_LOGIN_DOCKER_IMAGE`): Chromium plus a VNC and noVNC stack for human-assisted browser login. It also keeps one idle container labelled `player-one.browser-login.image-keeper=true` so the image survives an image prune, and prints `Built and retained <image> (<id>)` when it is done.

## Build the container images locally

Run both from the repository root, which is the build context for each.

1. Runtime image: `docker build -t player-one-runtime:local --build-arg BUILD_COMMIT=$(git rev-parse --short HEAD) .`. There is no `.git` in the build context, so the commit has to be passed in.
2. UI image: `docker build -f Dockerfile.ui -t player-one-ui:local .`. The context is the repository root, not `ui/`, because the UI build stage also copies `runtime/src/flowdown/lib` and `flowdown/runtime/js/entry-point-schema.mjs` to the paths its aliases name.
3. The runtime build pulls two prebuilt artefact images, resolved by the `CLAW_SHA` and `PLAYER_ONE_VAULT_SHA` build arguments. Without access to those, build each locally and tag it exactly as the `Dockerfile` names it; Docker then uses the local tag instead of pulling.

## What is in each image

One commit produces two images, and an installation runs both.

| Image | Dockerfile | What goes in |
|---|---|---|
| Runtime | `Dockerfile` | The runtime compiled from `runtime/` with production dependencies, the compiled bundled extensions, the bundled content tree (`/app/assets`), the flow runtime CLI, the document toolchain in `/opt/player-one-docs`, a headless Chrome and Playwright pair, the `claw` CLI, the static credential broker, and the sandbox and runtime-principal provisioning helpers |
| UI | `Dockerfile.ui` | The built static app served by nginx, with brotli modules compiled against the exact nginx version that runs them |

The runtime image is built in stages: an extension-dependency stage, a build stage that runs `pnpm typecheck` and `pnpm build:docker`, a stage that prunes development dependencies and strips declaration and map files, and a final runtime stage ordered static system installs first and volatile content last so warm builds stay fast. Type declarations and source maps do not reach the final image, and the extension TypeScript source tree is not copied, so the plugin loader never compiles TypeScript at boot.

Build arguments:

| Argument | Where | Meaning |
|---|---|---|
| `CLAW_SHA` | `Dockerfile` | The short commit of the `services/claw-code` submodule whose prebuilt binary image is copied in. Keep the default in step with the submodule pointer; CI overrides it from the pointer at build time |
| `PLAYER_ONE_VAULT_SHA` | `Dockerfile` | The immutable tag of the credential-broker artefact image. Release CI overrides the local default with the tag the vault workflow emitted |
| `BUILD_COMMIT`, `BUILD_VERSION` | `Dockerfile`, `Dockerfile.ui` | Stamped into the image. With a real `BUILD_VERSION` the staged `package.json` takes it as-is; otherwise the build stamps `0.0.0-dev.<utc>+<commit>`, and the UI passes it through as `VITE_APP_VERSION` |
| `PLAYER_ONE_EXTENSIONS` | `Dockerfile` | Space-separated directory names of opt-in runtime extensions whose dependencies are installed |
| `RUNTIME_NODE_IMAGE` | `Dockerfile` | The Node base image, pinned by digest |
| `CHROME_HEADLESS_SHELL_VERSION`, `PLAYWRIGHT_CORE_VERSION` | `Dockerfile` | The two browser automation pins, `151.0.7922.47` and `1.61.1` at this commit |
| `NGINX_TAG`, `NGX_BROTLI_SHA` | `Dockerfile.ui` | The nginx tag (`1.30.2-alpine`) and the brotli module commit, bumped together |
| `VITE_API_URL`, `VITE_AUTH_MODE`, `VITE_SITE_URL`, `VITE_ENABLE_DEVELOPMENT` | `Dockerfile.ui` | Build-time UI settings, all empty by default |

## How CI builds a release

Every image build is triggered by a tag push or run by hand. A plain `v*` tag rebuilds everything and the four component workflows run in parallel; a component-prefixed tag rebuilds one component only. Each also accepts a `workflow_dispatch` with the tag as an input.

| Workflow | File | Builds | Triggers |
|---|---|---|---|
| Runtime (Build) | `.github/workflows/gateway-build.yml` | The runtime image from the root `Dockerfile` | `v*`, `gateway-v*`, manual |
| UI (Build) | `.github/workflows/ui-build.yml` | The UI image from `Dockerfile.ui` | `v*`, `ui-v*`, manual |
| Search Indexer (Build) | `.github/workflows/search-indexer-build.yml` | The search indexer, context `services/search-indexer` | `v*`, `search-v*`, manual |
| Voice Bot (Build) | `.github/workflows/voice-bot-build.yml` | The voice bot, context `services/voice-bot` | `v*`, `voice-v*`, manual |
| Player One Vault (Build) | `.github/workflows/player-one-vault-build.yml` | The static credential broker from `services/vault` | Pushes and pull requests touching `services/vault/**`, manual, and as a called job of the runtime build |
| claw-code (Build & Publish) | `.github/workflows/claw-code-build.yml` | The `claw` CLI from the submodule | Pushes and pull requests touching `services/claw-code`, `.gitmodules` or the workflow, manual |
| Checks (on demand) | `.github/workflows/checks.yml` | Nothing. Typecheck, runtime suite, UI lint and tests, cross-project unit suite | Manual only |

The runtime build depends on the other two. It runs the vault workflow as a job and passes the immutable tag that job outputs as `PLAYER_ONE_VAULT_SHA`, and it initialises the `services/claw-code` submodule to resolve the short commit it passes as `CLAW_SHA`. The vault workflow gates on `go vet`, unit tests, a vulnerability scan, a licence check and a static-linking check, then publishes a scratch image with an SBOM and a provenance attestation, tagged with the first twelve characters of the last commit that touched `services/vault`.

Each image workflow produces the same tag set from `docker/metadata-action`: the full version, the major and minor series, the major series, and `latest` only when the version carries no pre-release suffix. The component prefix is stripped before the version is resolved, so `ui-v0.0.103` yields exactly the tags a plain `v0.0.103` build would.

`checks.yml` is deliberately not wired to pushes, pull requests or tags. Tests do not gate releases; the workflow file records that decision. The lanes that need a live runtime and a private environment file are excluded from it on purpose, so nothing in the workflow is permanently red.

## How a release reaches an installation

In outline, and without the private half:

1. A commit on `main` is tagged, and the workflows above build and publish the images for that commit.
2. The new version is offered on the customer's own account, outside the installation, as an upgrade on the installation's card. See [Your account](https://docs.1p.dev/account/).
3. Taking the upgrade moves the installation onto the new images. The runtime restarts, so there is a short window where the installation is unavailable and any work in progress stops.
4. On boot the runtime publishes its build information, and the update gate compares the running version with the last version this installation was walked through, recorded in `update-db.json`.
5. If release notes shipped between those two versions, the installation shows the update banner and the main assistant walks the operator through what changed in plain language, repairs whatever the new version needs, and records the outcome. See [Update gate and release notes](../subsystems/update-gate.md).

Release notes ride with the build. They live at `runtime/assets/version-updates/<year>/<version>.md`, one file per version, and the image copies the whole assets tree, so nothing is shipped separately. They are written at the reading assistant rather than at a person: `runtime/assets/version-updates/README.md` carries the rules, including the list of words that must never appear in a line the assistant reads out to the operator. A version with nothing operator-facing to report ships no file at all, and the gate then does not fire.

## Related

- [Setting up a development environment](setup.md)
- [Testing](testing.md)
- [Repository layout](../architecture/repository.md)
- [Update gate and release notes](../subsystems/update-gate.md)
- [Skills mechanism](../runtime/skills.md)
- [Sandboxed agents](../subsystems/sandbox.md)
- [Self-hosting](../operate/self-hosting.md)
- [Your account](https://docs.1p.dev/account/)
