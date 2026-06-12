---
name: ui-messaging
description: "The Messaging page (/manage/messaging): which chat apps the assistant is connected to (Telegram, WhatsApp, email, Discord, Signal, iMessage, LINE, in-app), their connection status, and connect/disconnect/test. The config-channels skill sets one up; the per-channel skills (channel-telegram, channel-whatsapp, channel-webchat, channel-voice) cover each channel's specifics."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F4AC"
disable-model-invocation: true
---

# Messaging (/manage/messaging)

A card per messaging channel the assistant can talk through -- Telegram, WhatsApp, email, Discord, Signal, iMessage, LINE, and the in-app channel -- with its connection status and connect / disconnect / test controls. Talk to the operator about "which apps your assistant is reachable on", not channels and accounts, unless they go technical.

## Acting on this page

- **Read status.** The page shows each channel's live connection state; report which channels are live and which need attention. The operator already sees the cards, so lead with what is wrong or missing.
- **Set one up.** The `config-channels` skill carries the setup procedure, and each channel's own skill carries its specifics: the `channel-telegram` skill, the `channel-whatsapp` skill, the `channel-webchat` skill, the `channel-voice` skill. Walk the operator through it.
- **Disconnect** is the page's logout control.

## The boundary (partial coverage)

Connecting a channel finishes with a step only the operator can do in their browser or on their phone -- scanning a WhatsApp QR, completing an OAuth sign-in, entering a bot token. You can prepare everything and explain the step, but you cannot scan the code or sign in for them. Be plain about where your part ends.

## Deep material

- The `config-channels` skill -- the channels setup surface.
- The `channel-telegram`, `channel-whatsapp`, `channel-webchat`, and `channel-voice` skills -- per-channel specifics and behaviour.
