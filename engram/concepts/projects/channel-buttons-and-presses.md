---
created: 2026-10-19
updated: 2026-10-19
---
# Channel buttons: operator questions and exec approvals pressed on Telegram, Slack, Discord and Teams

A button press answers exactly the question or approval its value names, or it answers nothing. A press is never a reply, and it never falls through to "the sole pending question". The values are `opr:<requestId>:<index>` for an `operator_ask` choice and `exa:<decision>:<approvalId>` for an exec approval (Once, Always, No). Product behaviour of the questions and approvals themselves is in [[operator-channel]]; the approval presentation is in `runtime/src/infra/exec-approval-chat.ts`.

## The rule and why it exists

A Telegram `callback_query` the extension does not handle itself becomes a synthetic inbound message whose text is the callback data. Before 2026-09-30 nothing on that inbound said it was a press, so a button on an unrelated message (an agent's own "Mark read" button) reached the conversation adapter, which fell back to `findSolePendingForChannelTarget` and answered the one open question with the button's value. A native Reply to a message that was not an operator delivery fell through the same way. Both are closed:

- `MsgContext.PressedMessageId` (`runtime/src/auto-reply/templating.ts`) is set only for a press, to the id of the pressed message. `hooks/message-hook-mappers.ts` carries it into the `inbound_claim` event as `metadata.pressedMessageId`.
- The operator channel (`channels/operator/setup.ts`, the `inbound_claim` hook) never reads a press as a reply. A press whose value is not a choice skips the reply adapters and reaches the conversation as before. A native Reply to a message that is not one of the channel's deliveries no longer falls through to sole pending.
- Restarts are not the cause and not a problem: questions, deliveries and choices are rows in the orchestration store, and `opr:` values carry the request id.

## Two routes from a press to the answer

1. **Runtime-owned interactive handler** (Telegram, Slack, Discord). `registerCoreInteractiveHandler` in `runtime/src/plugins/interactive.ts` is a slot the plugin loader's `clearPluginInteractiveHandlers` leaves alone and plugins cannot take. `setup.ts` registers an `opr` and an `exa` handler per channel. Each is thin: it builds a `ChoicePress` (`telegramPress`, `slackPress`, `discordPress`) and calls the shared `pressOperatorChoice` or `pressExecApprovalChoice`, which use the exact-target `answerOperatorChoice` and `answerExecApprovalChoice`. A press for a closed or unknown question answers nothing and shows `✅ <answer>` or `⌛` (`operatorRequestClosedMark`, the marks the settled message shows) as the channel's private notice. A press is not recorded as answered from the chat it came from (`answeredFrom.sessionKey`): a press is not a turn there, so when the channel conversation's own agent asked, the answer is handed back to it.
2. **Inbound with `PressedMessageId`** (Teams, and any Discord press no handler took). The press arrives as an inbound whose text is the button's value, and `inbound_claim` answers `opr:` and `exa:` through the same `answerOperatorChoice` and `answerExecApprovalChoice`, with the same checks. Discord sets `PressedMessageId` on every component event it dispatches as an inbound (a button, a menu choice, a submitted form), with the interaction id standing in where Discord names no message. Slack never makes a press an inbound: `interactions.block-actions.ts` turns an unhandled press into a system event, so it cannot reach `inbound_claim` (a test pins that).

`installPlayerOneRegistrations` builds its own stub `api` without `registerInteractiveHandler`. Register through the core registrar; calling it through `api` in `setupOperatorChannel` throws at boot while every unit test with a richer fake passes.

Telegram answers a press exactly once. A press for a registered namespace waits for its handler, which may answer with `respond.acknowledge({ text })`; every other press is answered at once, and a `finally` guarantees an answer. `answerExecApprovalChoice({ answerPress })` gives a stale exec-approval press its `⌛` as the callback notice instead of a chat message; other channels keep the chat message.

## Whose press counts

A press counts only from the configured operator target's conversation, named the way that channel's inbound messages name it.

- **Slack.** A direct message (a `D` channel id, the invariant in `extensions/slack/src/monitor/channel-type.ts`) is named by its user, anything else by its channel id (`message-handler/prepare.ts`). The operator's Slack address is a `user_id`, so only that user's presses in their own DM count. Another user, another DM or the operator in a shared channel is refused. Exec approvals keep their own sender check (`isOperatorSender`).
- **Discord.** The operator field is a `user_id`, sent bare. `normalizeDiscordOutboundTarget` turns a bare numeric id into `channel:<id>`, so `operatorTargetAddress(channel, target)` in `channels/operator/registry.ts` owns the address a target is reached at (a bare-digit Discord `user_id` becomes `user:<id>`). The sender, the delivery record's fallback and `isConfiguredOperatorChannelTarget` use it. The operator's DM arrives as conversation `user:<id>` (`deriveConversationId` in `hooks/message-hook-mappers.ts`). Slack and LINE keep the bare address: Slack's inbound DM is the bare `U…` id, and LINE does not read `user:`.
- **Telegram.** The account-matched operator address or the authorised owner.

## Getting buttons onto the channel

A payload with `interactive` or channel-data blocks is drawn only if the channel plugin's outbound has `sendPayload` (the adapter `deliverOutboundPayloads` loads through `entry.plugin.outbound`). Without it the payload goes out as its text alone and the buttons never appear. This was the case for both Slack and Discord: a second `*Outbound` adapter that drew blocks existed but only tests reached it. Each channel now has one renderer, used by the plugin's `sendPayload`, the standalone adapter and the message tool's send: `extensions/slack/src/payload-send.ts` (`sendSlackPayload`, `resolveSlackPayloadBlocks`) and `extensions/discord/src/payload-send.ts` (`sendDiscordPayload`, `resolveDiscordPayloadComponents`).

- Slack does not render a message's top-level `text` once it has `blocks`, so `withVisibleText` (`extensions/slack/src/outbound-adapter.ts`) leads interactive blocks with the text as a section (markdown converted to mrkdwn) unless the content has its own text block or the sender gave blocks of its own.
- Every Discord message with buttons is components v2 (a Container). v2 messages take no `content`: carbon's `serializePayload` throws and Discord refuses it. The text goes above the buttons as a text display, the first media with the components, further media as messages of their own; a payload with nothing to draw returns null and the caller sends text and media.
- Teams declares `cards`, `interactive` and `buttons`; `sendPayload` renders an Adaptive Card. See an internal note.
- The channel must also advertise the capability: Slack's message-tool discovery lists `interactive` only when `channels.slack.capabilities.interactiveReplies` is on, and the Slack app needs interactivity and `chat:write.customize` in its manifest (see an internal note). `channels.discord.agentComponents.enabled: false` drops Discord's wildcard button, so no press works, yet the message tool still advertises `interactive`.

## Durable Discord buttons

A Discord component button was a key into an in-memory registry (`components-registry.ts`, 30-minute TTL, consumed on press, lost on restart), so a press on an operator question (open 24 hours) said "This component has expired." A button whose value has a runtime-owned handler (`hasCoreInteractiveHandler`, in the light module `runtime/src/plugins/interactive-core.ts`, exported through `player-one/plugin-sdk/interactive-runtime`) now carries the value itself as its custom id (opr up to 71 characters, exa up to 81, Discord allows 100) with no registry entry. Carbon routes the unknown key `opr` or `exa` to the wildcard `DiscordComponentButton`, which hands it to `handleRuntimeOwnedDiscordButton` (DM allowlist and guild-member gates) and on to `dispatchPluginDiscordInteractiveEvent`. Discord acknowledges every press with an ephemeral `✓` before dispatching it, so the private notice is an ephemeral `followUp`, and a press on a closed question gets that `✓` and nothing more.

## Settling a message: what each channel does with the edit

Every answer edits each delivered copy to the question, the answer mark and the destination chat (`settleOperatorRequestMessages`, `settleExecApprovalInChat`, through the gateway's `editChannelMessage` and the channel's `edit` action). The composed text has one owner each: `operatorRequestSettledText` through `settledOperatorRequestMessage` for questions, `settledExecApprovalText` for approvals.

- **Telegram, Teams.** The edit replaces the message and drops the buttons. Teams' `updateActivity` replaces the whole message with text (not verified against a live tenant).
- **Slack.** `chat.update` keeps a message's blocks when the update carries only text, so a text-only settling edit changed the hidden fallback text and left the buttons live. `editSlackMessage` with text alone now sends `blocks: []`, and a press that settles a question rewrites its own message the same way. Slack's message actions given a person (the delivery records the bare user id it was sent to) open that person's DM (`openSlackDirectMessage`, bot token) instead of failing with "Slack channel id is required".
- **Discord.** The gateway edit goes through Discord's `edit` action, which PATCHes `content` (refused on a v2 message) and, for an operator delivery, is addressed to `user:<id>`, which `resolveDiscordChannelId` rejects (it needs the DM channel id). `clearComponents` on a v2 message (`interaction.message.flags & IsComponentsV2`) redraws the text as a lone text display, which settles a pressed message.

Open: a question or approval settled elsewhere (the web card, the bell, another channel, expiry) can still leave live buttons on its Slack or Discord message. A later press on one gets the private mark and rewrites the message. The fix is a v2-aware Discord edit with DM-channel resolution and a Slack `edit` that replaces the blocks, which changes the message tool's edit for every Slack message with blocks; neither was done blind. Teams has no private notice for a press on a question closed in between.

## Gotchas

- `src/plugin-sdk/channel-import-guardrails.test.ts` ("keeps core production files off extension private src imports") is a text match, `/["'][^"']*extensions\/[^/"']+\/src\//`, not an import check. A core doc comment that named an extension file by its full `extensions/…/src/…` path failed it, because an earlier apostrophe served as the opening quote and `[^"']*` runs across newlines. Name extension files in words in core comments. The runner prints a failed sub-lane's summary live and again in its `failure tail`, so one failure can look like two.
- `player-one/plugin-sdk/plugin-runtime` imported from Discord extension code closes a cycle (plugin-runtime, `plugins/commands.ts`, `channels/plugins/target-parsing.ts`, `extensions/discord/api.js`) and stops a test's `vi.mock` of it applying to `agent-components.ts`. That is why `interactive-core.ts` is its own light module and tests import `registerCoreInteractiveHandler` from `src/plugins/interactive.js` directly. The vault seam budget grew by that module (`budgets/vault.json`).
- Discord is not configured on any test instance; its handlers and durable buttons are code and tests only.

## Tests

- `platform-tests/unit/operator-channel-hooks.test.ts`: "a button press answers only the question it names", the Slack press cases (answers only the named question and rewrites the message; an answered question gets the private `✅ <answer>`; a withdrawn or gone one gets `⌛`; another user, another DM and the operator in a shared channel are refused; Once, Always and No each resolve that approval and drop the buttons), the Discord and Telegram approval presses. They fail against the code before the fix. Also `operator-channel-telegram.test.ts`.
- Runtime: `hooks/message-hook-mappers.test.ts`, `extensions/telegram/src/bot.test.ts` (a namespace answers its own press with a notice, once), `bot.create-telegram-bot.test.ts` (`PressedMessageId` on a press only), `extensions/discord/src/monitor/monitor.test.ts`, `extensions/slack/src/monitor/events/interactions.test.ts`, `channels/plugins/outbound/slack.sendpayload.test.ts`, `infra/exec-approval-chat.test.ts`.

## Related

- [[operator-channel]] (questions, settlement and reply windows; approvals in the operator's chat)
- an internal note, an internal note
- [2026-09-27 approval buttons in the operator's chat](../../events/2026/09/2026-09-27-approval-buttons-in-the-operators-chat.md)
- an internal note
- Source records: [button press answered another question](../../events/2026/09/2026-09-30-a-button-press-answered-another-question.md), an internal note, [Discord buttons](../../events/2026/10/2026-10-02-discord-buttons-answer-operator-questions-and-approvals.md)
