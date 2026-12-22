---
date: 2026-11-17
kind: fix
tags: [arc, oc_subagents, kill, halt, endsSelf, label-takeover, position, teammate-move, arc-moved, system-entry, recordPassiveSystemEntry, steering]
topic: A kill ends the session it names even when idle, and a move no longer waits on the moved session's turn
---

# A kill ends what it names, and a move returns at once (2026-11-17)

Two bugs the replacement lane found (task an internal plan), each fixed in its own commit.

## Kill then replace

**Symptom:** `oc_subagents action=kill` on a worker that had finished its turn with nothing pending left it idle, not ended, so `teammate action=start` with its label was refused ("is idle, not stopped"), though the kill's result said to replace it by label.

**Why:** `killSubagentRun` (`agents/subagent-control.ts`) returns at once for a run that has `endedAt`, so it set no `abortedLastRun`, and the branch halt (`agents/session-branch-halt.ts` `haltSessionBranch`) halts a session only when it had something going (`session-pending-work.ts` `pendingReasons`): a session with nothing is "left". `holderHasEnded` (`agents/team-chat/label-holder.ts`) reads only `abortedLastRun`, a stopped status or `haltedAt`.

**Fix:** the halt takes `endsSelf` from a kill (`killControlledSubagentRun` and the operator's `killSubagentRunAdmin`, not kill all and not `stopSessionByKey`/`worker_cancel`): the session the kill names is halted whatever it had going, with the reason `idle` (`HaltReason` is `PendingReason | "idle"`). The take-over then reads it as ended through `haltedAt`, and its manager's message still lifts the halt (`liftsHalt`). Finished sessions below with nothing pending are still left (arc run 3's rule).

Found in review and fixed in the same commit:

- **A kill of a registry child whose run had ended but that a later message woke cut nothing**: the root kill used the registry record as given. It now resolves the session's own run first (`resolveKillTarget`, `resolveSessionOwnRun`), as the cascade below already did, so the live turn is cut.
- **A coding harness is never taken over** (`holderHasEnded` returns false for `acp`), so its kill result leaves the replace-by-label sentence out.
- The idle kill says `<label> had no turn running. Halted "<label>" (idle).` plus the replace sentence; the take-over's idle refusal names the kill as the way to replace.

Left as they are: `/subagents kill` (the operator's slash command) answers "already finished" for an ended run before reaching the kill, and the HTTP kill reports `killed: false` for an idle session it halted (`killed` means a turn was cut).

## Move may hang

**Symptom:** `teammate action=move` of a running session waited for as long as that session's turn ran.

**Why:** `followArcMove` (`agents/team-chat/teammate-move.ts`) awaited `appendSystemEntryInSessionLane` for the `arc-moved` notice, which queues in the moved session's lane behind its running turn. Moves run one at a time (`runArcMoveSerially`), so every move behind it waited too. The take-over's reports (`position-reports.ts`) already called it with `void`.

**Fix:** `tellMovedSession` sends the notice through `recordPassiveSystemEntry` (`agents/session-input/passive-entry.ts`), not awaited: it is steered into a running turn and read at its next model call, or, when the turn takes no steer (between model calls a run may be not streaming) or none runs, written in the lane for the next turn. A failed write is logged once (`evt=arc-moved-notice-failed`). `deliverPassiveSystemEntry` alone would not have shown a failed write: it answers "appended" for a write it only started.

## Gotchas

- **Test a never-returning lane write with a race, not a bare await**: the move test holds the mocked `appendSystemEntryInSessionLane` on a promise that never settles and races the move against a two-second timer, so the old code fails with a clear message rather than a vitest timeout that also wedges the module-level move queue for every later test in the file.
- **An active-run stand-in whose `steerMessage` returns the message counts as a steer that landed**: once the move steers, a test that only watched the lane append sees nothing. Record what `steerMessage` receives (`readSystemEntryType` gives the entry's type).
- **oxfmt sorts imports**: `config/sessions/session-store.js` before `config/sessions/store.js`, `sessions/session-subtree.js` before `sessions/system-entry-reader.js`. Get the fix from a runner (`oxfmt <files> && git diff`) and apply the patch locally; nothing formats on the dev box.

## Commits and the live check

`c67d732f96` (kill) and `770ea3bf61` (move), each with its targeted tests, tsgo, a fresh review and one check-landing over both (all four steps green on the build-host runner); on dev-host in its build `770ea3bf61` (2026-11-17, backup first under `deploy-dev-host`).

Live in the test project (`.local/arc-build/kill-move-live-drive.mjs`, state in `kill-move-live-state.json`):

- A worker that had answered "ready" and ended its turn was killed: `status: "done"`, `halted: [{ why: ["idle"] }]`, text "had no turn running. Halted ... (idle). To replace a killed session, ...". A start with its label was accepted with `replaced` naming it, the old row now `<label>~02a8fbcf`, and `tookOver.pins` 1.
- A worker inside a 75-second `exec sleep` was moved under another session: the tool call took 1.9 s (call to result in the manager's transcript), the turn 4.2 s, and the worker was still running when it returned. Its `arc-moved` entry, stamped at the move, sits after the exec result and before its next assistant message, which sent its result to the new manager by label.
