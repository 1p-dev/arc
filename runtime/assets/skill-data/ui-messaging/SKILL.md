---
name: ui-messaging
description: "The Messaging page (/admin/channels): every messaging and email connection with its live status, setup, test and disconnect. Load when the operator wants to connect, check or remove Telegram, Slack, WhatsApp, email or another channel; config-channels and the channel skills hold each connection's details."
tags: [messaging, channels, channel, registered, secure, telegram, slack, whatsapp, email, discord, signal, connect, disconnect, refresh, test, status, controls, shared, assistant-led, specific]
parent: ui-admin
metadata:
  easy:
    emoji: "\U0001F4AC"
disable-model-invocation: true
---

# Messaging (/admin/channels)

In the sidebar: Admin → Communications → Messaging. A card for every registered messaging or email connection the assistant can use, with live status, secure assistant-led setup, refresh, test and disconnect controls. The list comes from the installed channel catalogue, so extension channels appear without this skill needing a fixed list. Talk to the operator about "which apps your assistant is reachable on", not channels and accounts, unless they go technical.

## Acting on this page

- **Read status.** The page shows each channel's live connection state; report which channels are live and which need attention. The operator already sees the cards, so lead with what is wrong or missing.
- **Set one up.** Load `config-channels` for shared channel setup and policy rules. Load `slack-connect` for Slack, `whatsapp-connect` for WhatsApp and `email-connect` for email. For other registered channels, use the catalogue-provided setup details alongside `config-channels`. Walk the operator through it.
- **A channel plugin settings keep off.** `channels.status` gives such a channel `disabledReason` (`not_in_allowlist`, `denylist`, `disabled_in_config` or `plugins_disabled`). When it also carries `enablePatch`, the card says setting it up switches it on, and Set up writes that patch (`channels.<id>.enabled: true`, which restarts the gateway) before handing setup to you. Without it the card reads "Off on this installation" and offers no Set up: changing the plugin settings is the operator's decision, so name the setting and leave it to them.
- **Test one.** A connected card offers **Test**, which sends a message through the operator alert path -- the same check the Alerts page runs. It appears only on the channels that path can reach (Telegram, Slack, WhatsApp, Signal, Discord, LINE), so email has no Test button. A failure names the reason; read it back to the operator rather than repeating the test.
- **Disconnect** is the page's logout control.

## The boundary (partial coverage)

Connecting finishes with a step only the operator can do in their browser or on their phone, such as scanning a WhatsApp QR, completing a sign-in or securely supplying an email app password or bot token. You can prepare everything and explain the step, but you cannot provide their credential or sign in for them. Be plain about where your part ends.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Provider settings](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Voice settings -- `/admin/voice`
- Contacts -- `/manage/contacts`
- Alerts -- `/admin/alerts`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `config-channels` skill -- the channels setup surface.
- The `slack-connect` skill -- Slack app creation, manifest updates, tokens and repair.
- The `email-connect` skill -- personal inboxes and send-only email services.
- The `channel-telegram`, `channel-whatsapp`, `channel-webchat`, and `channel-voice` skills -- per-channel reply formatting and turn behaviour.
