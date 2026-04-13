---
name: communication
description: "How agents reach the operator and how the operator reaches agents. Covers operator_ask / operator_notify / operator_channel_config, the unified channel routing across Telegram / Slack / WhatsApp / email / in-app, and how to connect each channel. Read this any time you need to contact the human operator or set up a new messaging channel."
metadata:
  openclaw:
    emoji: "📨"
    always: false
tier: core
tags: [communication, operator, messaging, channels, telegram, slack, whatsapp, routing, notifications]
disable-model-invocation: true
---

# Communication

## Objective

There is one unified way for anything in the system -- an agent, a Flowdown flow, a cron job, a webhook -- to reach the human operator. This skill tells you how to use it, how it is configured, and which per-channel skill to read when the operator wants to connect a new channel.

**Read this skill when:**

- You need to ask the operator a question and get a reply
- You need to send the operator a notification (no reply needed)
- The operator says "set up Telegram / Slack / WhatsApp / email / ..." or "route my notifications to X"
- You want to understand where operator replies come from, or why a flow is stuck "waiting for operator"
- You are debugging a missing message or an undelivered notification

**Do not** use `teammate_message(toAgentId: "operator")` -- that path is removed. The tool now rejects it with a pointer back here.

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
           └─────────────► ...any OpenClaw channel plugin

Operator replies from any channel ────────► inbound_claim hook
                                              │ matches #OP-<token>
                                              ▼
                                      routes answer back to asker
                                      (flow resumes, agent unblocks, etc.)
```

Two facts worth internalising:

1. **In-app is always included.** Even if the operator routes notifications to Telegram, the in-app bell also flashes. This is deliberate -- audit trail + fallback when external channels are down.
2. **The token (`#OP-<token>`) is how replies are correlated.** When an external channel carries an outbound ask, the message text contains a token. When the operator replies, the inbound hook scans for that token and swallows the message so the normal agent pipeline never sees it.

---

## Tools you will use

### `operator_ask(question, context?, urgency?, timeoutMs?)`

Two-way. Posts the question to every configured channel and polls for a reply for up to ~60s.

Returns:
- `{ status: "answered", answer: "yes", answeredVia: "telegram" }` if the operator replied in time
- `{ status: "pending", requestId }` if not -- then `operator.getRequest({ requestId })` (UI-side) or waiting on the source callback (flow-side) delivers the eventual answer

```
operator_ask({
  question: "The draft is ready. Send it?",
  urgency: "normal",   // or "critical" / "fyi"
})
```

Use `urgency: "critical"` for things that should wake the operator (fans out to every urgent-tier channel they configured). Use `"fyi"` for things that just want to be seen eventually.

### `operator_notify(message, urgency?)`

One-way. Fire-and-forget. Fans out the same way but does not wait. Returns `{ notified, channels }`.

```
operator_notify({
  message: "Daily report uploaded to Drive",
  urgency: "fyi",
})
```

**Use the verb to decide.** If you want a reply, `operator_ask`. If you just want them to see it, `operator_notify`. Do not call `operator_ask` when you do not actually need an answer -- it blocks and creates a pending registry row.

### `operator_channel_config({ action, ... })`

Reads and writes the operator's channel configuration in `~/.openclaw/openclaw.json` under `"operator"`. Use this when the operator tells you to set up / change / remove a channel.

Actions:
- `get` -- return current config (channels + routing)
- `set` -- merge channel targets and/or routing arrays into the config
- `clear` -- remove a channel
- `test` -- send a test notification on one channel and report whether it was delivered

```
operator_channel_config({
  action: "set",
  channels: { telegram: { chat_id: "123456789" } },
  routing: { default: ["telegram", "in-app"], critical: ["telegram", "slack", "in-app"] },
})
```

There is also an equivalent UI at `/manage/communication` -- the operator can do all of this themselves. Point them there if they prefer.

---

## When you come from Flowdown

Flowdown's `ASK OPERATOR` primitive is wired to this system automatically. When a flow suspends on `ASK OPERATOR`, the engine calls `operator_ask` under the hood with `source: { kind: "flow", runId, dispatchId, stepName }`. The operator's reply (from any channel) is routed back to `engine.respondToWait`, which resumes the flow with the answer in `operatorResponse`.

A flow needs the `channel:operator` capability declared in its `## Requires` block before the linter accepts `ASK OPERATOR`:

```markdown
## Requires

- channel:operator
```

