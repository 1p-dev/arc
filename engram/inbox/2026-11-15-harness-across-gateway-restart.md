---
date: 2026-11-15
kind: bug
tags: [arc, harness, acp, acpx, claude-code, gateway-restart, active-runs, session-input, resume, lock, trash, system-entry, ui, notice-card, boot]
topic: a coding harness across a gateway restart - the boot waits for the ACP backend, the resume keeps the Claude Code session, the notices tell the truth, a trashed chat gives up its locks
---

# A coding harness across a gateway restart (2026-11-15)

Fix lane for 4.0.31 after roll 55 on dev-host (`.local/arc-build/test-dev-host-59.md`, check 5): a gateway restart during a Claude Code harness's turn left the harness `failed`, its chat drew the resume as the operator's message and the failure as a model error, its manager was not told, and its next message started a fresh Claude Code session with no task.

## Causes, with where

- **Boot order.** `recoverInterruptedRuns` and `sessionInputService.start()` (`runtime/src/gateway/server.impl.ts`) run before `startGatewaySidecars`, where plugin services start; acpx registers its backend in its service's `start` (`runtime/extensions/acpx/src/service.ts`) and is ready only after `ensureAcpx` and a probe. On dev-host the resume ran at 10:11:02.856, acpx registered at 10:11:04.291 and was ready at 10:11:05.333. `requireAcpRuntimeBackend` (`runtime/src/acp/runtime/registry.ts:84`) threw "not configured", and a restart's continuation is consume-on-claim, so nothing retried it.
- **The lost session.** The id the runtime stores for a harness comes from acpx's `sessions ensure` before the first prompt; Claude Code never writes a session that has had no prompt, so acpx's first `prompt` fails to resume that id, starts another session and records the new id on its record (record `434afff5` named ACP session `d0870e1f` on dev-host). Only the post-turn status reconcile tells the runtime, and a restart in the first turn cuts it off. At boot the identity reconcile (`reconcilePendingSessionIdentities`) resumed the stored, phantom id with `sessions new --resume-session`, which closed the good record first, failed, and fell back to a fresh session (`ac6ce20e`/`547db479`). The fallback was logged only at verbose. Every Claude Code harness pays the phantom resume on its first prompt; that is acpx's, not fixed here.
- **The operator's row.** The `agent` method's failure path (`gateway/server-methods/agent.ts`, `persistChatRequestFailureInSessionLane`) wrote the failed turn's message as a user row even for a typed system-entry turn, so the restart notice's text read as the operator's. The same row also made the session-input queue's delivery proof count any failed system turn as delivered.
- **The model card.** The failure was classified as a generic `api-error`, which the UI's `ErrorBubbleCard` draws with Switch model chips.
- **The silent manager.** A harness started under a manager gets the spawn's parent relay (`agents/acp-spawn-parent-stream.ts`), which lives in the gateway process; the resumed turn had none.
- **The "different session" lock.** Locks are keyed by the chat's session key, which a new harness session keeps; the board just never said which claims were the caller's.
- **The trashed lock.** Nothing released a trashed chat's locks; the time-out's notice later tried three times to run a turn in it.
- **The background sleep.** acpx's queue owner ends the harness process about 0.1 s after each turn (`queueOwnerTtlSeconds` default), so a backgrounded command dies with the turn and Claude Code's completion notice can never arrive. Player One has no hook to deliver it; the answer is words.

## What changed

- `runtime/src/acp/runtime/backend-startup.ts`: a boot window the gateway holds from before the recovery until plugin services have started. A turn (or a start) that meets `ACP_BACKEND_MISSING` waits while services start; one that meets `ACP_BACKEND_UNAVAILABLE` waits until the window ends; at most 120 s from the boot, polling every 250 ms, ended by the turn's own abort signal. Status, cancel and close never wait. `evt=acp-backend-startup-wait outcome=ready|gave-up waitedMs=`. Ordinary agent runs never reach it.
- acpx `ensureSession` with a resume id first reads `status --session <name>` and resumes the record's own session id with `sessions new --resume-session`; the stored id only when acpx has no record. The first cut kept the record and left the resume to `prompt`; the review showed that hides a failed resume (acpx then starts afresh silently, with no host rules), so the resume stays explicit. A fallback to a fresh session logs `evt=acp-resume-failed` at warn.
- A failed system-entry turn whose message is the entry's own text writes no user row (an operator's message that rides an entry, as a long audio transcript's does, still does). Failed non-consume-on-claim system inputs are therefore retried by the queue and end with its dead-letter notice; the retries meet the `agent` method's idempotency cache and fail fast.
- A restart's resume that fails, and was not stopped, is recorded as `gateway-restart` with `resumeFailed`, `resumeRunId` and `rawError` (`gateway/gateway-restart-resume-failed.ts`); in a harness's chat always, elsewhere when the failure has no card of its own (`api-error`). The UI draws it "resuming this response failed", the reason, and a Retry that sends "continue".
- `agents/acp-restart-relay.ts`: a restart's resume of a harness with a starter gets the parent relay again, naming the harness by its label; the failure line says the chat and work are kept and a message carries it on. Disposed when the turn is cancelled or skipped as halted.
- The `lock` board marks the caller's own claims `yours: true`.
- `trash/chat-trash-locks.ts` after `trash.move`: the moved chats leave all their queues first, then release what they hold (one at a time would grant the lock to a trashed chat behind and wake it). `evt=trash-locks-released count=`.
- The managed harness's first-prompt brief (`harnessManagerBrief`) and the `coders.md` starter in `arc-coding` say a harness's turn is its whole run: wait for a long command inside the turn.

## Not done

- No context restore for a harness that really does get a fresh session (acpx has no record, or Claude Code's own session file is gone). The fresh session gets the host rules and the manager brief again, but not its task or the last turns; the restart notice tells it to inspect the conversation, which it does not have.
- The restart relay reports any resumed harness turn to its starter, including one the operator had started.
- A manager-less harness gets no brief line about background commands.

## Gotchas

- `harnessManagerBrief` is spliced into tests through the function itself, so changing its words needs no test edit.
- The acpx mock's `status` answered with ids even for `no-session`; it now answers as acpx does (no ids), which the resume tests rely on.
- `persistChatRequestFailure` refuses an `agent:<x>:acp:` key the test's config does not authorise, so its tests use `agent:main:aa:` keys.
