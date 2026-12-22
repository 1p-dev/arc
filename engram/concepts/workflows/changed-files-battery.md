---
created: 2026-10-16
updated: 2026-10-19
---

# The changed-files battery and running lanes locally

The release battery can run one slice of a lane, or only what a change can reach. The operator asked for both on 2026-10-15 ("can you not selectively run lanes, or break the lanes into smaller chunks", "we always seem to test everything, even when it's already passed and nothing has changed"). The dispatch rule is in the root `AGENTS.md` section "Test runs" and [router-testing](../../../dev-skills/router-testing/SKILL.md); the mechanism lives in `.github/workflows/battery.yml`, `scripts/test-all.sh`, `scripts/lane-scope.py`, `scripts/ci/battery-matrix.sh` and `scripts/ci/affected-tests.mjs`. Where the lanes run: an internal note. The gate's honesty rules: an internal note.

## One slice

`-f lanes=runtime-unit:2/4` runs only that slice, with the id, name and timeout the full matrix gives it, so artefacts and the summary row line up with every other battery. `battery-matrix.sh` checks every token against `test-all.sh --list`: an unknown lane (`runtime-unti`) or `runtime-e2e` without `with_e2e` used to be dropped silently while the rest ran. The summary reads a battery that ran only some slices as "clean for what ran; PARTIAL", never "every lane clean". `test-all.sh --lanes=<lane>:<i>/<n>` is the same slice locally.

## Changed files

`-f changed_since=<sha of the last clean battery>`, with no `lanes`, makes each lane run whole, run only its affected tests, or skip, with the reason in the summary. Locally, `scripts/test-all.sh --changed-since=<sha>` does the same and `--list --changed-since=<sha>` shows each lane's scope without running anything. `runtime-e2e` and the boot rehearsal run whole only when asked for.

- **Path stage** (`scripts/lane-scope.py`, from paths alone, no install needed). Each lane declares what reaches it with `set_select` beside its `add_lane` in `scripts/test-all.sh`: `roots:` for lanes that build or check (they run whole or are skipped) and `graph:` for vitest lanes (their import reach, plus `read:` paths their tests only read and `full:` triggers). Prose (`engram/`, an internal plan except the A2A peer, `build-chat/`, `dev-skills/`, root `*.md`) never makes a lane run, and is matched against tests only by its full path, because the product uses the same names (an agent's `engram/inbox`, a workspace's `AGENTS.md`).
- **Graph stage** (`scripts/ci/affected-tests.mjs`, in the lane's own job, on the lane's own vitest: 3.2 in `ui` and `platform-tests`, 4.1 in `runtime`, `services/search-indexer` and `packages/web-sdk`). Its glob and sequencer give the slice's tests, and `vitest.specifications.getTestDependencies` (the walker `vitest related` uses) gives each test's imports. It adds tests the path stage found by name or walk, tests that spawn, use jiti or a worker, tests that reach `runtime/dist` or the RPC framework's dist, and tests that reach a path-based loader listed in `scripts/ci/opaque-edges.json`. It runs the lane whole on a change to anything the config or a setup file imports, and on an import outside the declared reach (with a `::warning::`).
- **Measured scale.** One runtime-unit slice's graph stage took 27 s and 1 GB peak RSS. The runtime setup closure is about 600 files, so a change to any of them runs every runtime lane whole. A UI fix skipped 16 of 25 lanes in the path stage and ran 14 of 761 UI tests; a catalogue `.jsonc` runs every runtime test lane and tests-unit whole (data read at run time); docs only skips every lane.
- **Residual risks.** The runner image is rebuilt outside any commit (a changed workflow file does force everything); network- and time-dependent tests can change with no code change; a path-based loader added outside `runtime/src` is not caught by the loader pin.

## Gotchas found while building it

