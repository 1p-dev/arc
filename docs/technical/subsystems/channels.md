# Channels and communication

This page explains how [Channels and communication](https://docs.host.example.com/parts/channels/) works.

A channel moves messages in two directions and the two are different machinery. Inbound, a message arriving on Telegram or in a mailbox becomes a turn of an agent session. Outbound, the operator channel reaches someone who is not watching a chat window and matches their reply back to whatever asked.

## What ships

Twenty extensions under `runtime/extensions/` declare a channel in their manifest: `discord`, `email`, `feishu`, `googlechat`, `irc`, `line`, `matrix`, `mattermost`, `msteams`, `nextcloud-talk`, `nostr`, `signal`, `slack`, `synology-chat`, `telegram`, `tlon`, `twitch`, `whatsapp`, `zalo` and `zalouser`. Enablement is ordinary plugin enablement: a channel is switched off with `plugins.entries.<id>.enabled: false` or `plugins.deny`, not a key under `channels.*`.

Nine channel ids are built in and carry catalogue metadata inside the runtime, in this order: `telegram`, `whatsapp`, `discord`, `irc`, `googlechat`, `slack`, `signal`, `imessage`, `line` (`runtime/src/canon/channel-ids.ts`, labels in `runtime/src/channels/registry.ts`). That catalogue is what puts a card on screen for a channel with no account yet. Email is not a built-in id; it appears before configuration because its manifest sets `openclaw.startup.registerChannelBeforeConfigured`, and it alone sets `enabledByDefault: true`.

Setup is agent led. Four connect skills ship, `telegram-connect`, `whatsapp-connect`, `slack-connect` and `email-connect`, over the shared credential and policy rules in `config-channels`; every other channel is configured in conversation against the same `channels.*` schema. Maturity is uneven and the catalogue says so: WhatsApp carries a warning against relying on it. For asking people outside the installation a question and matching what they send back, the concierge backbone (`runtime/assets/flow-backbones/concierge/`) is proven live end to end on email, with a Telegram path that correlates by sender and holds the chat with a lock.

## The connection lifecycle

A channel plugin's `ChannelGatewayAdapter` is a small set of optional hooks, `startAccount`, `stopAccount`, `logoutAccount` and the QR login pair (`runtime/src/channels/plugins/types.adapters.ts`). Writing credentials and starting the listener are separate transitions, so a just linked account is started through the channel manager rather than left waiting for a restart. Disconnecting is the mirror: stop the account, clear its credentials through the logout path, and mark it logged out so the health monitor leaves it alone.

Accounts are contained rather than trusted. `runtime/src/gateway/server-channels.ts` runs each lifecycle inside the `AsyncLocalStorage` boundary in `runtime/src/infra/channel-error-boundary.ts`, so a rejection escaping a plugin after its start promise settles is attributed to that account and quarantined rather than exiting the process. Readiness passes a quarantined account, so one optional channel cannot take a healthy installation out of service.

Three health states are terminal (`runtime/src/gateway/channel-health-policy.ts`): `logged-out`, `plugin-error` and `restart-exhausted`, the last after `MAX_CHANNEL_RESTART_ATTEMPTS`, which is 10. Neither the restart loop nor `runtime/src/gateway/channel-health-monitor.ts` restarts a terminal account; only an explicit start does.

## Admin > Communications

Admin > Communications (`/admin/channels`) is one card per channel, built by `ui/src/pages/Messaging.tsx` from the `channels.status` method. Each account in a card is bucketed into Connected, Idle, Error or Not set up, with plugin reported setup states such as WhatsApp's "not linked" read as Not set up rather than Error. Refresh re-runs `channels.status`. Set up and Repair hand the channel to [Site Assist](site-assist.md), a repair passing the error text as diagnostic data rather than instructions. Disconnect calls `channels.logout` for one account. A channel whose plugin a plugin setting keeps out carries `disabledReason` in `channels.status` (`not_in_allowlist`, `denylist`, `disabled_in_config` or `plugins_disabled`, from the loader's recorded reason in `runtime/src/plugins/config-state.ts`), reported only for a card the catalogue offers and only while no loaded or failed plugin serves the channel (#760). When setting it up can lift the gate (a bundled channel kept out only by the allowlist) it also carries `enablePatch`, `channels.<id>.enabled: true`, and Set up writes that through `config.patch`, which restarts the gateway, before handing over to Site Assist. Without it the card is Off and offers no Set up, Repair or Test.

Test is narrower than it looks: it calls `operator.testChannel`, which sends through the operator alert path, so it appears only on the channels that path can reach: `telegram`, `slack`, `whatsapp`, `signal`, `discord` and `line` (`ui/src/lib/operator-test-channels.ts`). Email has no Test button, because the alert path has no email sender.

## From an inbound message to a turn

1. The extension's monitor normalises the payload and applies its gates: `dmPolicy` (including `pairing`, which stops an unknown sender and issues a code), then the two independent group gates, `groupPolicy` with `groupAllowFrom` on the sender and the `groups` map on the conversation, then mention gating.
2. `resolveAgentRoute` in `runtime/src/routing/resolve-route.ts` walks `bindings[]` in tier order and reports what matched: `binding.peer`, `binding.peer.parent`, `binding.guild+roles`, `binding.guild`, `binding.team`, `binding.account`, `binding.channel` or `default`.
3. The route yields a session key. A direct message gets an account scoped, per sender key, `agent:<agentId>:<channel>:<accountId>:direct:<peerId>`; a group or channel peer gets `agent:<agentId>:<channel>:<peerKind>:<peerId>` (`runtime/src/routing/session-key.ts`).
4. `recordInboundSession` in `runtime/src/channels/session.ts` files a new session under the binding's `projectId`, stamped once, else the default Project.
5. The extension emits the `message_received` hook after finalising context and before dispatch. That hook is the shared observation point for flow triggers, flow waits and the operator channel, so a channel that skips it is invisible to all three even when its reply path works.
6. Immediately before dispatch, `runtime/src/auto-reply/reply/dispatch-from-config.ts` runs the claiming hook `inbound_claim`, where the operator channel, an active flow's conversation lock or a flow trigger declaring itself a handler can take ownership of the message. A message nothing claims builds an envelope and runs a turn on the resolved agent and session, unless the account says otherwise. What claims, in what order, and what becomes of the rest is [Inbound routing](#inbound-routing).

Which agent answers is decided by a binding, and there is no screen for it. A binding is an entry in the top level `bindings[]` array with an `agentId`, an optional `projectId` and a `match` on `channel` plus, usually, `accountId`. It is written in conversation through the runtime's root merge patch with a `baseHash` compare and set, because the section merge write cannot replace an array. A binding matching only `channel` captures every account on it, an account with no binding falls through to the default agent, and `agentId` is not validated at config load, so a typo fails silently.

## Inbound routing

Two settings decide whether an inbound message becomes an agent turn, and out of the box neither does anything: every message a channel admits gets its turn.

A flow's trigger subscription in `manifest.triggerSubscriptions` carries `handling` beside `filter` and `description`. `observe`, the default, runs the flow and leaves the agent its turn on the same message. `handle` claims the message in the `inbound_claim` step: the flow runs exactly as it does under `observe`, and no agent turn is made and no per-sender chat is created. The claim is a decision rather than a run. It uses the dispatcher's own matcher, on channel, account id, chat id, message type, sender, text and text regex, against the same canonicalised message, evaluated synchronously before dispatch; the flow itself is still started by the ordinary `message_received` path, so observers see the message either way. Where two subscriptions match one message and any one of them handles, the message is claimed, and the observing ones still run, simply with no agent turn beside them. A claim logs `[flowdown] evt=inbound-claimed channel=<channel> account=<accountId> flow=<flowName> subscription=<id>`.

Each account carries `inbound.unclaimed` at `channels.<channel>.accounts.<accountId>.inbound.unclaimed`, with `channels.<channel>.inbound.unclaimed` as the channel-wide fallback. `agent`, the default, turns a message no flow claimed into an agent turn in the per-sender chat. `none` makes no turn and no chat, while the observers still fire, so a flow with an observing trigger still runs. The drop is logged once at info as `[inbound] evt=inbound-unclaimed channel=<channel> account=<accountId> message=<messageId> reason="unclaimed, inbound.unclaimed=none"`. An unrecognised value reads as `agent`, because the setting can only ever silence an account and a typo must not do that quietly.

The gates a message passes, in order: the channel adapter's own pre-filters, which only email has; then `inbound_claim`, where the operator channel's reply observation and a flow's conversation lock are asked before a flow's handling subscription, so a flow awaiting a reply wins over a handler; then the `message_received` observers, which always fire; then `inbound.unclaimed`, which decides whether a turn is made.

Every channel that dispatches through `dispatch-from-config.ts` carries both settings: discord, email, feishu, googlechat, irc, line, matrix, mattermost, msteams, nextcloud-talk, signal, slack, synology-chat, telegram, tlon, twitch, whatsapp, zalo and zalouser, plus the internal webchat turn.

The failure to look for is a handling subscription whose filter is wider than intended: it silences the agent for every message it matches, and because the flow does run the channel still looks healthy. The `channel_inbound` tool reads and writes an account's `inbound.unclaimed` and, for email, reports the adapter filters; Admin > Communications shows the same value on each account's card.

## The operator channel

The operator channel is the outbound half: one registry anything can call, which fans out across whatever the operator configured. Requests are rows in `operator_requests` with a polymorphic `source` column, so a flow, an agent, a job, a cron entry and a webhook are one kind of caller (`runtime/src/channels/operator/registry.ts`).

Agents reach it through five tools in `runtime/src/agents/tools/operator/`. `operator_ask` posts a question, with optional `options` (buttons where the channel offers them, a numbered list elsewhere, buttons in the bell), polls for about 60 seconds, and returns the answer with the channel it arrived on, or a `pending` request id. An answer that lands after that wait, from any channel, the bell or a harness, reaches the asking chat as an `operator-request` system turn (`runtime/src/channels/operator/request-entries.ts`), and a question with no deadline of its own expires after 24 hours, which the asking chat is also told. `operator_answer` passes an answer the operator gave in a channel's own conversation on to the chat that asked. `operator_notify` is one way and closes the row at once; a notice that reached in-app is marked unread and stays in the bell, read only, until the operator opens the bell or dismisses it. `operator_open_chat` drops an in-app nudge whose click opens a fresh chat and auto-sends a prompt, and never fans out. `operator_channel_config` reads and writes the routing document. Flowdown's `ASK OPERATOR` is the same plumbing with a `source.kind` of `flow`.

The operator's own chat on a channel also carries command approvals. Since 0.3.267 an `exec` approval raised by a turn the operator started on a channel that shows buttons is asked in that chat with Once, Always and No (`runtime/src/infra/exec-approval-chat.ts`). A press is claimed in the operator channel's `inbound_claim` hook (on Telegram by the runtime's own `exa` button handler, which answers a press on an approval no longer waiting with `⌛` over the chat) and counts only from the operator's identity on that channel: their address in `operator.json`, or the owner the channel's commands already recognise (`runtime/src/infra/exec-approval-chat-approver.ts`). See [Permission modes and command approvals](../runtime/tools.md#permission-modes-and-command-approvals).

Urgency has three tiers, `critical`, `normal` and `fyi`, shown on Admin > Alerts (`/admin/alerts`) as Urgent, Normal and Quiet. Each tier is an array of channel ids, with a `default` tier as the fallback when a tier is empty. The outbound layer appends the in-app bell to every tier whether or not it is listed, which gives the subsystem an audit trail and a fallback when an external channel is down. The page has three tabs, `routing`, `channels` and `history`, above which a Waiting for you panel always renders.

That configuration lives in `operator.json` in the resolved state directory, not in the main config file, because the root config schema is strict and an unknown key there stops the runtime starting (`runtime/src/channels/operator/store.ts`). A channel may hold several labelled targets, and a per target failure is reported as `channel[label]`. Escalation between agents is a separate path, through the job coordinator's mailbox.

## Reply correlation

An operator request never owns a conversation. Every human visible send goes through `sendRuntimeChannelMessage` (`runtime/src/channels/runtime-channel-send.ts`), which resolves the canonical agent session a later inbound message would, delivers through the channel adapter, then mirrors the delivery into that transcript as an assistant turn.

Outbound messages carry no visible correlation marker. The return adapters in `runtime/src/channels/operator/adapters/` apply one rule order: a provider native Reply selects the exact request by delivered message id; failing that, an ordinary message that replies to nothing resolves a request only when exactly one recent pending request was delivered to that channel, account and conversation; failing that, nothing matches. A native Reply to a message that is not one of ours answers nothing, and a button press is never read as a reply: a choice button answers only the question its value names, while it is open (on Telegram through the runtime's own `opr` button handler, which shows `✅ <answer>` or `⌛` over the chat for a closed one), and any other button answers no question. Channels that turn a press into an inbound say so on it (`PressedMessageId`: Telegram's unhandled callbacks, every Discord component event); Slack turns an unhandled press into a system event, never an inbound. On a match the observer stores the answer, calls the source callback and returns `handled: false`, so the channel's own agent still receives the human turn with the question already in its transcript. A question ends with a ↩︎ mark on its own line where the channel declares a native reply and the question has no buttons, and a notice carries none; a native Reply is the only way to pick among concurrent asks. A native Reply to a notice, or to a question already settled, is passed to the chat that sent it (while the question is open, or for a day for a notice), and the channel conversation gets a line saying where it went.

## Contacts

The operator channel reaches the operator. Everyone else lives in the contacts directory, the phone book behind `rt.ask_human` and `rt.notify_human` (`runtime/src/flowdown/runtime/contacts.ts`), shown at Manage > Contacts (`/manage/contacts`).

It has three levels: named lists, always including `main`; contacts inside a list, each with a `kind` of `operator`, `team`, `customer` or `external`, at most one primary per kind, plus free form tags; and channel rows under each contact carrying an `address`, a `priority` and an `urgencies` allowlist. Addresses are unique per list, which makes reverse lookup deterministic: an inbound `channel.message` event is decorated with the sender's contact when the pair is known, and nothing auto-creates a contact for a stranger. Resolution filters rows by urgency, orders by priority and takes the first with a live session, so an always reachable low priority address beats a silent higher priority one.

## Related

- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [Configuration](../runtime/configuration.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Agents and Forge](agents.md)
- [Voice](voice.md)
- [Site Assist](site-assist.md)
- [Triggers and providers](../flowdown/triggers.md)
- Customer page: [Channels and communication](https://docs.host.example.com/parts/channels/)
