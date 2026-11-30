---
name: communication
description: "How the system reaches the operator: ask them a question and wait for the answer (operator_ask), send a notification or alert (operator_notify), nudge them into a fresh chat from the bell, and set which channel and urgency they receive things on (Telegram, Slack, WhatsApp, Discord, Signal, iMessage, LINE, email, in-app) with operator_channel_config; also who gets an inbound channel message, and debugging a missed alert or a flow stuck waiting for the operator. For agents, flows, cron jobs and webhooks; a flow that answers inbound messages is flow-router."
metadata:
  player-one:
    tools: [oc_message]
    emoji: "📨"
    always: false
tier: core
tags: [communication, operator, messaging, channels, telegram, slack, whatsapp, email, email-connect, discord, signal, imessage, line, in-app, smtp, imap, routing, notifications, notify, alerts, ask, reply, inbox, contact, reach, fan-out, urgency, human]
disable-model-invocation: true
---

# Communication

## Scope: OUTBOUND only (system → operator)

This skill is **only** for the system reaching the operator. Operator
notifications, operator questions, configuring which channels the
operator wants to receive things on. One direction: out.

**Do NOT use this skill when the operator wants a flow that responds to
inbound messages.** Examples that are NOT this skill's job:

- "When someone sends me a Telegram message, reply with X"
- "When a Slack message mentions me, run a job"
- "When an email arrives in my support inbox, summarise it"
- "When a webhook fires from Zendesk, do Y"

Those are flow-shaped requests with a channel-message (or webhook)
trigger. Telegram / Slack / WhatsApp / email channel adapters
**already exist** at the Arc channel layer; inbound messages
already flow through `message_received` into the EventDispatcher as
`channel.message:<channel>` events. The build chat just needs to
author a `FLOW.md` and dispatch a compile job — no provider setup
needed for these already-configured channels, and definitely no
channel-binding or agent-thread-routing fiddling.

For inbound-message flows, hand straight to `flow-router` →
`flowdown-compile`.

### Who gets an inbound message

By default every inbound message becomes an agent turn, and the two settings below are the only things that change that.

A flow's trigger subscription carries `handling`, a sibling of `filter`. `"observe"`, the default, runs the flow and leaves the agent its turn on the same message. `"handle"` claims the message for the flow: the flow runs exactly as it does under `"observe"`, and no agent turn is made and no per-sender chat is created. Where several subscriptions match one message and any one of them handles, the message is claimed, and the observing flows still run beside it.

Each account carries `inbound.unclaimed` at `channels.<channel>.accounts.<accountId>.inbound.unclaimed`, with `channels.<channel>.inbound.unclaimed` as the channel-wide fallback. `"agent"`, the default, turns a message no flow claimed into an agent turn in the per-sender chat. `"none"` makes no turn and no chat, though observing flows still see the message and run. An unrecognised value reads as `"agent"`, because this setting can only ever silence an account and a typo must not do that quietly.

Read and write the account setting with the owner-only `channel_inbound` tool: `get` reports the resolved value and where it was inherited from, `set` writes it. The operator can also change it on the account's card at `/admin/connections`.

When an operator says the agent has gone quiet on a channel, look first for a handling subscription whose filter is wider than intended: it silences the agent for every message it matches.

This skill is for the other direction.

## What this is for

The **operator** is the human who owns this system -- the person agents, flows, and jobs are ultimately working for. Most of the time they're in a chat session with you directly, and normal chat or a card (`ui_show`) is enough. But lots of work runs *without* them watching: scheduled jobs, flows paused on approval, long-running research, webhooks firing overnight. When any of that needs a human decision, a heads-up, or a go/no-go, it needs a way to reach the operator **wherever they actually are** -- their phone, their laptop, their inbox -- not just the chat window they've long since closed.

This skill is that way. It owns three things:

1. **Reaching the operator.** Agents call `operator_ask` to put a question and wait for a reply, or `operator_notify` to send a one-way alert. Flows use the `ASK OPERATOR` primitive (same plumbing underneath).
2. **Configuring how the operator wants to be reached.** The LLM configures channels (Telegram chat id, Slack user id, etc.) and per-urgency routing via `operator_channel_config`. The operator can also do this themselves in the UI.
3. **The UI at `/admin/connections`.** One card per registered messaging or email connection, with live status, secure assistant-led setup and repair, refresh and disconnect controls. Routing remains managed through `operator_channel_config`.

