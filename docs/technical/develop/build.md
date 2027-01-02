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
| Go | `1.26.12` (`services/vault/go.mod`) | Building the vault broker yourself |

Activate pnpm from the pin rather than installing it separately: `corepack enable && corepack prepare "$(node -p "require('./runtime/package.json').packageManager")" --activate`.

Install dependencies once per checkout:

1. `pnpm install --frozen-lockfile` in `runtime/`.
2. `npm ci --legacy-peer-deps` in `ui/`.

There is no separate plugin build. The former plugin's content ships as runtime assets and its code compiles inside the runtime build.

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

Staging those runtime dependencies used to dominate a production build: six opted-in extensions (`bundle.stageRuntimeDependencies` under the `player-one` key of their `package.json`), one `npm install` each, in series, about twenty minutes of a twenty-five minute bare-metal deploy. Almost all of it was `npm audit`, which installs nothing and which nobody reads during a deploy: measured on one extension with an empty npm cache both times, the old flag set took 424 seconds and the same install with `--no-audit --no-fund` took 6.6 seconds. `runtime/scripts/stage-bundled-plugin-runtime-deps.mjs` passes those two flags and installs at most four extensions at a time; `PLAYER_ONE_STAGE_DEPS_CONCURRENCY=<n>` changes the width, and `1` restores the old serial behaviour. Resolution is untouched, same ranges, same flags, same resolved trees, and a failed install is still fatal, so a half-staged `dist` never reaches the install step. Setting `PLAYER_ONE_SEQUENTIAL` to any non-empty value also forces the width to 1 unless `PLAYER_ONE_STAGE_DEPS_CONCURRENCY` names one explicitly.

With `--no-audit`, those six installs produce no npm advisory report. The install runs `--silent`, with its output captured and printed only when the install fails.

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
2. UI image: `docker build -f Dockerfile.ui -t player-one-ui:local .`. The context is the repository root, not `ui/`, because the UI build stage also copies `runtime/src/flowdown/lib` and `runtime/assets/flowdown/runtime/js/entry-point-schema.mjs` to the paths its aliases name.
3. The runtime build compiles the static `player-one-vault` credential broker directly from `services/vault/` in an in-tree Go build stage (`player-one-vault-bin`, using the digest-pinned `GO_IMAGE`), so local builds need no prebuilt artefact image or private registry access.

## What is in each image

One commit produces two images, and an installation runs both.

| Image | Dockerfile | What goes in |
|---|---|---|
| Runtime | `Dockerfile` | The runtime compiled from `runtime/` with production dependencies, the compiled bundled extensions, the bundled content tree (`/app/assets`), the flow runtime CLI, the document toolchain in `/opt/player-one-docs`, a headless Chrome and Playwright pair, the static credential broker, and the sandbox provisioning helper |
| UI | `Dockerfile.ui` | The built static app served by nginx, with brotli modules compiled against the exact nginx version that runs them |

The runtime image is built in stages: an extension-dependency stage, a build stage that runs `pnpm typecheck` and `pnpm build:docker`, a stage that prunes development dependencies and strips declaration and map files, and a final runtime stage ordered static system installs first and volatile content last so warm builds stay fast. Type declarations and source maps do not reach the final image, and the extension TypeScript source tree is not copied, so the plugin loader never compiles TypeScript at boot.

Build arguments:

| Argument | Where | Meaning |
|---|---|---|
| `GO_IMAGE` | `Dockerfile` | The Go toolchain base image used to compile `services/vault/` in the `player-one-vault-bin` stage, pinned by digest |
| `BUILD_COMMIT`, `BUILD_VERSION` | `Dockerfile`, `Dockerfile.ui` | Stamped into the image. With a real `BUILD_VERSION` the staged `package.json` takes it as-is; otherwise the build stamps `0.0.0-dev.<utc>+<commit>`, and the UI passes it through as `VITE_APP_VERSION` |
| `PLAYER_ONE_EXTENSIONS` | `Dockerfile` | Space-separated directory names of opt-in runtime extensions whose dependencies are installed |
| `RUNTIME_NODE_IMAGE` | `Dockerfile` | The Node base image, pinned by digest |
| `CHROME_HEADLESS_SHELL_VERSION`, `PLAYWRIGHT_CORE_VERSION` | `Dockerfile` | The two browser automation pins, `151.0.7922.47` and `1.61.1` at this commit |
| `NGINX_TAG`, `NGX_BROTLI_SHA` | `Dockerfile.ui` | The nginx tag (`1.30.2-alpine`) and the brotli module commit, bumped together |
| `VITE_API_URL`, `VITE_AUTH_MODE`, `VITE_SITE_URL`, `VITE_ENABLE_DEVELOPMENT` | `Dockerfile.ui` | Build-time UI settings, all empty by default |

