---
name: comms-router
description: "Routes any reach a person request to the one skill that does it. Use whenever the operator says send, email, message, notify, contact, reach, DM, text or get hold of someone, asks to set up their inbox, or asks which channels are connected. The main job: a plain send an email goes to the native email path, never the Google Workspace OAuth dance."
tier: core
tags: [communication, routing, map, send, email, message, notify, contact, reach, dm, text, telegram, slack, whatsapp, inbox, gmail, alerts, channels]
metadata:
  player-one:
    emoji: "📤"
    always: false
    summary: "Router for reaching a person: write, draft, send or reply to an email (email-send with the email-draft card), message, DM or text someone on Telegram, Slack or WhatsApp (oc_message), notify, alert or ask the operator and choose where their notifications go (communication), connect an inbox or Gmail (email-connect), connect Slack (slack-connect), the Google APIs for Gmail search or labels (google-workspace). A plain email send, or a draft to edit before it goes, never takes the Google Workspace route."
---

# Comms Router — how to reach a person

A thin map. When a request is about getting a message *to a human* -- the operator or anyone else -- this names the skills that own it. Load every skill its row names in one `skills_load` call and stop here; this router holds none of their steps.

## The one rule that fixes the common failure

**"Send me an email" / "email this to X" is a native-email job, not a Google Workspace job.** Player One sends mail through the operator's own connected inbox. Do **not** load `google-workspace` (gws) for a plain send: sending through the Gmail API needs the operator's own Google login connected, which few have, and the connected inbox already sends. Route plain sends to **`email-send`**.

`gws` is only for the Google *APIs* (Drive, Sheets, Docs, Calendar, and Gmail read/search/labels) on an account already connected to a service. It is never the answer to "send an email".

## Which skill owns what

| The request | Load in one call |
|---|---|
| "Email me X", "send an email to Frank", "reply to that email", from the web chat | `email-send` and `email-draft` (the draft card), and the operator's writing-style skill when they have one |
| The same from a channel, or a scheduled or automated send | `email-send` |
| "Message Frank on Telegram / Slack / WhatsApp" (a person, on a connected channel) | no skill: `tools_load` the `oc_message` tool and send on that channel |
| "Connect my email", "set up my Gmail", "add my inbox" | `email-connect` |
| "Connect Slack", "create the Slack app", "update Slack permissions", "reconnect Slack" | `slack-connect` |
| "Notify me", "alert me", "ask me when X", "which channels am I on?" (system → operator) | `communication` |
| "Send my notifications to Telegram / Slack / WhatsApp", "ping me on Slack instead" | `communication` |
| Gmail read/search/labels, Drive, Sheets, Docs, Calendar -- the Google APIs | `google-workspace` and `gws-shared` |
| A send through the Gmail API, only when the operator asks for it and their Google login is connected | `google-workspace`, `gws-shared` and `gws-gmail-send` |

Pick the row that matches and load its skills together. Each owns its own contract, tone, and steps -- this router does not repeat them.

## Two quick disambiguations

- **Send vs. notify.** "Send Frank an email" is an *outbound message to a third party* → `email-send`. "Tell me / alert me / ask me when X", or choosing which channel the system reaches you on (Telegram, Slack, email, in-app), is the *system reaching the operator* → `communication`. "Email me the summary" is the operator messaging themselves, which is still a send → `email-send`.
- **Send vs. connect.** A send assumes an inbox is already connected. You don't pre-check that here -- route to `email-send` and let it run its own preflight; if no inbox is connected it hands off to `email-connect`.
