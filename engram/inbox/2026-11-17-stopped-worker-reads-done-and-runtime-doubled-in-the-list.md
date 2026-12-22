---
date: 2026-11-17
kind: gotcha
tags: [oc_subagents, run-lists, describeRunStatus, formatRunStatus, buildSpawnedSessionRunView, teammate-start, no-registry-run, endedReason, runtimeMs, accumulatedRuntimeMs, completeSubagentRun, halt, kill, roll-112]
topic: A worker stopped with oc_subagents kill read done in the run lists, for twice its runtime; the cause was the row view, not the registry
---

# A stopped worker read "done" with double the runtime (roll 112, check 5)

Follow-up to `2026-11-17-oc-spelling-of-renamed-tool-and-late-error-after-halt` (42d5e76fdb), which guarded a late `phase:error` and left a clean end open.

## What was seen

Two workers running `sleep 60`, started by `teammate start` and stopped with `oc_subagents kill` (16 s and 26 s in). Twenty-odd seconds later `sessions.list` read `killed` for both and `oc_subagents list` read `done`, with `runtimeMs` 62488 and 44954 against endedAt minus startedAt of 31244 and 22477. The list's `runtime` text printed "1m" for both: that is the list's formatter (`shared/subagents-format.ts` `formatDurationCompact`), which rounds to whole minutes with a floor of 1m, so a 31 s run reads "1m" even with the right number. Not changed.

## The cause (first guess was wrong)

The first reading blamed `completeSubagentRun` overwriting the kill's `endedReason` with `complete`. That is a real edge (below) but not what happened: a team-chat worker has **no registry run** (`listControlledSpawnedSessions` documents why: a reply is an explicit `teammate` send, so nothing arms a completion). Proof on dev-host: the two rows in `sessions.db` carry status `killed`, `abortedLastRun` 1, `runtimeMs` equal to endedAt minus startedAt, and neither key is in the registry. A registry run reading done would also have made `sessions.list` read done; it read killed.

`oc_subagents list` shows such a worker through `buildSpawnedSessionRunView` (`agents/subagent-control.ts`), a run-shaped view of the session row. It had two faults:

- It set no `endedReason`, so `formatRunStatus` (`auto-reply/reply/subagents-utils.ts`) fell through to its `?? "done"` whatever the row said. The view now sets `endedReason: SUBAGENT_ENDED_REASON_KILLED` when the row's `status` is `killed`, the verdict `sessions.list` already shows.
- It set `accumulatedRuntimeMs` to the row's `runtimeMs`, which is already the last run's whole span (`resolveRuntimeMs` in `gateway/session-lifecycle-state.ts`), and the list then added `endedAt - startedAt` again: exactly double, for every ended session, killed or not. The view now uses the row's `runtimeMs` only when the row has no `startedAt` to measure from.

## The registry edge, closed too

For a run the registry does hold, a kill followed by a clean lifecycle end from the run it cut (a cancelled command returns a result and the turn finishes) overwrote the kill's `endedReason` with `complete`, and the lists read done. `isHaltedRunsLateEnd` (`agents/subagent-registry.ts`, was `isHaltedRunsLateError`) now drops any completion after a recorded kill, with one exception: a clean completion whose own `endedAt` is earlier than the kill's finished first and its end was only processed after, so it keeps its recovery and announce and reads done. An error always loses to the kill, as 42d5e76fdb set. An end with no time of its own is taken as the cut. A completion that came before the kill needs no rule: the kill finds the run ended and marks nothing.

`waitForSubagentCompletion` (the `agent.wait` path, which reads a cut run's cancelled command as "ok") used to write the wait's `endedAt` and outcome onto the entry before judging the completion, which erased the kill's time and defeated the comparison (the independent review found it). It now hands the time to `completeSubagentRun` and writes nothing first.

## Tests

- `subagent-registry.steer-restart.test.ts`: kill then clean end reads stopped (and no announce); a clean end before the kill reads done; a real completion reads done; the existing late-error test still reads stopped and failed; the old "recovers announce" test now passes an `endedAt` before the kill.
- `subagent-control.test.ts`: a row with status `killed` lists as stopped, a `done` row as done, and both report `runtimeMs` = endedAt minus startedAt. A fourth registry test pins the `agent.wait` "ok" path: the kill's record and `endedAt` survive and nothing is announced. Tests that await a flush before the kill run under `withPendingAgentWait` (now takes an optional settle hook), because the default `agent.wait` mock ends every run at the first flush.

## Not covered

- The session row itself still reads a clean end after a halt as `done` when the end carries no abort flag (`resolveTerminalStatus` gives a halt-cut run `killed` only for an error). Every kill path aborts through the gateway stop, whose end reads `killed`, so no case is known; closing it would be the same rule in the row derivation.
- A view reads the row's last verdict: a killed session woken again reads running, then whatever its next run ends as.

## Live check (dev-host, after a roll)

Kill a `sleep 60` teammate worker, wait 25 s: `oc_subagents list` prints it `stopped`, `sessions.list` reads `killed`, and the list's `runtimeMs` is the real span: compare it with endedAt minus startedAt in the worker's `sessions.db` row (the `runtime` text is whole minutes, so read `runtimeMs`).
