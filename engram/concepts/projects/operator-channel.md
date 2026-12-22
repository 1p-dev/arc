---
created: 2026-04-13
updated: 2026-11-26
---

# Operator channel

Unified operator-contact mechanism for agents, flows, cron, webhooks, and jobs. It routes asks and notifications to configured channels and correlates replies back to the source.

## Architecture

`operator.ask` and `operator.notify` write `operator_requests` rows in SQLite. Each request has a polymorphic `source` JSON column and optional `action` JSON column so new source and UI-action kinds do not need new tables. Requests always mirror to the in-app bell and fan out to configured external channels unless the action is inherently in-app only.

Every human-visible external send through a registered conversational channel uses the gateway's session-aware outbound primitive. It resolves the same canonical agent session that future inbound messages will use, delivers through the channel adapter, then mirrors the successful delivery as an assistant turn in that transcript. A mirror failure is explicit rather than silently leaving the channel and transcript inconsistent.

External messages contain no visible correlation marker. `operator_request_deliveries` records each send's provider message ID, channel conversation `sessionKey` and expiry. Native Reply to an unexpired delivery answers its pending question or relays the operator's words to the source chat for a notice, bell or settled question. Email identifiers compare without angle brackets. Plain messages stay in the channel conversation; its model sees open questions delivered there and may call `operator_answer` for one of those questions or ask which was meant. It cannot answer a question not delivered to that chat.

The default agent-source callback `returnOperatorAnswerToChat` returns an answer as a tool-capable `operator-request` turn (`answered`, interrupt steering) to `source.sessionKey`. It avoids duplicate delivery while `operator_ask` is waiting inline or when the answer was made in the asking chat. Passive `sent`/`routed` entries preserve the source and routing context in the channel's own conversation. Structured choice/button replies are claimed before ordinary handling; the old blanket observer-only rule is no longer current. A button press answers only the question its `opr:` value names and is never read as a reply: it carries `PressedMessageId`, a press whose value is not a choice reaches the conversation untouched, and a native Reply to a message that is not one of the channel's deliveries no longer falls through to the sole pending question. See [[channel-buttons-and-presses]]. A routed line for a reply steered into an already-running channel turn can arrive only after that turn.

Flowdown integrates through an `OperatorAdapter`: `ASK OPERATOR` creates a request, and `flowdown.respondToWait` resumes the run when the operator answers.

## Questions, settlement and reply windows

Agent asks default to 24 hours. A question stops waiting at its deadline: every read of what still waits (the bell, Now, `arc.needs`, the channel reply matchers) leaves out a deadline at or before now, an answer after the deadline times it out on the spot and is refused (`already_timed_out`), and a timer set for the earliest pending deadline (`channels/operator/deadline-timer.ts`, started with the sweep) times each one out within a moment of it, which tells the asker and the asking chat's pages. The 60-second maintenance sweep stays as the backstop and prunes expired delivery rows. Until 25 Nov 2026 only that sweep expired questions, so an expired one stayed on Now for up to a minute while an answer to it was already refused. Notices and bells retain a 24-hour reply route. `expectsReply` prevents a pending permission bell from being answered as a question. `operator_notify`, `operator_open_chat` and the configuration test all record their calling agent/chat; the test remains a fixed configuration check, not a way to compose a notification.

`operator_ask({ options })` uses `opr:<requestId>:<index>` buttons when channel discovery advertises buttons/interactive, a numbered list otherwise, and buttons in the in-app inbox. A button value, number or exact choice text selects a choice. Settlement edits every supported delivered copy to the question, answer mark and destination chat; expiration marks copies and sends an `expired` turn back to the asking chat. Channel support requires outbound message ID/conversation, inbound `ReplyToId`, a press route (a runtime-owned `opr`/`exa` interactive handler on Telegram, Slack and Discord, or an inbound carrying `PressedMessageId` on Teams), a channel plugin outbound with `sendPayload` so the buttons are drawn at all, and discovery of edit/buttons capability. Per-channel press rules, settling edits and open gaps are in [[channel-buttons-and-presses]]. See the runtime-owned an internal note and [[session-input-delivery]] for delivery mechanics.

## The questions tool, quiet questions and reminders

