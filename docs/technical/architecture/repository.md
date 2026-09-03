# Repository layout

One repository holds the whole platform: the runtime, the web UI, five small deployable services, the shared Flowdown library, the test harness and the repository tooling. This page says what each directory is for and where to start reading in it.

Paths are quoted exactly as they appear in the tree. The runtime lives in `runtime/`, and the package it publishes is `easy`.

## Top-level directories

| Path | What lives there | Start at |
|---|---|---|
| `runtime/` | The runtime: server, agent runtime, CLI, tools, bundled extensions and all shipped content. Builds the runtime image from the root `Dockerfile`. | `runtime/README.md`, then `runtime/AGENTS.md` |
| `ui/` | The web front end: React 18 and TypeScript on Vite, Tailwind CSS and shadcn/ui. Builds from `Dockerfile.ui` into an nginx image. | `ui/AGENTS.md` |
| `flowdown/` | The Flowdown library shared by both images: the linter, the capability check, the visual graph dump, and the JavaScript runtime and entry-point schema under `flowdown/runtime/js/`. | `flowdown/lint.ts` |
| `plugin/` | A retired package. Its TypeScript moved into `runtime/src/`, its content into `runtime/assets/`, its container pre-flight into `ops/deploy/` and its sandbox shell helpers into `runtime/scripts/`. What remains is a holding area of skills that need the operator's own local network. | `plugin/package.json` |
| `services/` | Five small deployables and one submodule, each with its own build and none of them part of the runtime's compile. | the table below |
| `platform-tests/` | The platform's own test package: the `unit/` battery, the `smoke/` harness that drives a running runtime, the shared fixtures and helpers, and the RPC test framework in `platform-tests/easy-test/`. | `platform-tests/README.md` |
| `evals/` | Model-facing evaluation suites and the hand-run scenario drivers behind them. Every one talks to a live runtime with a real model, so none of them belongs in a battery. | `evals/README.md` |
| `ops/` | `ops/deploy/` holds the compose files, `start.sh`, the systemd units, the seeded configuration and the bootstrap templates. `ops/docs/` holds operator notes and the licence audit. | `ops/deploy/start.sh` |
| `scripts/` | Repository tooling: the shared-resource lock `scripts/lock.sh`, install scripts, git hooks, the per-lane worktree helper, the secret scanner, the rename tool and the diagnostic probes under `scripts/probes/`. | `scripts/README.md` |
| `dev-skills/` | Conventions for working on this repository, one folder per skill. Developer-only, never shipped. | `dev-skills/repo-orientation/SKILL.md` |
| `.github/workflows/` | Seven workflows: one shared checks workflow and one image build each for the runtime, the UI, the voice bot, the search indexer, the vault and the `claw` CLI. | `.github/workflows/checks.yml` |
| `Dockerfile`, `Dockerfile.ui` | The two images, both built with the repository root as their context. | `Dockerfile` |
| `AGENTS.md` | The router every agent reads first. A companion file beside it only points here. | `AGENTS.md` |
| `.mcp.json`, `.nvmrc`, `.gitmodules`, `easy.code-workspace` | Toolchain, editor and agent-tool configuration, alongside one dot-directory per coding agent. | `.gitmodules` |

`services/claw-code/` is the repository's one git submodule, so a fresh clone needs `git submodule update --init --recursive`.

## What ships in the container images

Both images build from the repository root, so the root `.dockerignore` governs both. The one inside `runtime/` does not apply.

The runtime image copies in:

- the compiled runtime from `runtime/` as `/app/dist`, with its `node_modules`, `package.json` and the `easy.mjs` launcher (plus the `openclaw.mjs` shim beside it, so paths written down elsewhere keep resolving)
- `runtime/assets/` as `/app/assets`
- `plugin/` as `/app/team-orchestration`
- `flowdown/runtime/` as `/app/flowdown/runtime`
- `ops/deploy/` as `/app/deploy`
- `services/easy-docs/` as `/opt/easy-docs`
- three shell wrappers into `/usr/local/bin/`: `scripts/claw-stream.sh`, `runtime/scripts/sandbox-agent.sh` and `runtime/scripts/runtime-principal.sh`

