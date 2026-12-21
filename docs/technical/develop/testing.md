# Testing

Player One has four test packages and nine vitest configurations in the runtime alone, with a runner that decides which of them applies to a given path. This page covers the tiers, the commands for the cases that come up daily, and the rules a change has to respect on a machine other people are using.

The fuller procedure lives in the repository's development skills: `router-testing` chooses the check, `testing-runner` covers invocation, `testing-isolation` covers mocks and the shared module registry, `testing-fixtures` covers seeding state, `testing-live` covers real agents and live probes, and `testing-discipline` covers tests that pass for the wrong reason. `test-harness-provider` and `fake-provider` document the two deterministic model fixtures.

## Where the tests live

| Package | Config | Run it with |
|---|---|---|
| `runtime/` (the runtime) | `vitest.config.ts` plus eight lane configs | `pnpm -C runtime test` (which is `node scripts/test-parallel.mjs`) |
| `platform-tests/` | `platform-tests/vitest.config.ts` | `npm --prefix platform-tests run test:unit` |
| `ui/` | `ui/vitest.config.ts` (jsdom, 337 files under `ui/src/test/`) | `pnpm -C ui exec vitest run <files>` |
| `services/search-indexer/` | its own vitest config | `npm test` in that directory |

`platform-tests/` holds the plugin-side unit tests: 640 files that import runtime and plugin source by relative path and mock the heavy dependencies. Its config aliases every `player-one/plugin-sdk/<subpath>` specifier, with a last-resort rule that maps any unlisted subpath to the runtime source, so a suite whose module graph reaches an unexpected subpath still resolves.

`evals/` sends real prompts to a real installation, and `platform-tests/smoke/` holds the one smoke test kept from the layers quarantined on 2026-08-19, run only by its own script. Neither is part of a suite-wide run.

## The tiers

| Tier | Config | Collects | Command |
|---|---|---|---|
| Unit | `vitest.unit.config.ts` | `src/**` and `test/**` plus a named list of `ui/src/ui/*` files, minus `src/gateway`, `extensions`, `src/browser`, `src/line`, `src/agents`, `src/auto-reply` and `src/commands` | `pnpm test` (the default lane) |
| Server (`src/gateway`) | `vitest.gateway.config.ts` | `src/gateway/**/*.test.ts` | `pnpm test:gateway`, or `PLAYER_ONE_TEST_INCLUDE_GATEWAY=1` |
| Channels | `vitest.channels.config.ts` | the roots in `vitest.channel-paths.mjs`: six channel extensions plus `src/browser` and `src/line` | `pnpm test:channels` |
| Extensions | `vitest.extensions.config.ts` | `extensions/**/*.test.ts` minus the channel roots | `pnpm test:extensions` |
| E2E | `vitest.e2e.config.ts` | `**/*.e2e.test.ts`, which every other config excludes | `pnpm test:e2e` |
| Live | `vitest.live.config.ts` | `src/**/*.live.test.ts`, one worker, network allowed | `pnpm test:live` |
| Performance | `vitest.performance-config.ts` | not a lane: experimental options folded into the base config | `pnpm test:perf:imports` |
| Scoped | `vitest.scoped-config.ts` | not a lane: the factory the three scoped configs above are built from, and the owner of `resolveVitestIsolation` | not run directly |

### The gateway tier boots twice

A suite that calls `installGatewayTestHooks` asks for the **minimal** gateway boot, which skips about forty side systems, the resource monitor and governor, disk safeguards, notices, heartbeats, Sentry, the update check, the config reloader, the engram coordinator, lifecycle hooks. Two commands, and which one you want:

