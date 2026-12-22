> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The turn-path scan budget's ratio flake: one sample of a maximum, and a 60 s cache

`runtime/src/gateway/turn-path-scan-budget.e2e.test.ts` (lane `runtime-turn-path`) went red on its ratio clause, `measured.worstGapMs * CONTROL_MARGIN < control.worstGapMs`, and passed on re-run. It was listed as a known flake in an internal note. The cause was the measurement, not the product; the fix is in the test.

## The CI record

Eight hosted-runner runs of the lane on 2026-10-15 (`battery-log-runtime-turn-path` artifacts). The runners came in two types, told apart by the fixture write (130 to 137 ms against 277 to 287 ms) and the warm-up turn (41 to 42 s against 59 to 65 s).

| warm-up | measured turn | syncPrefix | control | margin | result |
| --- | --- | --- | --- | --- | --- |
| 41.2 s | 344 ms | 21 ms | 106 ms | 5.0x | green |
| 40.7 s | 352 ms | 22 ms | 106 ms | 4.8x | green |
| 42.1 s | 371 ms | 23 ms | 139 ms | 6.0x | green |
| 64.6 s | 502 ms | 32 ms | 192 ms | 6.0x | green |
| 63.4 s | 498 ms | 31 ms | 184 ms | 5.9x | green |
| 64.5 s | 784 ms | 66 ms | 175 ms | 2.7x | red, 198 against 175 |
| 65.0 s | 790 ms | 98 ms | 178 ms | 1.8x | red, 294 against 178 (v4.0.1 tag) |
| 59.4 s | 791 ms | 84 ms | 160 ms | 1.9x | red, 252 against 160 |

Every red run is on the slow type, its measured turn is about 290 ms longer than the green runs on the same type, and its control is at the usual speed. The byte bounds held at 16.7x in all of them.

## The cause

The plugin manifest registry and the plugin discovery result are cached for 60 s from when they were built (`runtime/src/plugins/manifest-registry.ts`, `runtime/src/plugins/discovery.ts`). Model resolution reaches them on every turn (`resolveModelAsync` -> `shouldSuppressBuiltInModel` -> `resolveProviderPluginsForCatalogHooks` -> `resolveCatalogueHookPluginIds` -> `loadPluginManifestRegistry`), and once they lapse it rebuilds them synchronously: a `realpathSync` and manifest-read walk of all 81 bundled plugins in one call. On the slow runner type the warm-up is close to 60 s, so whether the one measured turn was the first after the lapse was a race. Measured on the dev box with a scratch test that clears and rebuilds the registry six times: 25 to 29 ms per rebuild (first call 56 ms), 50 to 64 ms pinned to two cores beside two busy loops, 1 ms from the cache. The hosted runners measure about 2.5 times slower than the dev box (`runtime/test/helpers/timeout-scale.ts`), which puts one rebuild at the size of the red gaps.

A busy box does the same thing by other means: a thread descheduled in the middle of a stretch shows a wall-clock gap that is the code's work plus the neighbours' time. Under bursty neighbours on two cores, one dev-box round went 100 ms against a 212 ms control (2.1x) while the other four rounds of the same run gave 6.0x to 10.3x.

The previous agent on this flake (killed by a VS Code restart before it committed) also saw a turn that started after a 35 s idle on top of the warm-up open with a 48 ms block: a profile of its first 65 ms showed 13 ms of garbage collection and the plugin discovery walk.

## Why it is a test fault, not a product one

The rebuild is flat in the transcript, happens at most once a minute, and stays well inside the operator's 200 ms bound on the turn's synchronous prefix. The ratio exists to catch work linear in the transcript, which every turn pays. One wall-clock sample of the turn's maximum against one sample of the control's cannot tell a once-a-minute rebuild or a scheduler stall from that. `dev-skills/testing-discipline` already said a timing assertion needs the median of at least five; this one had a single sample.

Follow-up, not done: the rebuild could move off the turn path (a cheap signature check, or a refresh outside the turn), since a tenant's first turn after an idle minute pays it. It is a product choice (the 60 s TTL bounds staleness for unsignalled external edits, #234 history), so it was left to the operator.

## The fix

- Five rounds of turn then control in the one case; the gap ratio is asserted on the median. Every-turn defects are in every round, so the median keeps their signal.
- Each gap is also counted as the time the loop's thread was running in it: `process.threadCpuUsage()` read at both probe ticks, the CPU delta capped at the wall gap. The ratio uses that running gap; the absolute 200 ms bound still uses the wall gap. `threadCpuUsage` is in Node 22.19, the engines floor.
- A full collection before each window (`v8.setFlagsFromString("--expose-gc")` and `vm.runInNewContext("gc")`, the way `infra/boot-profiler.ts` gets `gc`), because with rounds the control's 50 MB of strings would otherwise be collected inside the next turn's window. It costs the turn about 6 ms of its worst gap (27 to 31 ms against 19 to 24 without it, six turns each), a constant rather than a random pause.
- The absolute bound, the byte bounds (where `/proc/self/io` exists: CI, not WSL) and the store counters are asserted in every round.

## Evidence (dev box, 6 cores, under the shared test-runner lock)

- Quiet: median 7.8x, rounds 7.4x to 8.0x, syncPrefix 24 to 27 ms against a 192 to 212 ms control.
- The red CI shape, reproduced by putting three manifest rebuilds (76 to 79 ms, the CI gaps' size) into the measured window: the old case failed 3 of 3 (`expected 228 to be less than 196`, 237 against 196, 231 against 199). The same block in round 1 of the new case: that round 2.4x to 2.5x, medians 5.9x to 6.6x, 3 of 3 green.
- Pinned to CPUs 0-1 beside three bursty neighbours (busy 100 to 400 ms, idle 300 to 1000 ms), four iterations: the old case 4 of 4 green at 5.8x to 7.6x (bursty load alone never turned it red on the dev box, here or in the earlier agent's six runs: the dev box cannot reproduce the natural red, which is why the reproduction above injects the rebuild at CI's size); the new case 4 of 4 green, medians 5.6x to 5.9x, worst single round 4.6x; the new case with the rebuild block in round 1, 4 of 4 green, medians 4.9x to 5.8x with the disturbed round at 2.4x to 2.5x. A first version of the fix that used wall-clock gaps for the ratio came within 3.4x and 3.5x of the bound under the same load, which is why the ratio counts running time.
- Power kept, at CI's timeout scale of 3: with `openSessionManagerOffLoop` forced to the synchronous `SessionManager.open` (incident 1 reverted) the new case failed at a median of 0.9x, all five rounds 0.9x, syncPrefix 222 to 228 ms; with the repair scan made a synchronous read and parse it failed at 0.8x (rounds 0.7x to 0.8x, 249 to 257 ms). The 600 ms absolute bound alone passes both on this box.

## Trade-off

The median gives up some sensitivity to a timing defect that hits only some turns (one round in five does not move it). A whole-transcript read that only some turns make is still caught per round by the byte bound where the kernel counter exists, and a long one by the absolute bound.

## Current retrieval

- an internal note
- an internal note