Outcome: whoever is using the system (agent, flow, cron, webhook) has one function call and gets a human answer back regardless of which device the operator is on. Replies on any channel -- Telegram, Slack, email, or the in-app bell -- route back to the original asker and unblock them.

**Read this skill when:**

- You need the operator's input from a place they may not be watching
- The operator says "send my notifications to Telegram / Slack / ..." or "stop sending me critical alerts over Slack"
- You're debugging "the flow is stuck waiting for operator" or "why didn't I get that alert"
- You want to know what the UI actually does so you can point the operator there

**Do not** use `teammate` to reach the operator. Agent sessions and operator channels are separate surfaces.

---

## The mental model

One registry, many channels. The operator configures **which channels** they want to be reached on (Telegram, Slack, WhatsApp, email, the in-app bell) and **which urgencies** fan out to which channels. Every ask the system generates gets delivered to all configured channels in one go, and the first reply (on any channel) resolves it.

```
Agent / flow / cron / webhook
           │ operator_ask / operator_notify
           ▼
    operator_requests registry
           │ fans out
           ├─────────────► In-app bell (always mirrored)
           ├─────────────► Telegram  (if configured)
           ├─────────────► Slack     (if configured)
           └─────────────► ...any Arc channel plugin

Operator replies from any channel ────────► inbound_claim hook
                                              │ observes Reply metadata or
                                              │ the sole pending request
                                              ▼
                                      routes answer back to asker
                                      (flow resumes, agent unblocks, etc.)
                                              │
                                              └──► normal channel agent turn
```

Five facts worth internalising:

1. **In-app is always included.** Even if the operator routes notifications to Telegram, the in-app bell also flashes. This is deliberate -- audit trail + fallback when external channels are down.
2. **External messages belong to their channel conversation.** The delivered message is added as an assistant turn in the same session that receives later replies, with a line naming the chat and request it came from. The reply observer may also resolve a pending request, but the channel agent still sees the human turn and continues the conversation with the full context.
3. **An answer goes back to the chat that asked.** When a reply answers another chat's question, the answer is delivered to that chat, and the channel conversation gets a line saying so. If you are the channel conversation and see that line, the work happens in the asking chat: tell the operator in one short line where their reply went, and do not redo the work.
4. **A native reply goes to where the message came from.** Replying to one of these messages with the channel's own Reply (Telegram's Reply, a Slack thread, an email reply, a WhatsApp quote) reaches the chat that sent it, even for a notice or a question already answered, for as long as the question is open or, for a notice, a day. A plain message stays in the channel's own conversation.
5. **The channel conversation is told what is open.** When questions from other chats are waiting there, each turn lists them. If the operator's message answers one, pass it on with `operator_answer`; if it is not clear which, ask the operator which one they mean. Never guess.

---

## Tools you will use

### `operator_ask(question, context?, urgency?, reason?, timeoutMs?)`

Two-way. Posts the question to every configured channel and polls for a reply for up to ~60s.

Returns:
- `{ status: "answered", answer: "yes", answeredVia: "telegram" }` if the operator replied in time
- `{ status: "pending", requestId }` if not. End your turn: when the operator answers, on any channel, in the app or much later, the answer is delivered to this chat as a system message with the question and the answer, and you carry on from there. Do not poll and do not ask again.

Put your recommendation in `recommendation` and what happens if nobody answers in `context`: it shows under the question in the bell, in the organisation pop-up and on the live arc's **Needs you** card, which list the questions asked this way and nothing else. A journal entry that says `waiting` is work status, never a question to the operator; ask with `operator_ask`.

An ask with no `timeoutMs` expires after 24 hours. When it expires the chat is told nobody answered, so decide how to carry on without the answer.

Pass `options` (two to ten short choices) when the answer is one of a few: the operator gets buttons where the channel has them and a numbered list elsewhere, and a reply of the number or the choice's text picks it. Answering anywhere (a button, a reply, the app) settles the question everywhere; where the channel can edit, the message then shows the answer.

```
operator_ask({
  question: "The draft is ready. Send it?",
  urgency: "normal",   // or "urgent" (with reason) / "low"; legacy "critical" / "fyi" accepted for two releases
})
```

Choose the level by how much it matters, never by where you want it to go. **Urgent**: it should reach them now, whatever they are doing; give a one-line reason, which they see. **Normal**: most things. **Low**: for the record; they see it when they look.

### `questions(action, ...)`