The UI image builds `ui/` and serves the result from nginx. Its build stage also reads `runtime/src/flowdown/lib` and `flowdown/runtime/js/entry-point-schema.mjs`, so the front end compiles against the same Flowdown schema as the runtime.

Everything else is developer-only. `platform-tests/`, `evals/`, `dev-skills/`, `ops/docs/`, `.github/` and the rest of `scripts/` are never copied into an image, and the root `.dockerignore` keeps `platform-tests/` and every `*.test.ts` out of the build context entirely. `services/voice-bot/` and `services/search-indexer/` are excluded here because they build from their own subdirectory contexts with their own Dockerfiles, and `services/claw-code/` is excluded because the image takes a prebuilt binary rather than building the CLI from source.

## The runtime source, `runtime/src/`

Seventy-nine domain directories plus a handful of root modules. `runtime/src/entry.ts` is the process entry that the CLI launcher `runtime/easy.mjs` loads once built; `runtime/src/index.ts` is the package `main`.

In this table and the two after it, the third column is a path inside the directory named in the first.

| Directory | What lives there | Start at |
|---|---|---|
| `access-control/` | The access-rule evaluator and its types. | `evaluator.ts` |
| `acp/` | The Agent Client Protocol client, its event mapper and persistent bindings. | `client.ts` |
| `agents/` | The largest domain: the agent registry, the prompt and prompt-config layer, providers, routing, sandboxing, skills, tags, team chat, usage accounting, the tool registry under `agents/tools/`, and Forge under `agents/forge/`. | `agent-registry.ts` |
| `auto-reply/` | Inbound message handling for chat channels: detection, debounce, group activation, the command registry and dispatch. | `dispatch.ts` |
| `backup/` | Backup and restore, applied per entity kind (flows, skills, knowledge, artifacts, filesystem). | `apply.ts` |
| `bindings/` | Binding records shared across channels and agents. | `records.ts` |
| `bootstrap/` | Node process bootstrapping: startup environment and extra CA certificates. | `node-startup-env.ts` |
| `branding/` | Per-installation branding: manifest, materialisation, reconciliation and the HTTP handler that serves it. | `index.ts` |
| `browser/` | The managed browser: Chrome DevTools Protocol client, bridge server, profile and orphan management. | `cdp.ts` |
| `canon/` | One module per shared fact in the models, providers, accounts and auth domain. Everything else imports from here. | `README.md` |
| `canvas-host/` | The host that serves interactive pages and resolves their files. | `server.ts` |
| `catalog/` | The curated model catalogue and provider registration. | `curated-models.ts` |
| `channels/` | Channel-agnostic messaging logic: configuration, allowlists, command gating, conversation labels and draft streaming. | `channel-config.ts` |
| `chat-catalog/` | The chat list: session index, titles and their cache. | `store.ts` |
| `chat-folders/` | Folders in the chat list. | `store.ts` |
| `cli/` | The command-line surface: argument parsing, the banner and the browser subcommands. | `argv.ts` |
| `commands/` | Command implementations behind the CLI, including the agent and agents families. | `agent.ts` |
| `compat/` | Legacy-name resolution kept for upgraders. | `legacy-names.ts` |
| `config/` | The configuration file: schema, defaults, allowed values, atomic writes, per-agent files and directories, and boot sanitisation. | `config.ts` |
| `connections/` | Third-party workspace connections and their OAuth exchange. | `service.ts` |
| `context-connections/` | The context-connection service and the tool that reads it. | `service.ts` |
| `context-engine/` | The context-engine registry and its delegation to providers. | `index.ts` |
| `context-sources/` | The store of context sources a project can draw on. | `store.ts` |
| `cron/` | Scheduled tasks: parsing, scheduling, delivery, run logs and the isolated agent that executes them. | `schedule.ts` |
| `daemon/` | Running the runtime as a background service, including launchd and systemd wiring. | `inspect.ts` |
| `dev-fake/` | A fake provider server and routing table for local development. | `index.ts` |
| `easy-db/` | The SQLite layer: schema, the orchestration schema and the orchestration store path. | `database.ts` |
| `engram/` | The Engram memory subsystem: adapters, admission, capacity, the context-search tool and the coordinator bridge. | `adapter-registry.ts` |
| `events/` | The domain event wiring for workspace sync and Fold change notification. | `init.ts` |
| `faults/` | The fault-injection store used to exercise failure paths. | `injection-store.ts` |
| `flowdown/` | The runtime's side of Flowdown: compile dispatch, ingress, the entry-point schema, search and the flow store. | `rpc.ts` |
| `gateway/` | The server: WebSocket and HTTP transport, authentication, method scopes, broadcast, and the RPC methods themselves in `gateway/server-methods/`. | `server-methods.ts` |
| `hooks/` | Bundled hooks and their configuration. | `config.ts` |
| `image-generation/` | The image-generation provider registry and its runtime. | `provider-registry.ts` |
| `infra/` | Small shared primitives: atomic writes, backoff, archives, network discovery, boot profiling and path boundaries. | `atomic-write.ts` |
| `instructions/` | The store for instruction text at each scope. | `store.ts` |
| `interactive/` | The payload format for interactive messages. | `payload.ts` |
| `jobs/` | Jobs and orchestration, split into `store/`, `model/`, `lifecycle/`, `orchestrator/`, `resource/` and `flowdown/`. | `store/` |
| `knowledge/` | The Fold client, credentials, healing and source management. | `fold-manager.ts` |
| `line/` | Quick replies for one chat channel. | `quick-replies.ts` |
| `link-understanding/` | Detecting links in a message and fetching what they point at. | `detect.ts` |
| `logging/` | Log levels, the logger, chat tracing and diagnostic sessions. | `logger.ts` |
| `markdown/` | The Markdown parser and renderers, including the plain-text form for chat channels. | `render.ts` |
| `media/` | Media handling: audio, ffmpeg execution and limits, base64 and fetching. | `audio.ts` |
| `media-understanding/` | Turning attachments into model input: normalisation, selection, caching and audio preflight. | `apply.ts` |
| `memory/` | Embeddings and the batch embedding pipeline across backends. | `backend-config.ts` |
| `memory-spaces/` | The Memory Spaces provider and its baseline. | `provider.ts` |
| `migrations/` | Dated data and filesystem migrations with a registry that runs them once. | `README.md` |
| `node-host/` | Invoking a paired companion device: policy, allowlists and the invoke surface. | `invoke.ts` |
| `orchestration/` | Sandbox constraints and shared orchestration types. | `types.ts` |
| `pairing/` | Device pairing: challenges, setup codes, labels and the pairing store. | `pairing-store.ts` |
| `platform/` | Build information, component versions, the dist path, warmup and site settings. | `build-info.ts` |
| `plugin-sdk/` | The public seam surface extensions import. One file per subpath, 154 of them, each declared in `runtime/package.json`. | `index.ts` |
| `plugins/` | The plugin loader and bundler: manifests, bundled metadata, commands and MCP wiring. | `bundle-manifest.ts` |
| `process/` | Child processes: execution, queueing, lanes, process trees and restart recovery. | `exec.ts` |
| `projects/` | Projects: the store, presence, entity links, memory and resource access, and the project skills store. | `store.ts` |
| `routing/` | Account lookup and bindings for routing a conversation to an account. | `bindings.ts` |
| `runtime-principals/` | Identity and provisioning for the operating-system principals agents run as. | `identity.ts` |
| `search/` | Context search: providers, scope, ranking and formatting. | `context-search.ts` |
| `secrets/` | Secret configuration and resolution: the credential matrix, execution policy and audit. | `configure.ts` |
| `security/` | Security auditing, including per-channel audit routing. | `audit-channel.ts` |
| `sessions/` | Chat sessions: the transcript store (append, read, mutate, tree), session identity and labels, context-window accounting, per-session model overrides, todos and system entries. | `transcript-read.ts` |
| `shared/` | Types and helpers used across domains: chat envelopes, device auth, global singletons, node lists and frontmatter. | `chat-envelope.ts` |
| `sidebar/` | The sidebar state store. | `store.ts` |
| `terminal/` | Terminal presentation: palette, progress lines, prompts and hyperlinks. | `palette.ts` |
| `test-helpers/`, `test-utils/` | Fixtures, mocks and assertions shared by the colocated tests. | `test-utils/fixture-suite.ts` |
| `trash/` | Soft deletion: the trash store, chat trash and pruning. | `store.ts` |
| `tts/` | Text to speech: provider registry, configuration and the auto mode. | `tts.ts` |
| `tui/` | The terminal user interface: components, theme, formatters and event handlers. | `gateway-chat.ts` |
| `types/` | Ambient type declarations for dependencies that ship none. | the `.d.ts` files |
| `ui-prefs/` | The store for user interface preferences. | `store.ts` |
| `update-gate/` | The update gate: version comparison, the gate itself, its lock and the shipped release notes. | `gate.ts` |
| `utils/` | Small general helpers with no domain of their own. | `safe-json.ts` |
| `vault/` | The vault: access, approvals, capture, grants, encryption and the broker control plane. | `access.ts` |
| `voice/` | Voice: sessions, conversation modes, credentials, the say tool and the tunnel runtime. | `sessions.ts` |
| `web-search/` | The web-search runtime that dispatches to a search backend. | `runtime.ts` |
| `wizard/` | The interactive first-run setup wizard. | `setup.ts` |
| `workspaces/` | Workspaces: files, access, the file cache, cloud tools and connected storage. | `files.ts` |