- `IFS=$'\t' read` treats a tab as whitespace and collapses empty fields, so a sixth `add_lane` field would shift into the fifth for every lane that leaves the fifth empty. Lane metadata goes in its own table.
- `test-parallel`'s `run()` skips an explicit-file sub-lane on a slice above its file count. A selection must ignore the shard environment (`PLAYER_ONE_TEST_SELECT_FILE`), or two selected files on slice 3 of 4 run nothing.
- `process.exit()` straight after `process.stdout.write` to a pipe truncated the JSON listing at 73 kB; write with `fs.writeSync(1, ...)`.
- A test file that names a doc path literally is itself a reference to it: the pins spell those paths in pieces.
- In JavaScript, `$'` in a `String.replace` replacement string inserts the text after the match, and bash's `$'\t'` is exactly that shape: use a replacer function.

## Running the battery's lanes locally, one at a time

After a tag battery went red, the operator asked for every lane to be run locally until it passed, under "fix it the moment you see it, and don't retest what already passed". The recipe that worked:

- One lane per lock hold: `scripts/lock.sh run --for <min> test-runner "<lane> ..." -- bash scripts/test-all.sh --lanes=<lane>`; a slice is `--lanes=runtime-unit:3/4`.
- Only what changed since a base, without the harness files forcing everything full: write `python3 scripts/lane-scope.py changed --root . --since <sha>` minus `scripts/test-all.sh`, `scripts/lane-scope.py`, `scripts/ci/`, `.github/workflows/battery.yml` and `ops/ci-runner/` (all global triggers) to a file, pass it as `TEST_ALL_CHANGED_FILES` with `--changed-since=<sha>`, and use `--list` with the same two to see each lane's scope first. A runtime lane still comes out full when the change touches the runtime setup closure or the runner (`runtime/scripts/test-parallel-utils.mjs`).
- A tag battery can pass what main then fails: a pin that a later commit broke (an operative file naming a retired directory), and anything that depends on phase.

### Traps this exposed

- **The CI harness tests read the battery's own inputs.** `ci-affected-tests`, `ci-lane-scope` and `ci-battery-workflow` spawned `test-all.sh` and the `battery-*.sh` scripts with the whole environment. A changed-files battery gives the tests-unit step `BATTERY_CHANGED_SINCE` and `TEST_ALL_CHANGED_FILES`, so the scripts under test answered for the battery's change list: 14 tests red with that environment, green with a full battery's. `platform-tests/helpers/battery-env.ts` (`batteryFreeEnv`) now builds every spawned environment without `TEST_ALL_*` and `BATTERY_*`. To reproduce a CI-only environment, export `BATTERY_CHANGED_SINCE`, `TEST_ALL_CHANGED_FILES`, `TEST_ALL_OUT` and `BATTERY_ROWS` before `npx vitest run --dir unit <files>` in `platform-tests`.
- **A worktree with `platform-tests/node_modules` symlinked runs tests-unit whole in a changed-files run.** The `player-one-test` file dependency resolves through the symlink into the main checkout, so the graph stage sees an import outside the lane's reach and falls back to full (`reach-violation`). It costs time, not correctness.
- **The shared `runtime/node_modules` can carry a stale patch.** A pre-rename pi-ai oauth patch (`Symbol.for("openclaw.pi-oauth-refresh-failure.v1")` against the current `player-one.` spelling) failed ten tests of `pi-native-providers.oauth-refresh.test.ts` locally and passed in CI. A fresh install of the main checkout's runtime tree cures it, and every worktree borrows that tree, so it is the operator's call.
- `runtime-line` reports ZERO-COLLECTION by design (no tests under `src/line`).
- **A fix commit is new code.** After a fix, re-run the lanes that cover what the fix touched, and the tree-scanning guards (an internal note), not only the slices that failed before.
- **Finding a native block.** The gateway's `[event-loop] blocked` line gives size and CPU share but no stack. An inspector CPU profile (`node:inspector/promises`, `Profiler.start`/`stop`, then group consecutive non-idle samples by leaf) names the JS caller of a blocked native call, but at the default 1 ms sampling the failure vanished (SIGPROF cuts SQLite's busy-handler sleeps short, and the handler counts nominal sleep time, so it gives up on the lock in a fraction of the real timeout). At 50 ms sampling the block reproduced. See [gateway readiness and event-loop safety](gateway-readiness-and-event-loop-safety.md).
