> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The release battery runs one slice, or only what a change can reach

The operator, 2026-10-15: "can you not selectively run lanes, or break the lanes into smaller chunks" and "we always seem to test everything, even when it's already passed and nothing has changed". Two dispatch features answer it. Both are in `.github/workflows/battery.yml`, and the dispatch rule is in the root `AGENTS.md` section "Test runs" and [router-testing](../../../../dev-skills/router-testing/SKILL.md).

## One slice

`-f lanes=runtime-unit:2/4` runs only that slice, with the id, name and timeout the full matrix gives it, so its artefacts and summary row line up with every other battery. `scripts/ci/battery-matrix.sh` checks every token against `test-all.sh --list`: before this, an unknown lane (`runtime-unti`) or `runtime-e2e` without `with_e2e` was dropped in silence and the rest ran. The summary reads a battery that ran only some slices as "clean for what ran; PARTIAL", never "every lane clean" (it used to say exactly that over one slice of four). `test-all.sh --lanes=<lane>:<i>/<n>` is the same slice locally.

## Changed files

`-f changed_since=<sha of the last clean battery, lanes empty>`, with no `lanes`, makes each lane run whole, run only its affected tests, or skip, with the reason in the summary. Locally, `scripts/test-all.sh --changed-since=<sha>` does the same, and `--list --changed-since=<sha>` shows each lane's scope without running anything.

Two stages:

- **Path stage**, `scripts/lane-scope.py`, from the paths alone (no install needed; it runs in the lanes job). Each lane declares what reaches it with `set_select` beside its `add_lane` in `scripts/test-all.sh`: `roots:` for lanes that build or check (they run whole or are skipped) and `graph:` for vitest lanes (their import reach, plus `read:` paths their tests only read and `full:` triggers). Prose (`engram/`, an internal plan except the A2A peer, `build-chat/`, `dev-skills/`, root `*.md`) never makes a lane run, and is matched against tests only by its full path, because the product uses the same names (an agent's `engram/inbox`, a workspace's `AGENTS.md`).
- **Graph stage**, `scripts/ci/affected-tests.mjs`, in the lane's job, on the lane's own vitest (3.2 in `ui` and `platform-tests`, 4.1 in `runtime`, `services/search-indexer` and `packages/web-sdk`): its glob and sequencer give the slice's tests, and `vitest.specifications.getTestDependencies` (the walker `vitest related` uses) gives each test's imports. It adds tests the path stage found by name or walk, tests that spawn, use jiti or a worker, tests that reach `runtime/dist` or the RPC framework's dist, and tests that reach a path-based loader in `scripts/ci/opaque-edges.json`. It runs the lane whole on a change to anything the config or a setup file imports, and on an import outside the declared reach (with a `::warning::`).

## Measured on 2026-10-15/16 (dev box, the worktree's tree)

- One runtime-unit slice's graph stage: 27 s, 1 GB peak RSS. runtime's setup closure is 606 files, so a change to any of them (for example `src/channels/plugins/threading-helpers.ts`) runs every runtime lane whole.
- UI fix 837af27b16: 16 of 25 lanes skipped in the path stage; ui ran 14 of 761 tests; runtime-unit slice 1 ran 1 of 530 (the canon test that walks `ui/src`); tests-unit ran 28 of 728.
- Browser fix b762b37fe0: runtime-browser 74 of 105, runtime-unit slice 3 98 of 530, runtime-gateway 221 of 461.
- Search-indexer range 97535b4e41^..4ead9cc117: search-indexer 7 of 16.
- A catalogue `.jsonc`: every runtime test lane and tests-unit whole (data read at run time).
- Docs only: every lane skipped, matrix `[]`, boot rehearsal skipped.

## Gotchas found while building it

- `IFS=$'\t' read` treats a tab as whitespace and collapses empty fields, so a sixth `add_lane` field would have shifted into the fifth for every lane that leaves the fifth empty. Lane metadata goes in its own table.
- test-parallel's `run()` skips an explicit-file sub-lane on a slice above its file count. A selection must ignore the shard environment (`PLAYER_ONE_TEST_SELECT_FILE`), or two selected files on slice 3 of 4 run nothing.
- `process.exit()` straight after `process.stdout.write` to a pipe truncated test-parallel's JSON listing at 73 kB; it writes with `fs.writeSync(1, ...)`.
- A test file that names a doc path literally is itself a reference to it: the pins spell those paths in pieces.
- In JavaScript, `$'` in a `String.replace` replacement string inserts the text after the match, and bash's `$'\t'` is exactly that shape: use a replacer function.

## Residual risks

The runner image is rebuilt outside any commit (a changed workflow file does force everything); network- and time-dependent tests can change with no code change; a path-based loader added outside `runtime/src` is not caught by the loader pin.

## Current retrieval

- [the changed-files battery and running lanes locally](../../../concepts/workflows/changed-files-battery.md)
- an internal note
- an internal note
