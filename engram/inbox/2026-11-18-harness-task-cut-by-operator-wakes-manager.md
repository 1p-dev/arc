# A harness's task the operator cuts short wakes the manager that gave it (fix lane, 2026-11-18)

Follow-up to `2026-11-17-cut-harness-turn-no-completion-and-search-image-fallback.md` (its "known gap"). Frank, 18 Nov: "yes (via interrupt centralized helper) - it should cause a turn".

## What it does

- **The end names the cutter.** Beside `cutShort`, a harness turn's lifecycle `end` carries `cutBy: { by, why }` (`TURN_CUT_LIFECYCLE_FIELD`, `turnCutOf` in `infra/agent-events.ts`). `by` is `"operator"` or a session key; `why` is `stop` or `new-message`. `commands/agent.ts` sets it: `stop` when the turn's own signal (`opts.abortSignal`, aborted by `chat.abort`) carries an operator reason (`isOperatorStopAbortReason`); `new-message` when the ACP manager reports `supersededBy`. A cut by the manager's halt (`manager_stop`), the Trash's `endSessionWork`, a reset or the gateway names nobody.
- **Who sent the newer prompt.** `AcpRunTurnInput.sentBy` (`"operator"` for `external_user` provenance, else `resolveTurnSenderSession`); `cancelTurnForNewPrompt` records it on the cut turn's `cancelState.supersededBy`, and `onTurnSettled` reports it. First cut wins: a turn already aborted is not cut again.
- **The telling is the session-end notice.** `lifecycleEndOf` reads a `cutBy` end as `{ outcome: "stopped", stoppedBy, cut }`, so it reaches `noticeGatewaySessionEnd` through `persistGatewaySessionLifecycleEvent` like every other end. Told once per run (`session-end:<session>:<runId>`), to the lead only when the lead started the cut turn (else `another-sessions-turn`; an operator's own turn is `an-outside-turn`), never to a lead that cut it (`lead-stopped-it`). An operator cut wakes the lead through the session-input queue with `steerMode: "interrupt"`, as the relay's completion would have; another session's cut is a line. The text says who and how and never "completed".

## Gotchas (each a review finding)

- **The Trash stops before it moves.** `ui/src/lib/chat-trash.ts` (and `oc_sessions_delete`'s permanent mode) call `chat.abort` with `user_stop` on every chat, then `trash.move`. So a trashed harness's cut first reads as the operator's stop. The notice waits `CUT_SETTLE_MS` (10 s), then skips when the chat was moved since the cut: `noteSessionClosed` is stamped by `noticeSessionsClosed` before it awaits anything (a permanent delete can purge the `trash_index` row within the wait), or its Trash row is there. A Trash cut stays the closed line, which wakes nobody: a harness in the Trash takes no turn, so there is nothing to send it on with.
- **Stamp at the cut, not after the wait.** `noteEndSettled` for a cut uses the time of the call, and a cut marks no `noteManagerTold`. Stamped after the wait, both covered the newer message's turn (its `startedAt` is before the cut turn's end): its death went untold, and the heartbeat's `endSettledSince` would have skipped it.

## Left as it was

- A cut turn that then fails (acpx exits non-zero after the cancel) still emits `error`: the relay says "run failed" and the end notice does not tell `died` as well (as on 17 Nov).
- `auto-reply/reply/dispatch-acp.ts` (a harness bound to a channel thread) passes no `sentBy`, so a message there cuts the task with no notice.
- A teammate's turn the operator cuts tells nobody; its reply relay is disposed on a cut.
- A move to the Trash more than 10 s after its Stop (a very large tree on a slow link) wakes the lead with a stop, then sends the closed line (same rollup key).

## Tests

`agents/session-end-notice.test.ts` ("a harness's task is cut short by someone else"), `gateway/session-end-notices.test.ts` ("whose task someone else cut short"), `journal/lifecycle-events.test.ts`, `acp/control-plane/manager.test.ts` (cancel and send reports `by=operator`), `commands/agent.acp.test.ts` ("names who cut the turn on its end", "tells the control plane who a prompt is from").
