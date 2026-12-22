---
date: 2026-11-17
kind: decision
tags: [arc, label-takeover, position, replacement, teammate-start, todos, pins, locks, timers, wakes, haltedWakes, reportsTo, cross-agent, system-entry, position-taken-over]
topic: A replacement by label takes over what its position's last holder held, across agents too, and says so
---

# A replacement takes over what the position's last holder held (2026-11-17, task `arc-a-replacement-takes-over-what-the-position-held`)

Test 3 of the Arc protocol replaced a manager cold. The replacement lost the old manager's five workers (not in its tree), its seven todo items (one a question waiting on the operator) and its deadline (the halt removed the wake). Frank's answers: todos move, pins are inherited (the start's own win), locks are released, a dead holder with workers running can be replaced and its workers come under the new one, and a replacement may be another agent.

A replacement IS the existing take-over by label (`planLabelTakeover` in `agents/team-chat/label-takeover.ts`, `claimLabelFromHolder` now in `agents/team-chat/label-claim.ts`), then `settlePositionTakeOver` (`agents/team-chat/position-takeover.ts`) after the claim. Nothing after the claim may throw out of the start: undoing it then leaves the position empty.

- **Todos** move in the claim's own store write (`takeOpenTodos`, `sessions/todos.ts`), so racing starts move them once. `isOpenTodo` is now the one rule for "open" (the prompt's todo count uses it).
- **Pins** are copied before the claim, after the start's own hand-over, one at a time through `pinInherited` (`agents/pins/pins-service.ts`), each as its pinner's and from when it was pinned; only new ones are counted; one that fails is named; never refuses the start.
- **Locks**: `releaseLocksOfSessions` (`locks/service.ts`) leaves every wait before releasing any hold, matching keys case-insensitively; the Trash uses it too. A failed release part way now still sends the grants it owes (`afterLockChange` in a `finally`).
- **Wakes**: a halt keeps each wake it removes on the row as `haltedWakes` (`agents/session-wakes.ts` `haltedWakeOf`), only what `cron.remove` says it removed and only enabled ones; lifting the halt clears it. The claim takes it off the row. The gateway (`gateway/session-wake-jobs.ts`, through the stopper seam's `takeOverWakes`) sets again those still to come, lists one-shots whose own `schedule.at` passed (a retry backoff does not count), and moves the live wakes of a holder that ended unhalted. A wake's target and agent change only where they named the old holder: a manager's wake for one of its workers keeps reaching the worker. `createdBy` jobs are never wakes.
- **Halt in progress**: `isSessionBeingHalted` (`agents/session-branch-halt.ts`) marks a halt's sessions until it finishes; the plan and the claim refuse meanwhile, or the record would land on the old row after the label moved.
- **Across agents**: with no session of the named agent holding the label, `holderInAnotherStore` finds the one ended holder below the caller in another store; the claim nests the holder's store lock outside the new one's, writes the new row first, re-checks the holder inside the second lock, and runs cross-store claims one at a time so no two take the same locks in opposite order.
- **Reports** (`agents/team-chat/position-reports.ts`): each row whose `leadKeyOf` is the old holder is moved by `writeArcMove` and `followArcMove` in `runArcMoveSerially`; the branch-live refusal is gone. Kept refusals: a new holder below the report (loop), another project, a sandboxed or a2a new holder.
- **Loud**: the result has `tookOver` (todos, pins, timers, reports), `notMoved`, `locksReleased`, `lockWaitsLeft`, `timersPassed`; one `position-taken-over` entry (runtime-written only, memory `omit`) is written before the first message through `appendSystemEntryMakingTranscript` (`gateway/system-entry.ts`), which makes a new session's transcript header-first; the model-fit refusal uses the same writer now.

Gotchas found on the way:

- **`followArcMove` awaits its `arc-moved` notice, which queues behind the moved session's running turn** (`appendSystemEntryInSessionLane`). Awaited inside the move queue, a take-over of a holder with running workers would hold the queue and the start until each worker's turn ended. The take-over sends it without waiting. `teammate action=move` itself still awaits it: a move of a running session blocks the mover's tool call until that turn ends.
- **A rebase onto main can drop an import your code still uses**: main removed `formatErrorMessage` from `runtime-thread.ts` when its last use went, and the settle catch then threw inside the catch, failing the start. Only tsgo or the one test that reached that catch saw it.
- **The teammate tool's description is at its 4,900-character budget** (`teammate-tool.test.ts`); new behaviour goes in the result and the skills, not the description.
- **`updateSessionStoreKeys` writes rows one at a time in the map's order**: delete and re-add the holder's key so the new row is written first, and a failure in between is undone by the start's rollback.
- **Gateway tests run only under `vitest.gateway.config.ts`**: `pnpm test -- src/gateway/...` silently skips them.

Later the same day (`0a785640dc`, from protocol test 5b and the queue lane):

- **An ended holder outside the caller's tree gives the label up** (`agents/team-chat/label-outside-tree.ts`, plan mode `release`): it keeps `<label> (ended <date> ~<id>)`, nothing else passes, and the start says `labelReleased`. Only for a holder in the new session's own store, in the caller's project and allowed by its session visibility (`mayReachOutside`, closed unless the start opens it); a live one, or one above the caller, refuses naming itself (`heldBy`); one the caller may not reach names nobody. A refused start no longer returns the new session's key, which was never kept.
- **`queued` is live**: a turn waiting in a lane to start (`isSessionRunQueued`) counts as running in the take-over (`holderRunLive`, `label-holder.ts`), the branch stop's sweep (`isLiveTreeState`), the stop's run view, the compact session list and the session-end notice.
- **Gotcha: a kill of a session that has finished its turn and has nothing pending does not halt or stop it**, so it stays idle and a replacement by its label is refused ("idle, not stopped"). The live check needed a pending timer on the lead before the kill. The kill result's replace-by-label hint reads as if the replacement would work.
- **Live on dev-host (`0a785640dc`)**: todos, timer, label and the entry (`replace-live-drive.mjs`), the release (`release-live-drive.mjs`), and a lead's helper re-pointed with one notice (`reports-live-drive.mjs`), all in `.local/arc-build/`. Not yet live: a replacement of another agent.
