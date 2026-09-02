# Channels and communication

This page explains how [Channels and communication](../../parts/channels.md) works.

A channel moves messages in two directions and the two are different machinery. Inbound, a message arriving on Telegram or in a mailbox becomes a turn of an agent session. Outbound, the operator channel reaches someone who is not watching a chat window and matches their reply back to whatever asked.

## What ships

Twenty extensions under `runtime/extensions/` declare a channel in their manifest: `discord`, `email`, `feishu`, `googlechat`, `irc`, `line`, `matrix`, `mattermost`, `msteams`, `nextcloud-talk`, `nostr`, `signal`, `slack`, `synology-chat`, `telegram`, `tlon`, `twitch`, `whatsapp`, `zalo` and `zalouser`. Enablement is ordinary plugin enablement: a channel is switched off with `plugins.entries.<id>.enabled: false` or `plugins.deny`, not a key under `channels.*`.

Nine channel ids are built in and carry catalogue metadata inside the runtime, in this order: `telegram`, `whatsapp`, `discord`, `irc`, `googlechat`, `slack`, `signal`, `imessage`, `line` (`runtime/src/canon/channel-ids.ts`, labels in `runtime/src/channels/registry.ts`). That catalogue is what puts a card on screen for a channel with no account yet. Email is not a built-in id; it appears before configuration because its manifest sets `openclaw.startup.registerChannelBeforeConfigured`, and it alone sets `enabledByDefault: true`.

Setup is agent led. Four connect skills ship, `telegram-connect`, `whatsapp-connect`, `slack-connect` and `email-connect`, over the shared credential and policy rules in `config-channels`; every other channel is configured in conversation against the same `channels.*` schema. Maturity is uneven and the catalogue says so: iMessage is a work in progress needing a macOS bridge, and WhatsApp carries a warning against relying on it. For asking people outside the installation a question and matching what they send back, the concierge backbone (`runtime/assets/flow-backbones/concierge/`) is proven live end to end on email, with a Telegram path that correlates by sender and holds the chat with a lock.

## The connection lifecycle

A channel plugin's `ChannelGatewayAdapter` is a small set of optional hooks, `startAccount`, `stopAccount`, `logoutAccount` and the QR login pair (`runtime/src/channels/plugins/types.adapters.ts`). Writing credentials and starting the listener are separate transitions, so a just linked account is started through the channel manager rather than left waiting for a restart. Disconnecting is the mirror: stop the account, clear its credentials through the logout path, and mark it logged out so the health monitor leaves it alone.

Accounts are contained rather than trusted. `runtime/src/gateway/server-channels.ts` runs each lifecycle inside the `AsyncLocalStorage` boundary in `runtime/src/infra/channel-error-boundary.ts`, so a rejection escaping a plugin after its start promise settles is attributed to that account and quarantined rather than exiting the process. Readiness passes a quarantined account, so one optional channel cannot take a healthy installation out of service.

Three health states are terminal (`runtime/src/gateway/channel-health-policy.ts`): `logged-out`, `plugin-error` and `restart-exhausted`, the last after `MAX_CHANNEL_RESTART_ATTEMPTS`, which is 10. Neither the restart loop nor `runtime/src/gateway/channel-health-monitor.ts` restarts a terminal account; only an explicit start does.

## Admin > Communications

Admin > Communications (`/admin/channels`) is one card per channel, built by `ui/src/pages/Messaging.tsx` from the `channels.status` method. Each account in a card is bucketed into Connected, Idle, Error or Not set up, with plugin reported setup states such as WhatsApp's "not linked" read as Not set up rather than Error. Refresh re-runs `channels.status`. Set up and Repair hand the channel to [Site Assist](site-assist.md), a repair passing the error text as diagnostic data rather than instructions. Disconnect calls `channels.logout` for one account.

Test is narrower than it looks: it calls `operator.testChannel`, which sends through the operator alert path, so it appears only on the channels that path can reach: `telegram`, `slack`, `whatsapp`, `signal`, `discord` and `line` (`ui/src/lib/operator-test-channels.ts`). Email has no Test button, because the alert path has no email sender.

## From an inbound message to a turn