Asks the operator questions and manages your open ones: `ask` (`urgency` `normal` or `urgent`). There is no quiet: whether a Normal question waits in the browser first or goes to their phone is their mode's choice. Also `list`, `update`, `replace`, `withdraw`, `answered_here` and `remind`. It returns at once, and the answer arrives in this chat. It acts only on questions this chat asked. `operator_ask` still works, and the old level words (`critical`, `fyi`, `quiet`) stay accepted for two releases.

### `operator_answer(requestId, answer)`

Only in a channel conversation (Telegram, Slack and the like) that lists open questions from other chats: passes the operator's answer, given here in their words, to the chat that asked. Use it only when you are sure which question the message answers.

### `operator_notify(message, urgency?, reason?)`

One-way. Fire-and-forget. Fans out the same way but does not wait. Returns `{ notified, channels }`. A notice that reaches in-app also shows in the bell, unread until the operator opens the bell.

```
operator_notify({
  message: "Daily report uploaded to Drive",
  urgency: "low",
})
```

**Use the verb to decide.** If you want a reply, `operator_ask`. If you just want them to see it, `operator_notify`. Do not call `operator_ask` when you do not actually need an answer -- it blocks and creates a pending registry row.

### `operator_open_chat(prompt, message?, agentId?, buttonLabel?)`

One-way **in-app nudge**. Drops a one-click notification into the operator's bell that, when clicked, opens a **fresh chat** with `agentId` (defaults to the main agent) and auto-sends `prompt` as their first message. The row stays in the bell until they click it or dismiss it.

```
operator_open_chat({
  message: "Learn about the new memory systems",                         // shown in the bell
  prompt:  "Explain the new memory systems layout and how I can use it?", // sent into the chat
})
```

Use this to *guide* the operator into a conversation rather than just telling them something — onboarding nudges, "want to try the new X?", "review what changed". Unlike `operator_notify`, this is **in-app only**: there's no clickable chat on Telegram/email, so it never fans out to external channels. It does not wait for a reply.

> Server-side, the same notification is available to platform/migration code as `notifyOpenChat({ prompt, message?, agentId?, buttonLabel? })` in `operatorChannel.ts` — use that to nudge users after an upgrade or feature rollout.

Moved from the base prompt (nano-misc) on 2026-11-07.

- Want to *nudge* the operator into a specific chat — surface a new feature, offer a walk-through, "want to try X?" → `operator_open_chat({ prompt, message?, agentId? })` drops a one-click notification in their bell that opens a fresh chat (default `main`) and auto-sends `prompt`. In-app only, one-way. Detail above.

### `operator_channel_config({ action, ... })`

Reads and writes the operator's channel configuration through the platform state-path resolver, with automatic recovery from the legacy home-tree file. Use this when the operator tells you to set up, change or remove a channel. The registry stays separate from `1p.json` because that config has a strict schema.

Actions:
- `get` -- return current config (channels + routing)
- `set` -- merge channel targets and/or routing arrays into the config
- `clear` -- remove a channel
- `test` -- send a fixed test message on one channel and report whether it was delivered. It is a configuration check: it cannot carry your text and it is not a way to message the operator. To tell the operator something, use `operator_notify`; to get an answer, use `operator_ask`.

```
operator_channel_config({
  action: "set",
  channels: { telegram: { chat_id: "123456789" } },
  routing: { critical: ["telegram", "slack", "in-app"], normal: ["telegram", "in-app"] },
})
```

**Multiple targets per channel.** A channel can have several contacts -- e.g. two Telegram chats for personal vs work, or multiple emails. Send an array instead of a single object: `{ telegram: [{ chat_id: "111", label: "personal" }, { chat_id: "222", label: "work" }] }`. All targets receive the fan-out; any reply from any of them resolves the request.

---

## Writing the message -- format for the widget, not for JSON

**A good question card.** The question is one line. Your recommendation goes in `recommendation`, which the card shows as its own button, not in the context. The context is one to three short lines, each on its own line: what it is about, and what happens with no answer. A link goes on a line of its own. A card about something the person must read or open (a plan, a file, a page, a chat) links straight to it, so they can act from the card on any device. No internal ids, branch names or file paths.

```
question: Ship tonight's beta with the new Apps page?
recommendation: Yes, ship it
context:
The Apps page now opens apps your agents make, not only Arc's own.
With no answer by 22:00, it waits for tomorrow's release.
https://example.com/changes/42
```

**"Explain more" is not an answer.** When the person presses it, explain the question in plain words in the chat that asked, and leave the question open on their Now page.

