---
name: ui-messaging
description: "The Messaging page (/manage/messaging): which chat apps the assistant is connected to (Telegram, WhatsApp, email, Discord, Signal, iMessage, LINE, in-app), their connection status, and connect/disconnect/test. Load config-channels to set one up, and the per-channel skill (channel-telegram, channel-whatsapp, ...) for that channel's specifics."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F4AC"
disable-model-invocation: true
---

# Messaging (/manage/messaging)

A card per messaging channel the assistant can talk through -- Telegram,
WhatsApp, email, Discord, Signal, iMessage, LINE, and the in-app channel -- with
its connection status and connect / disconnect / test controls. Talk to the
operator about "which apps your assistant is reachable on", not channels and
accounts, unless they go technical.

## Acting on this page

- **Read status.** The `channels.status` gateway read backs the cards (the page
  probes connectivity). Use it to tell the operator which channels are live and
  which need attention; the operator already sees the cards, so lead with what
  is wrong or missing.
- **Set one up.** Load `config-channels` for the setup procedure, plus the
  channel's own skill for its specifics: `channel-telegram`, `channel-whatsapp`,
  `channel-webchat`, `channel-voice`. Walk the operator through it.
- **Disconnect** is the page's logout control (`channels.logout`).

## The boundary (partial coverage)

Connecting a channel finishes with a step only the operator can do in their
browser or on their phone -- scanning a WhatsApp QR, completing an OAuth sign-in,
entering a bot token. You can prepare everything and explain the step, but you
cannot scan the code or sign in for them. Be plain about where your part ends.

## Deep material

- `config-channels` -- the channels config surface and setup flow.
- `channel-telegram` / `channel-whatsapp` / `channel-webchat` / `channel-voice`
  -- per-channel specifics and behaviour.
