# Player One — Contributor and Agent Guide

This file is for every developer and coding agent working on this repository. Keep local machine paths, accounts, and environment details out of tracked files.

## Where to start

Read the guides that apply to the part of the repository you are changing before writing code:

- [CONTRIBUTING.md](CONTRIBUTING.md) — what to open where, pull request standards, DCO sign-off, and licensing.
- [Conventions and contributing](docs/technical/develop/contributing.md) — full contributor procedure, conventions table, and engineering guards.
- [runtime/AGENTS.md](runtime/AGENTS.md) — rules for the TypeScript runtime, extensions, plugin SDK, and tests.
- [ui/AGENTS.md](ui/AGENTS.md) — rules for the React and TypeScript web front end, design tokens, and shadcn/ui usage.
- [SECURITY.md](SECURITY.md) — trust model, load-bearing security boundaries, and private vulnerability reporting.

## Repository layout

| Directory | Role |
|---|---|
| `runtime/` | Core Node.js runtime (`player-one` package): gateway, agent loop, tools, skills, model routing, channels, jobs, Flowdown runtime integration, and bundled extensions under `runtime/extensions/`. |
| `ui/` | React 18 + TypeScript single-page web application (Vite, Tailwind CSS, shadcn/ui). |
| `runtime/src/flowdown/`, `runtime/assets/flowdown/` | Flowdown language specification, linter, compiler library, and runtime CLI/SDK. |
| `services/vault/` | Static Go credential broker (`player-one-vault`) that injects secrets over a Unix socket out of the model's sight. |
| `services/search-indexer/` | SQLite FTS5 full-text search service for chats, jobs, agents, skills, and workspace files. |
| `services/voice-bot/` | Python real-time voice service. |
| `services/player-one-docs/` | Document conversion and PDF/Office toolchain shipped in the runtime image. |
| `packages/web-sdk/` | Published npm SDK for browser clients. |
| `platform-tests/` | Cross-component unit tests (no live runtime or network required). |
| `docs/` | Technical architecture, subsystem guides, operations docs, and generated reference pages. |

## Toolchain

- **Node.js:** 22.19.0 or later (pinned in `.nvmrc` and `runtime/package.json`).
- **Package managers:** `pnpm` for `runtime/` (version pinned via `packageManager` in `runtime/package.json`, activated with `corepack enable`); `npm` for `ui/`, `platform-tests/`, `packages/web-sdk/`, and `services/search-indexer/`.
- **Go:** version pinned in `services/vault/go.mod` for `services/vault/`.
- **Python:** Python 3.12 for `services/voice-bot/` and `services/player-one-docs/`.
- **Formatter and linter:** `oxfmt` and `oxlint` per file (no Prettier or EditorConfig).

## Local checks

Install the repository git hooks once per clone so the pre-commit secret scan runs automatically:

```sh
sh scripts/install-git-hooks.sh
```

Match your checks to the surface you changed, preferring targeted runs over whole-suite runs:

```sh
# Type-check runtime (TypeScript native compiler) and UI
pnpm --dir runtime tsgo
npm --prefix ui run typecheck

# Run targeted tests (batch paths into one invocation)
pnpm --dir runtime test -- src/path/to/file.test.ts
npm --prefix platform-tests run test:unit -- unit/path-to-file.test.ts
npm --prefix ui test

# Type-aware lint, boundary checks, and formatting on changed files
pnpm --dir runtime exec oxlint --type-aware --type-check src/path/to/file.ts
pnpm --dir runtime check
npm --prefix ui run lint
npx oxfmt <changed-paths>

# Landing checks for changed runtime, platform-test, or CI paths
bash scripts/check-landing.sh <changed-paths>

# Secret and public-boundary scans
node scripts/secret-scan.mjs --all
node scripts/identity-scan.mjs --all --public-only
```

When adding a new import or test under `runtime/src/`, also run `pnpm --dir runtime test -- src/plugin-sdk/plugin-graph-budget.test.ts` to confirm core and plugin SDK code do not pull in extensions transitively. Regenerate checked-in baselines in their own commit when you change the config schema (`pnpm --dir runtime config:docs:gen`) or the public plugin SDK surface (`pnpm --dir runtime plugin-sdk:api:gen`).