Two more trees sit beside `src/` inside `runtime/`.

`runtime/extensions/` holds 82 directories: model providers, chat channels, search and memory backends, voice and a few utilities. Seventy-five are pnpm workspace packages with their own `package.json`, declared by `extensions/*` in `runtime/pnpm-workspace.yaml`; the rest are plain source folders carrying a plugin manifest, plus `extensions/shared/` for helpers they all use. The runtime build compiles them, the loader gives them origin `bundled`, and the `plugins` section of the configuration decides which are enabled. Extension production code may import only `easy/plugin-sdk/<subpath>` and its own local barrels, never core `src/**` or another extension's source, which is why a new capability for an extension means adding a plugin SDK subpath rather than reaching across.

`runtime/assets/` holds everything the product ships as content rather than code, and the whole tree is copied into the image as `/app/assets`:

- `skills/` (160 skills) and `skill-data/` (226) are the platform skills agents load at runtime, with `skills-agent/` beside them
- `templates/packs/` is the agent template gallery, with `_gallery-index.json` as its index
- `workspace-templates/` seeds the main, coordinator, worker and roles workspaces
- `jobs/` holds the coordinator job prompts, `compaction/` the compactor instructions and `engram/` the Engram base prompts
- `flow-backbones/` and `flow-catalogue/` hold the shipped Flowdown content
- `version-updates/` holds the release notes the update gate walks operators through
- `avatars/`, `docs/` and `chrome-extension/` hold the bundled avatar pool, the skills documentation and the browser extension icons

