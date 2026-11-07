---
name: slack
description: "Operate Slack through the message tool: send, read, edit, delete and download messages; use threads, reactions and pins; and inspect members or emoji. Activate for Slack posts, DMs, replies, reactions, pins, message history or other Slack actions."
tier: deferred
tags: [slack, chat, message, channel, thread, react, pin, team]
metadata: { "player-one": { "summary": "Operating Slack through the `oc_message` tool: sending, reading, editing, deleting and downloading messages, threads, reactions, pins, members and emoji. For any Slack post, DM or history task once Slack is connected; connecting or repairing it is `slack-connect`.", "emoji": "💬", "requires": { "config": ["channels.slack"] } } }
allowed-tools: ["message"]
---

# Slack via `oc_message`

Use the unified `oc_message` tool. Player One does not expose a separate `slack` tool.

## Rules

- Always pass `channel: "slack"`.
- Follow the live tool schema and action hints. Available actions depend on `channels.slack.actions.*`, so do not assume every action is enabled.
- Prefer stable Slack IDs. Send targets are `channel:<id>` or `user:<id>`; a bare `U…` user id is read as `user:<id>` and a bare `C…`, `G…` or `D…` id as a channel. Message actions use `channelId` and `messageId`.
- Buttons go in `interactive`; the `message` text shows above them. They need Slack interactive replies on; `channel-slack` has the conditions.
- A Slack `messageId` or `threadId` is its timestamp, such as `1712023032.1234`. Reuse the exact IDs supplied in message context.
- Keep a reply in the current thread unless the user asks for a top-level post. Pass another thread's timestamp as `threadId` when targeting it explicitly.
- Pass `accountId` when more than one Slack workspace is connected.
- An authorised outbound `user:<id>` send does not check inbound `dmPolicy` or `allowFrom`, so it does not prove inbound DMs work. Slack DMs never need an `@mention`.
- Resolve ambiguous targets before editing, deleting, pinning or reacting. Confirm an unclear delete.

## Basic send

```json
{
  "action": "send",
  "channel": "slack",
  "to": "channel:C123",
  "message": "Hello from Player One"
}
```

If Slack reports `missing_scope`, do not retry in a loop. The app manifest or installation is stale; ask the operator to update the manifest, reinstall the app, then reconnect it through Player One's Slack setup. If Slack reports `not_in_channel`, ask them to invite the app to that channel.