Frank, 26 Nov 2026: put questions on Live arc's Now while he is in the chat with no Telegram ping, take them off when he answers in the chat, and push only if they go unanswered for a while; then "one questions tool", in the 4.0.38 beta (`D-1126-one-questions-tool`). `questions` (`agents/tools/operator/questions.ts`, domain in `channels/operator/own-questions.ts`) has the actions ask, list, update, replace, withdraw, answered_here and remind. `ask` takes an urgency of quiet, normal or urgent and returns at once, the answer arriving in the chat as before; `operator_ask` keeps its 60 s wait and `operator_notify` is untouched, both aliases for two releases. A quiet question sets `channels` to the in-app bell only (the registry refuses `quiet` with `critical`, where the row is made, and urgent is critical) and stores `remindAt` (10 minutes by default, at least 1, never past half the deadline; `question.ts`). `escalateDueReminders` pushes a still-pending quiet question once to the channels its urgency routes to, never a list the asker chose: it claims `escalatedAt` before sending so a failed push is not retried each tick, updates the row's `channels` so a later cancel reaches every adapter, and reuses `deliverToChannels`, the fan-out `askOperator` also uses. The deadline timer follows the earlier of a deadline and a reminder, and the minute's sweep backs it up. `remind` only moves a waiting reminder (no off). Every action other than ask works only when the row's stored `source.sessionKey` is the calling chat's, exactly, and answers `not_found` for every other request, so it cannot be used to probe. `answered_here` records the chat's report of the operator's answer through `respondToOperatorRequest` as `via: chat`, from the asking chat (so no duplicate turn goes back, and a pushed copy shows the answer); a question already answered elsewhere keeps that answer and the failure reports it. `update` is refused once a copy reached a channel (use `replace`, which asks the new question first and then withdraws the old as out of date). A chat may hold 20 open questions. Before this no agent could withdraw anything: `operator.cancelRequest` had no agent tool and exec `1p gateway call` was refused ("gateway url override requires explicit credentials"). The "Quiet" label on Admin > Alerts is the `fyi` tier, not a quiet question.

## Command approvals in the operator's chat

Since 2026-09-27 an approval from the operator's channel turn presents Once/Always/No in that same chat by default when the channel supports buttons, without extra approval configuration. `runtime/src/infra/exec-approval-chat.ts` owns presentation, `exa:<decision>:<id>` and settlement. Only an account-matched operator address or the channel's authorised owner can answer (Slack: that user in their own DM; Discord: `user:<id>`); other presses are claimed and ignored, and a stale press gets a private `⌛` notice rather than a chat message where the channel supports one. Runtime-owned `exa` handlers take the press on Telegram, Slack and Discord ([[channel-buttons-and-presses]]). A teammate's approval, which would otherwise be refused as unattended, is raised as the same card in the web chat that started the teammate (see an internal note). Settlement removes buttons and marks once/always/no/expired. A delivered card counts as a route even without an approval UI client, suppressing duplicate forwarding and agent narration.

Explicit channel/account `execApprovals.enabled: false` disables buttons; `true` delegates to the legacy approval client. Without buttons the user sees the language-neutral `🔐 ⏳ → Player One` line. Question and button wording still use the shared English web-card vocabulary, not full localisation. The two-minute delay before legacy approver messages and parked cards for unattended runs remain unbuilt in the September 30 status check; do not confuse those gaps with the web bell's implemented quiet period. See [[chat-synthetic-message-cards]].

## Open Chat nudges

`notifyOpenChat({ prompt, message?, agentId?, buttonLabel?, source?, urgency? })` creates a pending in-app notification whose bell click opens a fresh chat with the target agent and auto-sends the prompt as the operator's first visible message. Agents can use `operator_open_chat`; sandboxed customer-facing agents do not get that richer UI-driving tool.

Open-chat rows stay pending until clicked or dismissed; they are positive nudges, not red reply requests. The UI should navigate to a fresh stable session-key path rather than bare `/chat`, because one-shot auto-send depends on the chat runtime key staying stable at mount.

## Design choices

