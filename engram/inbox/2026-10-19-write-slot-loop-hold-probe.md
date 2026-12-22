# The write-slot test's 651 ms gap was a late tick, not a held loop (2026-10-19)

Lane `lane/write-slot-test`, fix 1bf029d600. Battery run 39267402957 (job 118110781256, `runtime-unit 1/4`, runner `dev-host-ci-4`, candidate e045ef781b) failed `runtime/src/player-one-db/write-slot.test.ts` > `runSqliteWrite` > "waits out the same contention without blocking the event loop" with `expected 651 to be less than 300` at the probe assertion. It passes locally. `write-slot.ts` and its test had not changed since the rename sweep.

## Could the code hold the loop?

No, not for anything like 651 ms. `runSqliteWrite` sets `PRAGMA busy_timeout = 0` before every attempt, so a contended `BEGIN IMMEDIATE` fails with `SQLITE_BUSY` at once instead of running SQLite's sleep-retry handler, and between attempts it awaits a `setTimeout` (5 ms doubling to 50 ms, jittered). There is no synchronous wait, busy-wait or retry loop without an await. The only synchronous work on the loop is one attempt: when busy, two PRAGMA calls, the failed `BEGIN`, a failed `ROLLBACK` and a catch; when it succeeds, the one-row write and its commit. Timed inside the attempts under CPU pressure on the dev box: 0.0 to 0.1 ms per busy attempt and about 4 ms for the write. The commit fsyncs (the test's connection keeps SQLite's default `synchronous` FULL), but the dev-host runners' dataset has `sync=disabled`, so an fsync there costs nothing.

## What the probe measured

The old probe was the wall-clock lag of a 25 ms `setInterval`. A late tick has two causes: the loop was held, or the loop sat idle in its poll with the timer due while its thread waited for a CPU. Only the first is the defect. The slot was short of CPU at the time: the same test's lock holder (a bare `node -e` that opens the database, takes the lock and writes a marker) took about 1.2 to 1.8 s from spawn to marker in CI (test 2,819 ms, less a wait between 0.9 and 1.5 s and the 100 ms tail), against about 85 ms on the dev box (test 1,685 ms). The control case took 4,251 ms in CI against 3,382 ms locally. The batch ran several vitest forks at once (102.6 s of test time in 54.8 s) on a two-CPU slot.

## The fix

Each gap between ticks is now counted as `performance.eventLoopUtilization(now, last).active`: the time the loop spent outside its poll. libuv counts the time from entering a blocking poll until the thread is back on a CPU as idle, so starvation while idle is idle. A busy-wait, an `Atomics.wait` and SQLite's `busy_timeout` keep the loop out of its poll, so all three count as held, though only the first burns CPU. That rules out `process.threadCpuUsage()` (used by the turn-path scan budget's ratio, 2026-10-15) for this file: it cannot see a sleep, and a sleep is the defect. The control case asserts its 800 ms floor with the same measure. The tick-count assertion (`> 20`) was dropped because it measured the runner's spare CPU; under extreme starvation it failed by itself (`expected 20 to be greater than 20`). `stop()` takes a final reading so a hold after the last tick still counts.

Not used: `/proc/thread-self/schedstat` (run-queue wait per thread) would separate a preempted thread from a held loop, but it reads `0 0 1` on the dev box's WSL kernel, where sched-info accounting is off, and does not exist off Linux.

## Evidence (dev box, 6 cores, under the test-runner lock)

Scratch scripts, not committed:

- bursty: three neighbours pinned to CPU 0 (`taskset -c 0`), each looping busy 300 to 900 ms (`timeout 0.NNN sh -c 'while :; do :; done'`) then idle 200 to 600 ms, with `taskset -c 0 nice -n 19 ./node_modules/.bin/vitest run --config vitest.unit.config.ts --maxWorkers=2 src/player-one-db/write-slot.test.ts -t "waits out"` from `runtime/`. About 32 s a run.
- quota: `systemd-run --user --scope --quiet -p CPUQuota=50% -p CPUQuotaPeriodSec=<period> -- bash -c '<N busy loops> & <vitest command>'`, so the scope uses up its quota and every thread in it is throttled for the rest of the period.

| Condition | Runs | Old wall-clock lag (ms) | Held time (ms) |
| --- | --- | --- | --- |
| quiet | 2 | 2, 3 | 9, 11 |
| bursty, 3 neighbours | 9 | 203 to 427, over 300 in 4 | 4 to 80 |
| quota 50%, 100 ms period, 2 loops | 6 | 54 to 75 | 4 to 93 |
| quota 50%, 1 s period, 1 loop | 9 | 429 to 677, all over 300 | 5 to 9 in six, 313, 384, 561 in three |

A scratch Node script with no test around it showed the same split: idle beside six constant loops on one core at nice 19, wall lag 143 to 845 ms with 0 to 4 ms held; an `Atomics.wait(700)` and a 700 ms spin both read 700 ms held.