## The web UI, `ui/src/`

| Directory | What lives there | Start at |
|---|---|---|
| `pages/` | Route-level components, one per page in the app. | `Dashboard.tsx` |
| `components/` | Shared components. `components/ui/` is generated shadcn/ui and is not hand-edited; `components/assistant-ui/` is the chat thread; `components/setup/` is onboarding and pairing. | `Layout.tsx` |
| `gateway/` | The WebSocket client and the typed API modules the pages call through it. | `client.ts` |
| `contexts/` | React context providers for session, project, model, clipboard and recording state. | `SessionContext.tsx` |
| `monitors/` | Reactive monitors that keep agents, skills, projects, memory systems and system resources in sync. | `index.ts` |
| `hooks/` | Custom React hooks. | `use-mobile.tsx` |
| `lib/` | Front-end logic that is not a component: policies, formatting, the `cn()` helper and the availability copy every surface reads from. | `utils.ts` |
| `site-assist/` | The in-app assistant panel and its edge tab. | `SiteAssistPanel.tsx` |
| `shims/` | Two browser shims for Node-only dependencies. | `events.ts` |
| `styles/` | The design-token stylesheet, alongside the global `src/index.css`. | `figma-tokens.css` |
| `test/` | The bulk of the unit tests, run with Vitest and JSDOM through `ui/vitest.config.ts`. | `admin-search.test.ts` |