- DI-first `runtime/src/channels/operator/registry.ts` with injectable sender, config and callbacks so unit tests run without a live gateway. The sender, the config reader, the adapter map and the source callbacks are held on `resolveGlobalSingleton(Symbol.for("player-one.operator-channel.registry"))`: the plugin loader evaluates the module a second time in its own graph, and the plugin installs all four there while the core `operator.*` handlers read them.
- In-app mirroring is always on for fallback and audit history.
- Per-target fan-out reports failures by `channel[label]` or `channel[#index]` so the UI can show the exact failed target.
- UI posts `operator.respondToRequest` directly and does not need a token.
- Routing labels use plain-English urgency names: Urgent, Normal, Quiet.
- Operator requests never own or bind a channel conversation.
- Reply matching never parses request markers from human message text.

## Config rule

Plugin-owned config must not be stored as unknown keys in `openclaw.json`; the root schema is strict and will crash-loop the gateway. Operator config lives in the resolved state directory's `operator.json`:

```json
{
  "channels": {},
  "routing": {}
}
```

## Outbound surface

Plugin callers use the session-aware runtime channel wrapper, not a raw per-channel send method. The gateway owns canonical route resolution, physical delivery and transcript mirroring. Email bundles that are not registered conversational transports retain their separate native fallback until they join this runtime.

## Where the code lives

- `runtime/src/channels/operator/registry.ts` -- the request lifecycle over `operator_requests`, the fan-out, the reply router and the action-claim lease.
- `runtime/src/channels/operator/store.ts` -- the `operator.json` document, canonical in the resolved state dir with the historical HOME copy recovered on read.
- `runtime/src/channels/operator/adapters/` -- the return-path contract, the in-app no-op, the conversation matcher and Telegram on top of it.
- `runtime/src/gateway/server-methods/operator.ts` -- the eleven core handlers, all classified WRITE.
- `runtime/src/agents/tools/operator/` -- the four agent tools; `runtime/src/agents/tools/whatsapp-connect.ts` -- the pairing tool.
- `runtime/src/gateway/passthrough-hooks.ts` -- the passthrough model override and its missing-model alert.
- `runtime/src/channels/flow-conversation-locks.ts` -- flow conversation claims; `inbound_claim` also handles structured operator-request choices and exec-approval buttons.
- `runtime/src/channels/operator/setup.ts` -- the registrar: the config reader, the outbound sender, the adapter registration, the `inbound_claim` and `message_received` hooks, and the 60s timeout sweep. `plugin/index.ts` still CALLS it through the `player-one/plugin-sdk/player-one-operator-channel` seam, because installing a hook is `api.on` and the gateway has no core-side typed-hook registration yet.

## Gateway methods

- `operator.ask`
- `operator.respondToRequest`
- `operator.cancelRequest`
- `operator.listRequests`
- `operator.getRequest`
- `operator.getConfig`
- `operator.setConfig`
- `operator.testChannel`
- `operator_open_chat` (agent tool, trusted internal agents only)

## Known gaps

- Flowdown operator waits with timeouts depend on the engine timer bug being fixed separately.
- Per-target routing is deferred. Routing is currently by channel ID.
- Top-level `bindings` are classified as dynamically read configuration, while some running channel monitors retain their startup configuration snapshot. Binding edits and channel reload semantics need a separate audit.

## Related

- [[channel-buttons-and-presses]], an internal note, an internal note
- [Communication Skill](communication-skill.md)
- [Flowdown engine](flowdown.md)
- an internal note

## History

- 2026-04-13: Operator channel built with in-app mirror, external fan-out, reply correlation, Flowdown adapter, and `/manage/communication`.
- 2026-06-29: Added `open_chat` notification actions, `notifyOpenChat`, `operator_open_chat`, and the stable session-key kickoff rule.
- 2026-07-26: Removed operator-owned conversation bindings. Added canonical session-aware outbound mirroring, delivery-based Reply/plain correlation, normal-pipeline reply observation, and run-lifetime typing.
- 2026-07-26: Removed visible operator-request markers and the inbound marker parser. Correlation now uses only delivery metadata and the sole conversation-scoped pending request.
- 2026-09-30 to 2026-10-02: A press is no longer a reply (`PressedMessageId`, runtime-owned `opr`/`exa` handlers); Slack, Discord and Teams buttons made to work (outbound `sendPayload`, durable Discord custom ids, `operatorTargetAddress`). See [[channel-buttons-and-presses]].
- 2026-11-26: The `questions` tool: quiet questions with a reminder push, withdraw, update, replace, answered_here and remind, each on the chat's own questions only.
