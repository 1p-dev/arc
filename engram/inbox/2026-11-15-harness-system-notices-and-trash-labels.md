---
date: 2026-11-15
kind: decision
tags: [arc, harness, acp, system-entry, lock, lock-wait, timer, halt, trash, label, session-input, skipTurn]
topic: a coding harness takes typed system entries as its prompt (so its lock has wait and is told of a time-out), and a chat moved to the Trash gives up its label
---

# Harness system notices, and labels freed by the Trash (2026-11-15)

Arc lane for an internal plan, after roll 51.

## A harness takes a typed system entry as its prompt

- **Before:** the `agent` command's ACP branch (`runtime/src/commands/agent.ts`) refused every `inputSystemEntry` with the live-voice error, so nothing delivered through `deliverSystemSessionInput` reached a harness: no lock grant or time-out, no timer, no restart notice. The harness MCP's `lock` had no `wait`, and the lock sweeper dropped notices owed to an ACP session (`reason=harness`).
- **Now:** a work-bearing entry is the harness's prompt, as plain text under `[System notice from Player One (<type>). Not the operator, and not your manager.]` (`runtime/src/acp/harness-system-notice.ts`), and is written to the chat as the system row it is (`buildSystemEntryMessage`), keyed by its own idempotency key so the session-input queue's delivery proof finds it.
- **Rules, each with its reason:**
  - Only an entry an ordinary agent would run with its tools (`resolveSystemEntryToolDisable` says not tool-free): a harness runs every turn with all its own tools and cannot be given a tool-free turn, so a passive notice (`system-notice`, `scheduled-task-alert`, ...) is refused. Review finding.
  - ACP mode `steer`, not `prompt`: a notice waits for a running turn instead of cutting it (cancel-and-send stays for people and managers). Known edge: an operator prompt that arrives while a notice waits cancels only the old turn and then waits for the notice's turn.
  - The row is written at the harness's first event, or at settle when the turn did not fail, not when the turn takes the session. Otherwise a turn that failed before the harness had the prompt left a row, the queue's `hasPersisted` found it, and the notice (a lock grant, say) was lost. Review finding.
  - A halted harness takes no notice: an embedded agent reads the `manager-stop` entry in its history, a harness never sees it, so a grant or a timer would set it working again. The ACP control plane gained `AcpRunTurnInput.skipTurn`, asked when a turn takes the session (a notice may have waited behind the very turn the halt cut); `evt=harness-notice-skipped reason=halted`. The halt lifts on the manager's next message as before. Review finding.
  - Live voice (`mode-change`, or `data.surface: "voice"`) is still refused with the same message.
- **What it unlocks:** the harness MCP `lock` has `wait` (and `wait_minutes`; `on_expire` and `claim_id` stay out), the sweeper's harness drop is gone, so a harness is told of a grant, a time-out, a broken lock and a wait that ran out. A timer reaches a harness when something targets its session: a `sessionInput` cron job with `sessionTarget: "session:<harness key>"` (the `timer` tool only targets its own chat, and a harness has no timer tool). A gateway restart that cut a harness's turn now resumes it with the restart notice, as for any session, where before the recovery delivery failed three times and dead-lettered.

## A chat moved to the Trash gives up its label

- **Before:** labels are unique per agent store and the Trash keeps the session row, so a trashed harness kept `lc-harness` and the next start under it was refused with a bare `label already in use` (roll 51).
- **Now** (`runtime/src/trash/chat-trash-label.ts`): after `trash.move` commits, each moved chat that has a label keeps `<label>~<short id>` (`movedLabel`, moved to `sessions/session-label.ts` and shared with label takeover) and its own label as `SessionEntry.trashedLabel`. After `trash.restore` or `session_index.restore`, it takes the label back when no other chat holds it, and keeps the suffix when one does. Both run under the store lock, read first so an unlabelled chat takes no write, and are best effort (a failure leaves the label where it was, never fails the move or the restore). The Trash proof does not read labels, so restore never depends on this.
- A chat trashed before this keeps its label: `acp-spawn`'s pre-check and `sessions.patch` now add "A chat in the Trash holds it: delete that chat from the Trash, or restore it and rename it, or choose another label." when only trashed chats hold it (`trashedLabelHolderNote`). Roll 50's `lc-harness` on dev-host is such a chat.

## Gotchas

- `check-landing` runs the formatter (as `check:boundaries`' `format:check`), lint and the changed tests; tsgo and `plugin-graph-budget.test.ts` are separate. With no `node_modules` in a fresh worktree, format on a runner (`pnpm exec oxfmt <files>; git diff`) and `git apply` the diff locally.
- A test line `(mock.calls[0]?.[0] as T).text` fails oxlint's `no-unsafe-optional-chaining` (an error, not a warning).
- The harness MCP route test (`http-route.harness-session.test.ts`) pins the lock's action enum; it is not in a narrow `vitest related` set for `session-arc.ts`, check-landing found it.