1. The extension's monitor normalises the payload and applies its gates: `dmPolicy` (including `pairing`, which stops an unknown sender and issues a code), then the two independent group gates, `groupPolicy` with `groupAllowFrom` on the sender and the `groups` map on the conversation, then mention gating.
2. `resolveAgentRoute` in `runtime/src/routing/resolve-route.ts` walks `bindings[]` in tier order and reports what matched: `binding.peer`, `binding.peer.parent`, `binding.guild+roles`, `binding.guild`, `binding.team`, `binding.account`, `binding.channel` or `default`.
3. The route yields a session key. A direct message gets an account scoped, per sender key, `agent:<agentId>:<channel>:<accountId>:direct:<peerId>`; a group or channel peer gets `agent:<agentId>:<channel>:<peerKind>:<peerId>` (`runtime/src/routing/session-key.ts`).
4. `recordInboundSession` in `runtime/src/channels/session.ts` files a new session under the binding's `projectId`, stamped once, else the default Project.
5. The extension emits the `message_received` hook after finalising context and before dispatch. That hook is the shared observation point for flow triggers, flow waits and the operator channel, so a channel that skips it is invisible to all three even when its reply path works.
6. Immediately before dispatch, `runtime/src/auto-reply/reply/dispatch-from-config.ts` runs the claiming hook `inbound_claim`, which swallows the message only when something genuinely owns the conversation, in practice an active flow's conversation lock. Otherwise the envelope is built and the turn runs on the resolved agent and session.

Which agent answers is decided by a binding, and there is no screen for it. A binding is an entry in the top level `bindings[]` array with an `agentId`, an optional `projectId` and a `match` on `channel` plus, usually, `accountId`. It is written in conversation through the runtime's root merge patch with a `baseHash` compare and set, because the section merge write cannot replace an array. A binding matching only `channel` captures every account on it, an account with no binding falls through to the default agent, and `agentId` is not validated at config load, so a typo fails silently.

## The operator channel

The operator channel is the outbound half: one registry anything can call, which fans out across whatever the operator configured. Requests are rows in `operator_requests` with a polymorphic `source` column, so a flow, an agent, a job, a cron entry and a webhook are one kind of caller (`runtime/src/channels/operator/registry.ts`).

Agents reach it through four tools in `runtime/src/agents/tools/operator/`. `operator_ask` posts a question, polls for about 60 seconds, and returns the answer with the channel it arrived on, or a `pending` request id. `operator_notify` is one way and closes the row at once. `operator_open_chat` drops an in-app nudge whose click opens a fresh chat and auto-sends a prompt, and never fans out. `operator_channel_config` reads and writes the routing document. Flowdown's `ASK OPERATOR` is the same plumbing with a `source.kind` of `flow`.

Urgency has three tiers, `critical`, `normal` and `fyi`, shown on Admin > Alerts (`/admin/alerts`) as Urgent, Normal and Quiet. Each tier is an array of channel ids, with a `default` tier as the fallback when a tier is empty. The outbound layer appends the in-app bell to every tier whether or not it is listed, which gives the subsystem an audit trail and a fallback when an external channel is down. The page has three tabs, `routing`, `channels` and `history`, above which a Waiting for you panel always renders.

That configuration lives in `operator.json` in the resolved state directory, not in the main config file, because the root config schema is strict and an unknown key there stops the runtime starting (`runtime/src/channels/operator/store.ts`). A channel may hold several labelled targets, and a per target failure is reported as `channel[label]`. Escalation between agents is a separate path, through the job coordinator's mailbox.

## Reply correlation

An operator request never owns a conversation. Every human visible send goes through `sendRuntimeChannelMessage` (`runtime/src/channels/runtime-channel-send.ts`), which resolves the canonical agent session a later inbound message would, delivers through the channel adapter, then mirrors the delivery into that transcript as an assistant turn.

Outbound messages carry no visible correlation marker. The return adapters in `runtime/src/channels/operator/adapters/` apply one rule order: a provider native Reply selects the exact request by delivered message id; failing that, an ordinary message resolves a request only when exactly one recent pending request was delivered to that channel, account and conversation; failing that, nothing matches. On a match the observer stores the answer, calls the source callback and returns `handled: false`, so the channel's own agent still receives the human turn with the question already in its transcript. Prompts carry a footer asking for the channel's Reply feature on an older question, the only way to disambiguate concurrent asks.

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
- Customer page: [Channels and communication](../../parts/channels.md)