Every operator-facing string you pass (`question`, `context`, `operator_notify`'s
`message`, and any option labels/descriptions on a prompt) is rendered **verbatim**
in the in-app widget and forwarded as-is to Telegram / Slack / email. It is NOT
re-parsed as a JSON string, so escape sequences are shown literally.

So write it the way it should READ, with real characters:

- **Real line breaks, not `\n`.** Press a newline / use an actual blank line
  between paragraphs. A literal `\n\n` renders as the four characters `\n\n`, not
  a gap.
- **Real Unicode, not `\uXXXX`.** Write `→`, `—`, `•`, `…` directly. A literal
  `→` renders as `→`, not an arrow.
- **No tabs-as-`\t`, no escaped quotes.** Same reason.

If you find yourself typing a backslash followed by a letter to mean a control
character, stop -- that backslash will be shown to the operator. When in doubt,
picture the string dropped straight into the chat bubble: that is exactly what the
operator sees. (Keep the prose plain too -- operator names and labels, no raw
config keys or IDs; see the operator-language preference.)

---

## The UI -- `/admin/connections`

It is Admin > Communications > Connections. It shows one card per registered messaging or email connection, including account status and recent activity. The operator can refresh all statuses, start secure assistant-led setup for an unconfigured channel, expand account details, or disconnect an account.

**When to send them to the UI** vs running the tool yourself:

- The operator says "I'll set it up" -> point them at `/admin/connections` and stop. They don't want an agent asking for their chat id one field at a time.
- The operator says "configure it for me" / "set my Telegram chat to X" / "route critical alerts to Slack" -> use `operator_channel_config` directly.
- Routing and urgency remain managed through `operator_channel_config`; the Connections page is the connection surface.

---

## When you come from Flowdown

Flowdown's `ASK OPERATOR` primitive is wired to this system automatically. When a flow suspends on `ASK OPERATOR`, the engine calls `operator_ask` under the hood with `source: { kind: "flow", runId, dispatchId, stepName }`. The operator's reply (from any channel) is routed back to `engine.respondToWait`, which resumes the flow with the answer in `operatorResponse`.

A flow needs the `channel:operator` capability declared in its `## Requires` block before the linter accepts `ASK OPERATOR`:

```markdown
## Requires

- channel:operator
```

The capability is satisfied iff the operator has at least one channel configured. If they have not, the linter will fail the flow -- tell them to configure Telegram / Slack / in-app via `/admin/connections` or via `operator_channel_config`.

---

## Connecting individual channels

The operator-channel layer uses Arc's existing channel plugins. Load `config-channels` before setting up a channel or writing runtime `channels.*` config; it carries the shared credential and inbound-policy rules. Then load any specialist connect skill and follow it alongside those shared rules. Channel credentials do not go through `operator_channel_config`; once the account is credentialled, point `operator_channel_config` at it.

