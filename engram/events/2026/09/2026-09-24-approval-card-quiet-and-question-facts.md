> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The approval card asks one small question and waits quietly (permission modes, lane C)

Lane C of an internal plan, branch `lane/pm-card`, 2026-09-24.

**The card.** `ui/src/components/chat/ExecApprovalCard.tsx` (cards.tsx only dispatches `exec-approval` to it). It asks "Can Nova use Python?" with the program's icon, answers Once, Always and No, and links "Change what Nova can run" to `/agents/<id>/advanced/permissions`, drawn with the agent's mode icon (lane D's `PermissionModeIcon`). A recursive forced delete is asked as "Can Nova delete build/?" with Once and No only. No countdown: "Expires soon" appears in the last minute only, and an answered card is one line ("Always: python3"). The question sentence has one owner, `describeExecApprovalQuestion` in `runtime/src/infra/exec-approval-reply.ts`; the UI copy in `ui/src/lib/execApprovalQuestion.ts` is pinned by `runtime/src/infra/exec-approval-question.ui-parity.test.ts`.

**Quiet.** `useExecApprovals` (`ui/src/gateway/execApprovals.ts`) returns `overdue`: pending cards that have waited `APPROVAL_QUIET_MS` (two minutes). The bell, its sound and the notifications panel read `overdue` only; younger cards are in their chat only. The hook arms one timer on the next deadline (quiet ends, expiry, end of the visible hour) instead of a one-second interval, so a card can wait its 30 minutes without re-rendering the tab every second.

**The 30-minute window.** Under a stored permission mode the gateway gate passes `timeoutMs: PERMISSION_APPROVAL_WINDOW_MS` to `exec.approval.request`. The gate's `exec.approval.waitDecision` RPC timeout had to grow with it (`decisionWaitTimeoutMs` in `bash-tools.exec-approval-request.ts`, from the registration's `expiresAtMs`): left at the old 5 min 10 s, the wait would have given up on a live card and read as a failure.

**What the gate tells the card.** `exec.approval.request` takes `programs` (each part of the line the allowlist did not let through, by name), `recursiveForceDelete` and `permissionMode`; the gateway derives `deleteTargets` (canon `recursiveForceDeleteTargets`) and puts all four on the requested and resolved entries and the broadcast. The follow-up entry now carries `decision`, so the rolled-up card still reads "Once: ..." after a reload.

**Gotchas.**
- The rendered command (`renderExecApprovalCommandText`) ends with ` [#<hash>]`. Strip it before reading anything out of the line, or the hash becomes a delete target (caught by `exec-approval.always-allow.test.ts`).
- A test that mocks `useGateway` as `() => ({ ... })` hands a component a new gateway on every render. Any effect keyed on `gateway` then loops (the panel's site-default read did, and the vitest run hung until killed). Mock it with one hoisted object, as the real context gives.

**Wording elsewhere.** Telegram's buttons are Once, Always and No on one row, with Always left out where `execApprovalAllowedDecisions` says it would not be kept; the message is the question, the command and "Or reply /approve <id> once, always or no". `/approve` accepts once, always and no (old spellings kept), and each reply says what the answer did. The forwarder's plain-text message for other channels uses the same question.

**Not built in this lane.** Parking a card from a run nobody can answer (job, helper, voice) in the agent's own chat, and a two-minute delay before Telegram approver DMs.

## Current retrieval

- [chat synthetic message cards](../../../concepts/projects/chat-synthetic-message-cards.md)
- [operator channel](../../../concepts/projects/operator-channel.md)
- [react memo props](../../../concepts/problems/react-memo-props.md)