`ui/e2e/` holds the Playwright suite, `ui/public/` the static files and `ui/index.html` the Vite entry. The path alias `@/` maps to `ui/src/`.

## Services, `services/`

| Path | What lives there | Start at |
|---|---|---|
| `easy-docs/` | The PDF and PowerPoint CLI behind the document skills. Node with a Python component, installed in the runtime image at `/opt/easy-docs`. | `cli.mjs` |
| `search-indexer/` | The search indexer. TypeScript with its own Dockerfile, workflow and contracts. | `src/` |
| `voice-bot/` | The voice bot. Python with its own Dockerfile and workflow. | `src/` |
| `vault/` | The vault binary. Go, with its own workflow. | `cmd/` |
| `relay/` | The OAuth relay for workspace sync. A Cloudflare Worker deployed separately with wrangler. | `wrangler.toml` |
| `claw-code/` | A git submodule holding the `claw` CLI. The image takes a prebuilt binary rather than building it here. | the submodule's own README |

## Rules that shape the layout

Tests are colocated. A module's tests live beside it as `*.test.ts`, not in a parallel tree, and the root `.dockerignore` strips them from the build context so they never reach the image. The exceptions are `runtime/test/` for cross-cutting guards such as the extension boundary check, `platform-tests/` for anything that spans components, and `ui/src/test/` where most front-end tests sit.

Each sub-project carries its own `AGENTS.md` and expects it read before work starts there. The rules that matter most for layout are in `runtime/AGENTS.md`: source under `src/`, extensions as workspace packages under `extensions/` with their dependencies in their own `package.json`, build output in `dist/`, and the extension import boundary described above. Code, comments and documentation inside `runtime/` use American spelling to match the existing half a million lines; the rest of the repository uses British English.

One fact has one owner. Shared facts in the models, providers, accounts and auth domain live in exactly one module under `runtime/src/canon/`, and everything else imports from it. Where importing is physically impossible, such as a copy in the UI that reaches the runtime only across the wire, a parity test beside the canon module fails when the two drift.

Prose files are written one line per paragraph with LF endings, which keeps diffs readable and stops Markdown renderers cutting lines short.

## Related

- [Architecture overview](README.md)
- [Anatomy of a tenant installation](tenant-instance.md)
- [Runtime overview](../runtime/README.md)
- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [The canon: one owner per fact](../runtime/canon.md)
- [Web UI architecture](../ui/README.md)
- [Services](../services/README.md)
- [Setting up a development environment](../develop/setup.md)
- [Building and releasing](../develop/build.md)
- [Testing](../develop/testing.md)
- [Conventions and contributing](../develop/contributing.md)
- [Plugin migration status](../develop/plugin-migration.md)