Supported channels on the current Arc build (others exist in the codebase but the runtime doesn't expose a send function to plugins):

| Channel | Channel-plugin setup | Target to save in operator config |
|---------|---------------------|-----------------------------------|
| `in-app` | No setup -- always available | Nothing to configure; mirrored automatically on every send |
| `push` | The Sidekick phone apps (iOS, Android). The person turns notifications on in the app; there is nothing to set up here | Nothing to configure; a phone registers itself |
| `telegram` | Configure a Telegram bot in the runtime config. Ask the operator for their Telegram chat id (DM `@userinfobot` on Telegram to find it). | `{ chat_id: "<numeric id>", label?: "…", account?: "<bot>" }` |
| `slack` | **Read `slack-connect` first** for the guided workspace app, manifest and token setup | `{ user_id: "U0…", label?: "…", account?: "<workspace>" }` |
| `whatsapp` | **Read the `whatsapp-connect` skill first** -- it walks through QR setup and security policy | `{ jid: "<number>@c.us", label?: "…", account?: "…" }` |
| `signal` | Configure Signal account in the runtime config | `{ to: "<phone or UUID>", label?: "…" }` |
| `discord` | Configure Discord account in the runtime config | `{ user_id: "…", label?: "…", account?: "…" }` |
| `imessage` | Requires a macOS/BlueBubbles bridge that exposes the iMessage channel plugin | `{ to: "<phone or Apple ID>", label?: "…" }` |
| `line` | Configure LINE account in the runtime config | `{ user_id: "…", label?: "…" }` |
| `email` | **Read the `email-connect` skill first** -- it walks through Gmail / Fastmail / iCloud / Outlook / Proton / custom IMAP+SMTP setup with app-password guidance and SecretRef-backed credentials | `{ to: "<address>", label?: "…", account?: "<accountId>" }` |

If the operator says "set up X", first ask what they have ready (credentials, account, target id), then load `config-channels`. If a per-channel skill exists for X, such as `slack-connect`, `whatsapp-connect` or `email-connect`, load it before touching the config.

---

## Routing and urgency

Three tiers -- labelled **Urgent / Normal / Quiet** in the UI, `critical` / `normal` / `fyi` in the config. Each tier is an array of channel ids. A fourth `default` tier exists as a fallback if a specific tier is empty, but the UI writes directly into the three named tiers and you usually don't need `default`.

- `critical` -- wake-me-up asks. Fan out to every channel the operator wants reachable after hours.
- `normal` -- working-hours visibility. Most asks land here.
- `fyi` -- quiet. Often just the in-app bell.

In-app is always silently appended to every tier's list by the outbound layer. You do not need to include it manually; it is there whether you list it or not. This guarantees an audit trail + a local fallback when an external channel is down.

`push`, the Sidekick phone apps' notification, joins on its own when a phone is registered, so the person hears on their phone with the app closed: everything `critical`, a `normal` question that waits for an answer, and nothing `fyi`. A quiet question reaches the phone at its reminder. List `push` in a tier only to send that tier's notices to the phone too. The notification says who asks and "Needs your answer", never the question's text unless both the person and the instance turned previews on (`gateway.push.allowPreviews`), because it passes through Apple and Google; so a missed-alert check on a phone starts with whether the app has notifications on and whether a request listed `push` among its channels.

```
operator_channel_config({
  action: "set",
  routing: {
    critical: ["telegram", "slack", "in-app"],
    normal:   ["telegram", "in-app"],
    fyi:      ["in-app"],
  },
})
```

---

## When replies come in

You do not write the reply-matching code. Every external prompt is recorded as an assistant turn in the channel's canonical agent session, and every inbound reply continues that normal conversation. A reply observer separately resolves a pending request when the answer is unambiguous:

1. A provider-native Reply to the delivered message selects that exact request.
2. An ordinary new message, one that replies to nothing, selects the request only when exactly one recent pending request was delivered to that channel, account and conversation. A Reply to any other message is about that message and answers nothing.
3. If several requests are pending, the operator must use the channel's Reply feature on the intended message. The observer does not guess, but the message still reaches the channel agent as an ordinary turn.
4. A choice button answers only the question it belongs to, and only while that question is open; on Telegram a press on a closed question shows `✅ <answer>` or `⌛` over the chat, and on Slack as a reply only the operator sees. A press on any other button, such as one you sent with the message tool, answers no question: it reaches the channel agent as the button's value.

A question sent to a channel with a native Reply (Telegram, Slack, WhatsApp, Discord) ends with a ↩︎ mark on its own line, unless it carries choice buttons; a notice carries none. Native Reply is the reliable way to pick among concurrent asks. Messages carry no visible correlation marker.

An answer typed in the bell settles the request directly.

---

## Debugging

| Symptom | Check |
|--------|-------|
| Flow stuck waiting for operator, operator says they saw nothing | `/admin/connections` -> Pending requests. If the row is there but channels list is empty, no channel is configured. If channels are listed, test each one. |
| Operator replied on Telegram but the flow did not resume | If several requests were pending, check that they used Telegram Reply on the intended prompt. An ordinary message resolves only the sole pending request in that conversation. |
| `operator_ask` returned `pending` but the operator claims they answered | Check `operator.getRequest({ requestId })`. If status is still `pending`, the inbound never reached the plugin. Check the per-channel inbound log. |
| `channel:operator` capability check failing on a flow | The operator has no configured channels. Tell them to add at least one (`/admin/connections`). |
| Pending-request count growing with no replies | Agent is over-asking. Consider whether `operator_notify` is more appropriate, or batch questions. |

---

## What NOT to do

- Do not call `operator_ask` in a tight loop. It is a human interaction surface.
- Do not use `operator_notify` for things that need a reply -- they will be lost.
- Do not write directly to the `operator_requests` SQLite table. Use the tools / runtime methods.
- Do not add visible request IDs or correlation markers to channel messages. The runtime uses delivery metadata and conversation-scoped pending state.
- Do not fall back to `teammate` to reach the operator.