The capability is satisfied iff the operator has at least one channel configured. If they have not, the linter will fail the flow -- tell them to configure Telegram / Slack / in-app via `/manage/communication` or via `operator_channel_config`.

---

## Connecting individual channels

The operator-channel layer uses OpenClaw's existing channel plugins. Each channel plugin has its own setup (auth, QR codes, account credentials, etc.) -- you do NOT set that up through `operator_channel_config`. You set it up via the channel's own skill or OpenClaw config, and then you point `operator_channel_config` at the credentialled account.

| Channel | Setup path | Target field to save in operator config |
|---------|-----------|----------------------------------------|
| in-app | No setup -- always available | Nothing to configure; enabled implicitly |
| Telegram | Configure a Telegram bot account in OpenClaw config; ask the operator for their Telegram chat id (they can DM `@userinfobot` to find it) | `{ chat_id: "<numeric id>" }`, optionally `account` |
| Slack | Configure a Slack account in OpenClaw config | `{ user_id: "U0...", account: "<workspace>" }` |
| WhatsApp | **Read the `whatsapp-connect` skill** -- it walks through QR setup and policy | `{ jid: "<number>@c.us" }` |
| Signal | Configure Signal account in OpenClaw config | `{ to: "<phone or UUID>" }` |
| Email | Requires OpenClaw mail-receive configuration for inbound replies | `{ address: "op@example.com" }` |
| Discord | Configure Discord account in OpenClaw config | `{ user_id: "...", account: "..." }` |
| Matrix / Feishu / Google Chat / Teams / LINE / iMessage / BlueBubbles / Nostr / Mattermost / IRC | Each has its own channel plugin config | See the plugin's config schema |

If the operator says "set up X", first ask what they have ready (credentials, account, target id). If a per-channel skill exists for X, read it before touching the config. For anything beyond the list above, look at OpenClaw's `channels.<name>` config section for field shapes.

---

## Routing and urgency

Four tiers: `default`, `critical`, `normal`, `fyi`. Each tier is an array of channel ids.

- `default` is the fallback when a specific tier is empty.
- `critical` should include all channels the operator wants to be woken up on.
- `normal` is for work-day-visibility asks.
- `fyi` is the quietest tier -- often just in-app.

In-app is always silently appended to every tier's list by the outbound layer. You do not need to include it manually; it is there whether you list it or not.

```
operator_channel_config({
  action: "set",
  routing: {
    default:  ["telegram", "in-app"],
    critical: ["telegram", "slack", "in-app"],
    normal:   ["telegram", "in-app"],
    fyi:      ["in-app"],
  },
})
```

---

## When replies come in

You do not write the reply-matching code. The plugin registers an `inbound_claim` hook at init time that scans every incoming channel message for `#OP-<token>`. If matched, the text gets routed to the registry and the message is swallowed before it reaches any agent pipeline. This means:

- You will never see a stray operator reply appear as a normal inbound message in your chat
- An operator answering a question on Telegram does NOT also trigger your agent on Telegram

If the operator replies via the in-app UI, no token is needed -- the Communication page posts directly to `operator.respondToRequest` with the request id.

---

## Debugging

| Symptom | Check |
|--------|-------|
| Flow stuck waiting for operator, operator says they saw nothing | `/manage/communication` -> Pending requests. If the row is there but channels list is empty, no channel is configured. If channels are listed, test each one. |
| Operator replied on Telegram but the flow did not resume | Look at the inbound message -- did it contain the `#OP-<token>`? Forwarding or quote-stripping can remove it. Ask them to reply directly. |
| `operator_ask` returned `pending` but the operator claims they answered | Check `operator.getRequest({ requestId })`. If status is still `pending`, the inbound never reached the plugin. Check the per-channel inbound log. |
| `channel:operator` capability check failing on a flow | The operator has no configured channels. Tell them to add at least one (`/manage/communication`). |
| Pending-request count growing with no replies | Agent is over-asking. Consider whether `operator_notify` is more appropriate, or batch questions. |

---

## What NOT to do

- Do not call `operator_ask` in a tight loop. It is a human interaction surface.
- Do not use `operator_notify` for things that need a reply -- they will be lost.
- Do not write directly to the `operator_requests` SQLite table. Use the tools / gateway methods.
- Do not construct `#OP-<token>` strings yourself. The registry owns tokens.
- Do not fall back to `teammate_message` to reach the operator -- that path is gone.