## Conventions

- **Spelling:** British English across the repository, except inside `runtime/` where code, comments, and documentation use American English to match the existing codebase.
- **Line endings and prose:** LF for text files (`.gitattributes` sets `* text=auto eol=lf`, with explicit `text eol=lf` for `*.sh` and the container pre-flight `.mjs` scripts). Write Markdown prose one paragraph per line without hard wrapping.
- **Git discipline:** Work on a dedicated branch, keep commits small and focused on one concern, and stage only your own paths (`git add <paths>`). Sign off every commit with `git commit -s` (`Signed-off-by:`). Do not add agent or harness attribution trailers (`Co-Authored-By`, `Generated with`, and similar).
- **Releases and tags:** Never bump a package version or push a `v*` tag unless explicitly requested; version tags trigger release workflows.
- **Tool and package naming:** The runtime package is `player-one`, extensions import `player-one/plugin-sdk/<subpath>`, and environment variables use the `PLAYER_ONE_*` prefix. Give new agent tools clear unprefixed names unless a real collision or external contract requires one.
- **Extension boundaries:** Core `runtime/src/` and `runtime/src/plugin-sdk/` never import from `runtime/extensions/`. Extension production code imports only `player-one/plugin-sdk/<subpath>` and its own local modules.

## This repository is public

- **Everything written here is or will be public.** That covers commit messages, pull request titles and bodies, review comments, issues and branch names, as well as tracked files. Keep out internal task, decision and project ids; private hostnames, IP addresses and server names; people's surnames and personal email addresses; customer names; keys and tokens; and links to private repositories or internal documents.
- **Commit only under the agreed identities.** Maintainers use their public commit email and agents use the project's bot identity, never a personal address. In a fresh clone or worktree, check `git config user.email` before the first commit. Sign-off is covered in [CONTRIBUTING.md](CONTRIBUTING.md#sign-off).
- **Private context stays in the project's private repositories.** Plans, decisions, task tracking and notes about people, customers or machines belong there, not here; when a change needs that context, describe it in plain words rather than by id or link.

## Runtime guards

These rules protect live installations and are enforced by tests and boundary checks:

- **Never throw on the way up.** Nothing may throw at module scope or perform failable I/O at import time. Bound every retry and reconnect, and degrade an affected surface rather than crashing the process.
- **Never truncate `1p.json` in place.** Write configuration only through the atomic config transaction (`writeConfigFile` / `mutateConfigFile`) after validation.
- **Never assume where state lives on disk.** Resolve state, config, workspace, and skill paths through `runtime/src/canon/paths.ts` (and `resolveProjectsRoot` in the skills store), never `os.homedir()` or hardcoded roots.
- **Keep store migrations idempotent.** Every migration step must be safe to re-run if an earlier boot stopped partway through.
- **Fail closed on deletions.** Resolve exact target paths, reject unexpected locations, and write positive conditions rather than negated guards.
- **Register new plugin SDK subpaths everywhere at once.** Use `node runtime/scripts/add-seam.mjs <name>` and verify with `node runtime/scripts/check-plugin-sdk-subpath-exports.mjs` so entrypoints, exports, and types stay aligned.
- **Keep runtime, UI, and bundled assets in lockstep.** They deploy together from one commit; do not add cross-component compatibility shims or version sniffing between them. Keep the existing compatibility ports (8080/8081) and `Sidecar__*` environment names while older deployments still rely on them.
- **Keep message content out of logs.** Never log message bodies, captions, transcripts, attachment names, raw payloads, or user search queries at any log level; log identifiers, types, sizes, and timings only (checked by `runtime/src/channels/message-log-privacy.guard.test.ts`).
- **Keep cached prompt prefixes stable.** Never place per-turn volatile values (presence, counters, status) in the cached system prompt or tools array; pass them in trailing context or typed system entries (`appendSystemEntry`).
- **Never commit secrets or personal data.** Keep keys, tokens, private hostnames, personal email addresses, and machine-specific paths out of every file and commit message.