The deliberate-blocking check, each a temporary edit of `write-slot.ts`, restored afterwards (`git status` clean for it):

| Mutant | Quiet | Bursty |
| --- | --- | --- |
| attempts keep the configured `busy_timeout` (the original defect) | fails, 1,500 ms held | fails, 1,597 ms held |
| a spin between attempts instead of the await | fails, 1,519 ms | fails, 1,653 ms |
| `Atomics.wait` between attempts instead of the await | fails, 1,535 ms | not run |

## What it does not cover

- A thread stopped in the middle of a callback counts as held. The 1 s quota period shows it: a throttle that catches the thread mid-callback lasts until the next period, so 313 to 561 ms landed inside holds in three runs of nine. Docker's `--cpus` uses a 100 ms period, which bounds such a stop to under 100 ms; the bursty neighbours never put more than 80 ms into a hold.
- A garbage collection inside the window counts as held. The window allocates almost nothing, so none was seen.
- The 300 ms bound is unchanged. Blocking implementations hold the loop for the whole remaining contention (about 1,500 ms), so the bound has a wide margin both ways.

## Follow-up: the sibling contended suites (done the same day, lane `lane/contended-probes`, b2c54838af)

The routing, chat-catalogue, domain-event and kept-ask-outcome suites (`runtime/src/agents/routing/store.contended.test.ts`, `runtime/src/chat-catalog/store.contended.test.ts`, `runtime/src/infra/domain-events/store.contended.test.ts`, `runtime/src/flowdown/runtime/pending-asks.contended.test.ts`) asserted wall-clock lag against `BLOCK_CEILING_MS = 400` and a tick-count floor. They now take `startLoopHoldProbe` and `holdWriteLockFromAnotherProcess` from `runtime/src/player-one-db/contended-write.test-helpers.ts`, as `write-slot.test.ts` does; the module's old `startLoopLagProbe` is gone, and the domain-events and pending-asks copies of the holder and probe with it. Ceilings unchanged, now on held time; tick assertions dropped; the probe reports the wall-clock lag beside the held time for the log only. Each CONTROL keeps its `HOLD_MS / 2` floor on the held measure. pending-asks has no control case.

Note the routing suite runs under `vitest.config.ts` (`src/agents/**` belongs to the base lane, `vitest.unit-paths.mjs`), the other three under `vitest.unit.config.ts`; `vitest.unit.config.ts` silently skips the routing file.

| Run | GREEN held (ms) | CONTROL held (ms) | Reported lag (ms) |
| --- | --- | --- | --- |
| quiet | 2 to 24 | 1,497 to 1,502 | 0 to 4 on GREEN |
| bursty, 3 neighbours, nice 19, 3 rounds | 1 to 272, all passed | 1,525 to 1,997 | 37 to 419 on GREEN |

One mutant per store, swapping the store module's `runSqliteWrite` import for a stand-in that runs the write at once on the connection's `busy_timeout` (scratch `mutate-stores.py`, restored afterwards): `routing.db` failed setSessionRoute, deleteSessionRoutingRows and maintainRoutingStoreAsync at 1,496 to 1,510 ms held; `1p.db` failed both recordExternalUserActivity cases at 1,498 ms and 4,001 ms (the 4 s holder); `orchestration.db` failed the domain-event append (1,503 ms) and the kept-outcome sweep (1,497 ms). Uncontended cases, the unavailable-store refusal and the nothing-to-drop sweep passed under every mutant.

The bursty runs' worst GREEN holds (272 ms on recordExternalUserActivity, 239 ms on setSessionRoute) are most likely the thread preempted mid-callback by a nice-0 neighbour waking up, against a 400 ms ceiling. That load is far harsher than a battery slot's share; if a GREEN case ever fails near the ceiling with a lag about equal to the hold, that is the mechanism to suspect.

Still on wall-clock measures: lag ceilings in `config/sessions/sessions-db-write-slot.test.ts`, the `sessions/session-project-change.*contended.test.ts` files, `gateway/transcript-warm.test.ts`, `gateway/system-entry-live-push-key.test.ts` and `sessions/transcript-seq-async-seed.test.ts`; ratios against a control in `sessions/session-manager-open.test.ts`, `agents/session-file-repair.test.ts` and `gateway/system-entry-append-block.test.ts`.

## Curation follow-up

Quick correction made: `dev-skills/testing-discipline/SKILL.md` gained the paragraph "A late tick is not a held loop: count the gap as the loop's active time." Obvious related nodes: `engram/events/2026/10/2026-10-15-turn-path-ratio-flake.md` (the threadCpuUsage measure, which this one complements), an internal note (slot sizing and storage), `engram/concepts/workflows/gateway-readiness-and-event-loop-safety.md`, an internal note (why `write-slot.ts` exists).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
