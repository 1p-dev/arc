> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Approval buttons in the operator's own chat (2026-09-27)

Lane `{approvals}` for `{a80}`, branch `lane/tg-approval-buttons` from `50542317` (v0.3.266). The operator decided: approval buttons on Telegram. Plan: an internal plan.

## What it does

- An exec approval raised by a turn the operator started on a channel goes into that same chat with Once, Always and No, by default, with no `execApprovals` config. Any channel whose message-tool discovery offers `buttons` or `interactive` qualifies: Telegram, Discord, Slack, the dev fake channel.
- Owner of the module: `runtime/src/infra/exec-approval-chat.ts` (present, settle, the button value `exa:<decision>:<id>`, the marks, the no-words line). The gateway installs its host in `server.impl.ts` (`configureExecApprovalChat`): send through `deliverOutboundPayloads` (skipQueue), edit through the channel's `edit` message action (the same function the operator bridge now uses), answer through `resolveExecApprovalAsChatButton` in `server-plugins.ts` (in-process `exec.approval.resolve` with an approvals-scoped backend client named after the channel).
- The turn's owner verdict reaches the request as `turnSourceOwner` (pi-tools `senderIsOwner` -> exec defaults -> gateway and node hosts -> `exec.approval.request` params -> the record).
- A press arrives as an inbound whose text is the button's value, claimed first in the operator channel's `inbound_claim` hook (`channels/operator/setup.ts`). It counts only from the operator on that channel: `infra/exec-approval-chat-approver.ts` = their address in `operator.json` (chat_id/user_id, account-matched) or the owner by identity per `resolveCommandAuthorization` (commands.ownerAllowFrom, the paired owner from allowFrom). Anyone else's press is claimed and ignored.
- Settling: `exec.approval.resolve` calls `settleExecApprovalInChat`, and the module's own timer marks expiry. The edit keeps the question, drops the buttons, and appends a mark: ✅ once, ✅ ∞ always, ⛔ no, ⌛ expired.
- Presenting counts as a route in `exec.approval.request` (`forwarded`), so the request waits with no approval client connected. The pending tool result carries `presentedInChat`, and the subscriber then sends nothing to the chat and suppresses the agent's narration. The forwarder skips the session target.
- A chat that gets no buttons (a non-owner, a channel without buttons, `enabled: false`) reads `🔐 ⏳ → Player One` (`EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE` in `exec-approval-reply.ts`) for every unavailable reason. The English "enable Discord or Telegram exec approvals" replies are gone. The agent gets `QUIET_APPROVAL_PENDING_TEXT` under a mode, or a short English line for itself (no-route says the command did not run).
- Explicit `channels.<ch>(.accounts.<acc>).execApprovals.enabled` still decides: `false` turns buttons off; `true` hands the channel to its legacy approval client (Telegram/Discord handler, approver list).
- `/approve` on Telegram with no explicit config: the owner may, nobody else.

## Gotchas

- The question and the button labels are the web card's English words (`describeExecApprovalRequestQuestion`, `EXEC_APPROVAL_ANSWER_LABELS`); only the new marks and the waiting line are language-neutral.
- Telegram button taps use the generic callback path (not `APPROVE_CALLBACK_DATA_RE`), so the inline-buttons scope applies (default `allowlist`).
- Platform tests take the runtime's oxfmt differently: do not run runtime `oxfmt` over `platform-tests/` files (it reformatted 50 unrelated lines of `operator-channel-hooks.test.ts`).

## Verification

- 12 mutations bit (`.local/orchestration/2026-09-20-a2a-sharing/lanes/approvals-tg-mutations.py` on the dev box). Tests: `infra/exec-approval-chat.test.ts`, `infra/exec-approval-chat-approver.test.ts`, `gateway/server-methods/exec-approval.owner-chat.test.ts`, `agents/bash-tools.exec-approval-chat.test.ts`, additions to the reply, subscriber, approval-id, commands and operator hook tests.
- Not verified live by the lane; {a80} tests on dev-host with the fake channel and the operator's Telegram.

## Current retrieval

- [operator channel](../../../concepts/projects/operator-channel.md)
- [chat synthetic message cards](../../../concepts/projects/chat-synthetic-message-cards.md)