- `pnpm -C runtime test:gateway`, the default, and what the `runtime-gateway` battery lane runs. Minimal wherever a suite opted in. Use it for anything about a gateway method, a handler, auth, routing, a session: the boot is not what you are testing and it costs a fifth of the wall clock.
- `pnpm -C runtime test:gateway:full-boot`, the same 308 files with `PLAYER_ONE_TEST_MINIMAL_GATEWAY=0`, so every suite boots the real gateway. Battery lane `runtime-gateway-full-boot`. Use it when you touched the boot sequence itself, anything the minimal path stubs out, or `server.impl.ts`; and read it in a battery as the lane that proves the real boot still works.

The minimal mode was dead from June to 2026-09-04 (both gates compared vitest's marker against `"1"` while vitest writes `"true"`), so every gateway suite booted fully by accident. The full-boot lane exists so that fixing it did not quietly delete that coverage. `canon/test-gateway-mode.ts` owns the decision; a suite that genuinely needs a full boot opts itself out rather than widening the mode.

Heavy tiers are opt-in. `PLAYER_ONE_TEST_SKIP_DEFAULT=1` runs only the ones you named. `PLAYER_ONE_TEST_PROFILE=low` is the contract profile. These developer variables keep their `PLAYER_ONE_TEST_` prefix by design and were left out of the environment rename.

Isolation is on by default and costs about seven times the wall clock. `PLAYER_ONE_TEST_NO_ISOLATE=1` batches files into one fork where they share a module registry: measured on `src/agents` on 2026-08-13, the non-isolated run reported 485 failures against the isolated run's 209, so 276 of them did not exist. Use the opt-out while iterating on one file you are watching, never to judge whether the tree is healthy.

`src/agents` belongs to no lane. Run it explicitly with `pnpm -C runtime exec vitest run --config vitest.config.ts src/agents`. `scripts/test-all.sh` gives that directory and the other unclaimed ones one lane each, so a lane that collects nothing shows zero rather than passing quietly.

## Type-check before you run anything

Vitest and esbuild strip types, so a green run says nothing about them.

1. Type-check the runtime: `pnpm -C runtime tsgo`. `pnpm typecheck` is the same compiler with the project named explicitly.
2. Type-check the UI: `npm --prefix ui run typecheck`.
3. Type-check the tests package when you moved or renamed an export: `npm --prefix platform-tests run typecheck`. It names a missing export in seconds, and the callers of a runtime export frequently live there rather than beside it.

Do not overlap a type-check with vitest on one machine. The pair exhausts swap and stalls without recording an out-of-memory kill.

## Run one file in a tier

From `runtime/`, the sanctioned entry point is the runner, not a raw vitest invocation: it decides the config, the profile and the pools. Both forms below reach it, and the second is the one the package scripts wrap.

```
pnpm test -- src/config/config.test.ts
node scripts/test-parallel.mjs src/config/config.test.ts
```

1. Unit or any path the default lane owns, from `runtime/`: `node scripts/test-parallel.mjs src/config/config.test.ts`.
2. A file under `src/gateway`: `pnpm exec vitest run --config vitest.gateway.config.ts src/gateway/<file>.test.ts`.
3. A channel adapter, which lives under `extensions/` but runs under the channels config: `pnpm exec vitest run --config vitest.channels.config.ts extensions/telegram/src/<file>.test.ts`.
4. Any other extension: `pnpm exec vitest run --config vitest.extensions.config.ts extensions/<name>/src/<file>.test.ts`.
5. A plugin unit test, from `platform-tests/`: `pnpm exec vitest run unit/<file>.test.ts`.
6. A UI test, from `ui/`: `pnpm exec vitest run src/test/<file>.test.tsx`, then read the file count in the summary line before trusting it as focused.

## Run the tests a change touches

1. Take the file list from the change itself, not from the directory: `git diff --stat`, then the importers of anything you moved.
2. Ask the config which lane owns each file. A dedicated lane carves its paths out of the unit lane, so a test that imports your module from `src/gateway`, `src/commands` or `src/browser` is not in the default run.
3. Batch every affected file into one invocation. Per-process transform and setup costs run to 40 to 80 seconds whatever the test count, so ten separate runs pay it ten times.
4. Omit `-t` for a file gate. The wrapper can fan out by test name across the lane and collect dozens of unrelated files.
5. Add the import-graph guard whenever you added a test file or an import under `runtime/src`: `node scripts/test-parallel.mjs src/plugin-sdk/plugin-graph-budget.test.ts`. It bundles a provider extension entry with esbuild, walks the real module graph, fails on a reach into a channel extension or the embeddings stack, and holds the graph to a 4,200-module ceiling. Each plugin SDK seam carries its own ceiling in `runtime/src/plugin-sdk/budgets/<seam>.json`. A failure prints the shortest import chain to the offending module.
6. Run the whole batch once at the end of the series rather than after every edit.

## Update a snapshot catalogue

Six catalogues under `platform-tests/unit/__snapshots__/` pin the tool registry, the advertised tool list, the tool schemas, the visibility order, the load contract and the toolsets as data.

1. Run the catalogue you expect to move, from `platform-tests/`: `pnpm exec vitest run unit/toolsets-catalogue.test.ts`.
2. If the failure is the change you intended, rerun it with `-u`.
3. Read the resulting diff in `platform-tests/unit/__snapshots__/`. A snapshot is a decision, so commit it with the change that caused it and never with an unrelated one.

The runtime's method census is not a snapshot. `runtime/src/gateway/server-methods-list.test.ts` writes out every advertised method as an explicit list, and a handler in neither that list nor `UNADVERTISED_METHODS` fails the test. Edit the list in the same commit that adds or removes the method. `runtime/src/gateway/method-scopes.test.ts` fails in the same way on a core handler that no scope classifies.

## Run against a fake or a real provider

Two deterministic fixtures exist so a behavioural test never pins a curated model id, which would turn routine catalogue work into a cascade of unrelated breaks.

1. For protocol, cache, malformed-call, timing, safety-stop and compaction tests, enable `PLAYER_ONE_TEST_HARNESS_PROVIDER=1`. It serves four context sizes on each of three wire paths from loopback, needs no credential, and takes scripted scenarios and request captures over its control endpoints on `127.0.0.1:19791`. It scripts a turn step by step, tool calls, failures, a mid-turn pause, a stream that drops, and records every request it served: see [The scriptable provider](scriptable-provider.md).
2. For context overflow, provider failures and real tool loops, enable `PLAYER_ONE_DEV_FAKE_PROVIDER=1`. It registers `player-one-dev-fake/*` models pinned to `dev-fake-*` agents by fixture-owned router rules, so a fake test cannot fall through to a paid model.
3. For a catalogue test, assert an invariant rather than an id, and derive the flagship with `recommendedModelForProvider(provider)`.

Set both switches, and every other `PLAYER_ONE_TEST_*`, `PLAYER_ONE_DEV_FAKE_*` and `PLAYER_ONE_A2A_TEST_*` name, in the process or service unit environment (the shell, the test runner, a systemd drop-in or a pod spec). Config `env.vars`, a skill's env and the state dir's `.env` all refuse them, and a refused name is logged once by name.

A live run against a real provider is the exception, and the isolation it gives up is the reason. Every other run gets a sealed environment from `runtime/test/setup.ts`: a temporary home, `PLAYER_ONE_CONFIG_PATH` and `PLAYER_ONE_STATE_DIR` deleted so state is derived from that home, channel tokens and provider API keys cleared, and a fetch guard that throws on any non-loopback host unless `PLAYER_ONE_TEST_ALLOW_NETWORK=1`. A live run sets `PLAYER_ONE_LIVE_TEST=1`, and the setup then steps aside and uses your real home, real state directory and real credentials. So when you need one:

1. Point it at a development installation you own, never at one that is in use. `pnpm -C runtime test:live` runs `src/**/*.live.test.ts` with one worker.
2. Gate any disposable chat to the dedicated test project, give its label a unique suffix, and delete the tree in a bounded `finally` with `permanentlyDeleteTestChats` from `platform-tests/helpers/chat-trash.ts`. A direct `sessions.delete` is refused as internal-only, and raw transcript removal is not a fallback.
3. Cap each wait window at 30 seconds unless the operator asked otherwise, and report a provider or connection problem as inconclusive rather than as a product failure.

Setting a fixture up is the same work whether you do it by hand or ask the assistant: it drives the same runtime methods the pages use, and the Admin pages are where you check the result.

## Take the runner lock

Where several people or agents share one machine and one test runner, anything that must not overlap serialises through `scripts/lock.sh`.

1. Check the board: `scripts/lock.sh status`.
2. Wrap the batch, declaring how long you expect to hold it. The command to run follows the bare separator:

   ```
   scripts/lock.sh run --for 90 test-runner "issue 640 gate" -- scripts/test-all.sh
   ```

3. Release by finishing. `run` holds a kernel lock for the wrapped command, so a crash or a kill releases it and there is never a stale lock to clear. `claim` exists for work spread across many tool calls and carries a TTL instead.

Every spelling of the resource (`vitest`, `vitest-sweep`, `typecheck`, `tests` and the rest) folds onto the canonical name `test-runner`, because two agents holding two spellings are racing rather than queueing. `scripts/test-all.sh` takes the lock itself and refuses to run without the helper.

## The fail-before rule

A pin that has never failed has proven nothing.

1. Write the test, then run it against the unfixed code and watch it fail.
2. Say in the test header which it is. A test that passes against the pre-fix build is a regression guard, not a reproduction, and a future reader will otherwise trust it for more than it proves.
3. Pin the wiring, not only the function. Drive the real caller, double only the outermost boundary, and let everything between run for real.
4. Pair every assertion about an absence with a positive control on the same fixture. A reader pointed at the wrong path returns empty, and empty is what a clean result looks like.
5. For a batch of new pins over previously untested code, damage the guarded logic three ways and confirm the right pins fail and only those.

## What a change must not do

- **No full suite on a shared machine without the lock.** `scripts/test-all.sh` is 19 lanes and measured 86 minutes on 2026-08-31, when it was 18.
- **No test against an installation in use.** `evals/` and `platform-tests/smoke/` are non-hermetic and are not run as a gate or as a suite-wide live run. A single file from them runs only as a named live proof, under the runner lock, with any receiver or port forward torn down afterwards. `npm run test:smoke` and `npm run test:e2e` in `platform-tests/` still name the quarantined directories, so they collect nothing.
- **No `--maxWorkers` through `pnpm test`.** The runner already sets it per lane, and vitest refuses a second value during argument parsing, so the run dies in under a second having collected nothing.
- **No bare `npx vitest run` from `runtime/`.** It loads the default config and sweeps suites the runner deliberately withholds, producing hundreds of failures that read like a broken platform.
- **Do not pass file filters through the `pnpm test` script inside `platform-tests/` or `ui/`.** In `platform-tests/` the argument separator reaches the bare package script and the filters are ignored, so unrelated suites start; in `ui/` the script is a bare `vitest run` and all files are collected. Use `pnpm exec vitest run <files>` in both, and read the file count in the summary.
- **No `platform-tests/` path batched into the runtime runner.** Its include globs are rooted at `runtime/`, so a `../platform-tests/**` filter can never match; alongside a filter that does match, the lane runs the matches, ignores the rest and exits zero.
- **No wholesale `vi.mock` factory over a module the rest of the fork shares.** Spread `importOriginal()` and override the one export, or the undefined exports break a sibling in another directory with a stack pointing nowhere near the cause.

## Related

- [Setting up a development environment](setup.md)
- [Building and releasing](build.md)
- [Conventions and contributing](contributing.md)
- [Plugin migration status](plugin-migration.md)
- [Repository layout](../architecture/repository.md)
- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [Tools and tool policy](../runtime/tools.md)
- [Models, providers and routing](../subsystems/models.md)
- [Web UI architecture](../ui/README.md)
