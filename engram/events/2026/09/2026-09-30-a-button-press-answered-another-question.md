> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A button press answered another question (lane/askroute, 2026-09-30)

Search terms: `inbound_claim`, `findSolePendingForChannelTarget`, `createConversationReplyAdapter`, `PressedMessageId`, `pressedMessageId`, `answerOperatorChoice`, `registerCoreInteractiveHandler`, `hasPluginInteractiveHandler`, `respond.acknowledge`, `answerCallbackQuery`, `operatorRequestClosedMark`, `opr:<requestId>:<index>`, Telegram `callback_query`, sole pending, button value, stale press.

## What happened

On the operator's instance two things were open in the operator's Telegram chat: an agent's email-triage message carrying its own inline buttons ("Mark read" with callback value `triage_yes`, sent with the message tool, so not an operator question at all), and a newer free-text `operator_ask` question with no buttons. A deploy restarted the gateway while that question was being asked; the asking agent lost its tool result. The operator pressed "Mark read". The free-text question was answered `triage_yes`, its Telegram message was settled as `✅ triage_yes`, and the asking agent received `triage_yes` as its answer. The operator's real answer, a native Reply to the question a minute later, arrived after the question had closed and was only relayed.

Log evidence (routing lines only): a `callback_query` update with a 10-byte payload, then 0.4 s later `[operator-channel/telegram] onInbound: sole-pending match request=<question>` and `observed reply for request=<question>`; later `native-reply reply request=<question>` and `passed a reply ... to its chat`.

## Root cause

Not the restart: questions, their deliveries and their choices are rows in the orchestration store, and `opr:` button values carry the request id, so both survive a restart.

The Telegram extension turns any callback it does not handle itself into a synthetic inbound message whose text is the callback data (`bot-handlers.runtime.ts`, the fall-through after the model and pagination handlers). Nothing on that inbound said it was a press. The operator channel's `inbound_claim` hook (`channels/operator/setup.ts`) recognised only its own `opr:` values as presses; `triage_yes` went to the conversation adapter (`adapters/conversation.ts`), which, with no native reply to match, fell back to `findSolePendingForChannelTarget`: exactly one question was pending in that conversation, so the button's value became its typed answer.

A second, latent case of the same class: a native Reply to a message that is not an operator delivery (the agent's own message, say) also fell through to sole pending and answered whichever question was open.

## Fix

- `MsgContext.PressedMessageId` (`auto-reply/templating.ts`): set only for a button press, the id of the pressed message. Telegram sets it on the synthetic press inbound; `hooks/message-hook-mappers.ts` carries it into the `inbound_claim` event as `metadata.pressedMessageId`.
- The operator channel never reads a press as a reply: a press whose value is not a choice skips the reply adapters and reaches the conversation as before. A native Reply to a message that is not one of ours no longer falls through to sole pending.
- Telegram choice presses go to a runtime-owned `opr` interactive handler (`registerCoreInteractiveHandler` in `plugins/interactive.ts`, a slot the loader's `clearPluginInteractiveHandlers` leaves alone and plugins cannot take; the core registrar's hand-built `api` has no `registerInteractiveHandler`, and the loader clears the plugin table on every activating build). It answers exactly the named question while pending. On a closed or unknown one it answers nothing and shows `✅ <answer>` or `⌛` as the callback-query notice (`operatorRequestClosedMark`, the same marks the settled message shows).
- Telegram answers a press exactly once. A press for a registered namespace waits for its handler, which may answer with `respond.acknowledge({ text })`; every other press is answered at once as before, and a `finally` guarantees an answer.
- A choice press is no longer recorded as answered from the chat it came from (`answeredFrom.sessionKey`): a press is not a turn there, so when the channel conversation's own agent asked, the answer is handed back to it. Before, a press after a restart (no inline wait left) never reached that asker.

## Gotchas

- `installPlayerOneRegistrations` builds its own `api` object without `registerInteractiveHandler`; calling it through `api` in `setupOperatorChannel` would throw at boot while every unit test with a richer fake passed.
- Discord and Slack (closed in the same lane, second commit): Discord's `dispatchDiscordComponentEvent` (`extensions/discord/src/monitor/agent-components.ts`) now sets `PressedMessageId` on every component event it dispatches as an inbound (a button whose callback data no handler took, a menu choice, a form submitted from a message), from the pressed message, with the interaction id standing in where Discord names none. Slack never makes a press an inbound: `interactions.block-actions.ts` turns an unhandled press, a reply button's value included, into a system event (`enqueueSystemEvent`), so it cannot reach `inbound_claim`; a test pins that.
- Found while checking Slack, not fixed: Slack's message-tool discovery lists `interactive` when interactive replies are on, so `operator_ask` choices and exec-approval Once/Always/No can go out as Slack buttons, but a press on one only becomes a system event: it answers neither the question nor the approval. It needs a runtime-owned Slack handler for `opr` and `exa` (the same core slot) once the Slack press context's conversation id is checked against the configured operator target.
- Discord `opr:`/`exa:` presses still reach the operator channel through the inbound path. Discord acknowledges every press with an ephemeral `✓` before dispatching it, so a press on a closed one gets that `✓` and nothing more; moving them to core Discord handlers needs the plugin context's `user:`/`channel:` conversation id reconciled with the configured target first.
- Exec approvals on Telegram (second commit): a runtime-owned `exa` handler takes the press, and `answerExecApprovalChoice({ answerPress })` gives a stale press its `⌛` as the callback notice instead of a message in the chat. Other channels keep the chat message.

## Verification

- Platform: `platform-tests/unit/operator-channel-hooks.test.ts` ("a button press answers only the question it names") and `operator-channel-telegram.test.ts`; all nine new cases fail with the old `setup.ts` and `conversation.ts`.
- Runtime: `hooks/message-hook-mappers.test.ts`, `extensions/telegram/src/bot.test.ts` (a namespace answers its own press with a notice, once), `bot.create-telegram-bot.test.ts` (`PressedMessageId` on a press only), `extensions/discord/src/monitor/monitor.test.ts` (button, menu and form events carry `PressedMessageId`), `extensions/slack/src/monitor/events/interactions.test.ts` (an unhandled reply-button press stays a system event), `infra/exec-approval-chat.test.ts` (a stale press answered through the press sends nothing to the chat).
- The platform hooks test also covers Telegram approval presses through the `exa` handler; the Discord and approval cases fail against the code before them.

## Corrections made during the work

Quick corrections made: `runtime/assets/skills/communication/SKILL.md` (reply resolution items 2 and 4), `docs/technical/subsystems/channels.md` (reply correlation paragraph). Obvious related nodes: `engram/concepts/projects/operator-channel.md` (Questions, settlement and reply windows), an internal note.

## Current retrieval

- [channel buttons and presses](../../../concepts/projects/channel-buttons-and-presses.md)
- [operator channel](../../../concepts/projects/operator-channel.md)