## How CI builds a release

Every image build is triggered by a tag push or run by hand. A plain `v*` tag rebuilds everything and the four component workflows run in parallel; a component-prefixed tag rebuilds one component only. Each also accepts a `workflow_dispatch` with the tag as an input.

| Workflow | File | Builds or checks | Triggers |
|---|---|---|---|
| Gateway (Build) | `.github/workflows/gateway-build.yml` | Verifies `services/vault/` (`vault-verify`), builds and publishes the multi-arch runtime image from the root `Dockerfile`, and attaches `deploy/install.sh` on full `v*` releases | `v*`, `gateway-v*`, manual |
| UI (Build) | `.github/workflows/ui-build.yml` | Builds, checks and publishes the multi-arch UI image from `Dockerfile.ui` | `v*`, `ui-v*`, manual |
| Search Indexer (Build) | `.github/workflows/search-indexer-build.yml` | Builds and publishes the multi-arch search indexer image from `services/search-indexer` | `v*`, `search-v*`, manual |
| Voice Bot (Build) | `.github/workflows/voice-bot-build.yml` | Builds and publishes the multi-arch voice bot image from `services/voice-bot` | `v*`, `voice-v*`, manual |
| web-sdk-publish | `.github/workflows/web-sdk-publish.yml` | Tests, builds and publishes `packages/web-sdk` to npm via trusted publishing | `web-sdk-v*` |
| Release tag is on main | `.github/workflows/release-on-main.yml` | Reusable gate verifying a tagged commit is an ancestor of `main` (called by `web-sdk-publish.yml`) | Called workflow |
| Public CI | `.github/workflows/pr-check-public.yml` | `scripts/check-landing.sh` over changed paths, plus UI, `packages/web-sdk` and `services/search-indexer` checks when changed | Pull requests to `main`, pushes to `main`, manual |
| Guard checks | `.github/workflows/guard-checks.yml` | Secret scan, identity scan and root-history check over pull request commits | Pull requests to `main` |

The gateway workflow's `vault-verify` job gates the multi-arch gateway builds on `go mod verify`, `go vet`, unit tests, `govulncheck` and `go-licenses check` over `services/vault/`, and the root `Dockerfile` compiles the static broker in-tree inside its `player-one-vault-bin` stage (`go vet`, static-linking check and SHA-256 checksum).

The runtime, UI and voice-bot workflows each produce the same tag set from `docker/metadata-action`: the full version, the major and minor series, the major series, and `latest` only when the version carries no pre-release suffix. For those three workflows the component prefix is stripped before the version is resolved, so `ui-v0.0.103` yields the same tags a plain `v0.0.103` build would. Every release workflow verifies that the tagged commit is an ancestor of `main` before building or publishing (inline in the four image workflows and via `.github/workflows/release-on-main.yml` for `web-sdk-publish.yml`).

The search-indexer workflow keeps `latest` off plain `v*` release tags (with `flavor: latest=false` on `docker/metadata-action` so semver tags never add `latest` implicitly): a plain `v*` tag publishes only its version tags (`X.Y.Z`, `X.Y` and `X` on stable releases, or `X.Y.Z-<pre>` on pre-releases). Only a `search-v*` tag with no pre-release suffix moves `latest`: when `vX.Y.Z` exists in git, it must point to the same commit and the `X.Y.Z` image must be found in the registry (otherwise the workflow stops with an error instead of rebuilding), and it then points `latest` at that existing multi-platform index digest without rebuilding or touching the version tags; when `vX.Y.Z` does not exist in git, it stops with an error if an `X.Y.Z` image is already in the registry and otherwise runs a search-only build (or reuses a matching `tree-*` image) that publishes the version tags together with `latest`. A pre-release `search-v*` tag publishes only its pre-release version tag and never moves `latest`.

`pr-check-public.yml` (`Public CI`) and `guard-checks.yml` (`Guard checks`) run on GitHub-hosted `ubuntu-24.04` runners on pull requests to `main` (with `pr-check-public.yml` also running on pushes to `main`). Both workflows require no secrets and keep checkout credentials disabled.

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
