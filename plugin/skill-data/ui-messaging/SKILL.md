---
name: ui-messaging
description: "The Messaging page (/manage/messaging): every registered messaging and email connection, its live status, and connect, disconnect and test controls. The config-channels skill covers shared setup; email-connect and the channel-specific skills carry each connection's details."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F4AC"
disable-model-invocation: true
---

# Messaging (/manage/messaging)

A card for every registered messaging or email connection the assistant can use, with its live status and connect, disconnect and test controls. The list comes from the installed channel catalogue, so extension channels appear without this skill needing a fixed list. Talk to the operator about "which apps your assistant is reachable on", not channels and accounts, unless they go technical.

## Acting on this page

- **Read status.** The page shows each channel's live connection state; report which channels are live and which need attention. The operator already sees the cards, so lead with what is wrong or missing.
- **Set one up.** The `config-channels` skill carries shared setup. The `email-connect` skill owns email, and each chat or voice channel's own skill carries its specifics, including the `channel-telegram`, `channel-whatsapp`, `channel-webchat` and `channel-voice` skills. Walk the operator through it.
- **Disconnect** is the page's logout control.

## The boundary (partial coverage)

Connecting finishes with a step only the operator can do in their browser or on their phone, such as scanning a WhatsApp QR, completing a sign-in or securely supplying an email app password or bot token. You can prepare everything and explain the step, but you cannot provide their credential or sign in for them. Be plain about where your part ends.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/settings/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Voice settings -- `/settings/voice`
- Contacts -- `/manage/contacts`
- Alerts -- `/manage/alerts`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `config-channels` skill -- the channels setup surface.
- The `email-connect` skill -- personal inboxes and send-only email services.
- The `channel-telegram`, `channel-whatsapp`, `channel-webchat`, and `channel-voice` skills -- per-channel specifics and behaviour.
