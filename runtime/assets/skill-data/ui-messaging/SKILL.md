---
name: ui-messaging
description: "The messaging apps on the Connections page (/admin/connections), which was the Messaging page: every messaging and email connection with its live status, setup, test and disconnect. Load when the operator wants to connect, check or remove Telegram, Slack, Discord, WhatsApp, email or another channel, or asks why one is off."
tags: [messaging, channels, channel, registered, secure, telegram, whatsapp, email, signal, connect, disconnect, refresh, test, status, controls, shared, assistant-led, specific, off, switched-off, plugin-settings, set-up, repair, idle, error, not-set-up, messages-no-flow-handles, go-to-the-agent, go-nowhere, unclaimed, inbound-filters, accounts]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F4AC"
disable-model-invocation: true
---

# Messaging apps, on Connections (/admin/connections)

In the sidebar: Admin → Communications → Connections, under Messaging apps; `/admin/channels`, its old address, still leads there. A card for every registered messaging or email connection the assistant can use, with live status, secure assistant-led setup, refresh, test and disconnect controls. A line above the cards counts what is connected, the accounts and the channels, and **Re-check** re-checks every connection. The list comes from the installed channel catalogue, so extension channels appear without this skill needing a fixed list. Talk to the operator about "which apps your assistant is reachable on", not channels and accounts, unless they go technical.

## Acting on this page

- **Read status.** A card wears its best account's state: **Connected**, **Idle** (set up but not running), **Error**, **Not set up** or **Off**. A card with an error opens by itself, and an open card lists its accounts, each with its own state, a **default** tag, when it last had activity, and the last error. Report which channels are live and which need attention. The operator already sees the cards, so lead with what is wrong or missing.
- **Where unclaimed messages go.** Each account has **Messages no flow handles**, a choice between **go to the agent** (the default) and **go nowhere**, saved as soon as it is changed; the line beside it says whether that is the default or set for the whole channel, and lists any inbound filters (an email account with none says so). It matters when a flow is meant to own a channel's messages: "go nowhere" drops what no flow picks up.
- **Set one up.** A card with nothing set up has **Set up**, and a card in error has **Repair**; either opens the side panel with the request already written. The `config-channels` skill holds shared channel setup and policy rules; the `slack-connect` skill covers Slack, the `whatsapp-connect` skill WhatsApp and the `email-connect` skill email. For other registered channels, use the catalogue-provided setup details alongside the `config-channels` skill. Walk the operator through it.
- **A channel the plugin settings keep off.** Its card says so in one of two ways. "Switched off on this installation. Setting it up switches it on." means **Set up** switches the channel on first (it reads "Switching on…", and Arc restarts for a moment) and then hands setup to you. **Off**, with "Off on this installation." and the reason (its plugin is not on the list of allowed plugins, is blocked or switched off in the plugin settings, or plugins are switched off on this installation), offers no Set up, Repair or Test; opened, the card says "Setup cannot switch this channel on. It needs a change to this installation's plugin settings." That change is the operator's decision: tell them which reason the card gives and leave it to them.
- **Test one.** A connected card offers **Test**, which sends a message through the operator alert path -- the same check the Alerts page runs. It appears only on the channels that path can reach (Telegram, Slack, WhatsApp, Signal, Discord, LINE), so email has no Test button. A failure names the reason; read it back to the operator rather than repeating the test.
- **Disconnect**, on each account of an open card, is the page's logout control. It asks "Disconnect this account?" first; the operator can reconnect later with Set up. For an email inbox it removes the inbox's entry; for a token app it clears the tokens and keeps its other settings. A token set in the environment stays until whoever set it takes it away. An app with no logout of its own shows **Disconnect with assistant** instead, which hands the removal to you: use `config-channels`, and confirm before you remove anything.

## The boundary (partial coverage)

Connecting finishes with a step only the operator can do in their browser or on their phone, such as scanning a WhatsApp QR, completing a sign-in or securely supplying an email app password or bot token. You can prepare everything and explain the step, but you cannot provide their credential or sign in for them. Be plain about where your part ends.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connections, the same state beside every other account -- `/admin/connections`
- Voice & Audio (Routing & Models) -- `/admin/routing/other/voice`
- Contacts -- `/manage/contacts`
- Alerts -- `/admin/alerts`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Deep material

- The `config-channels` skill -- the channels setup surface.
- The `slack-connect` skill -- Slack app creation, manifest updates, tokens and repair.
- The `email-connect` skill -- personal inboxes and send-only email services.
- The `channel-telegram`, `channel-whatsapp`, `channel-webchat`, and `channel-voice` skills -- per-channel reply formatting and turn behaviour.
