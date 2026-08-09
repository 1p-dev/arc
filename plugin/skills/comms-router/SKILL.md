---
name: comms-router
description: "Routes any 'reach a person' request to the one skill that does it. Use whenever the operator says send / email / message / notify / contact / reach / DM / text / get hold of someone -- 'can you send me an email?', 'email this to Frank', 'message me when it's done', 'notify me', 'set up my inbox', 'send a Telegram / Slack message', or asks which channels are connected. The #1 job: a plain 'send an email' goes to the native email path (gmail-send), NEVER the Google Workspace OAuth dance. Load this first; it names the skill to load next."
tier: core
tags: [communication, routing, map, send, email, message, notify, contact, reach, dm, text, telegram, slack, whatsapp, inbox, gmail, alerts, channels]
metadata:
  openclaw:
    emoji: "📤"
    always: false
---

# Comms Router — how to reach a person

A thin map. When a request is about getting a message *to a human* -- the operator or anyone else -- this names the one skill that owns it. Load that skill with `skills_load` and stop here; this router holds none of their steps.

## The one rule that fixes the common failure

**"Send me an email" / "email this to X" is a native-email job, not a Google Workspace job.** Easy sends mail through the operator's own connected inbox. Do **not** load `google-workspace` (gws) for a plain send -- gws cannot send Gmail as a user on this platform, and trying burns the session in an OAuth dead end. Route plain sends to **`gmail-send`**.

`gws` is only for the Google *APIs* (Drive, Sheets, Docs, Calendar, and Gmail read/search/labels) on an account already connected to a service. It is never the answer to "send an email".

## Which skill owns what

| The request | Load |
|---|---|
| "Email me X", "send an email to Frank", "reply to that email" | `gmail-send` |
| "Connect my email", "set up my Gmail", "add my inbox" | `email-connect` |
| "Connect Slack", "create the Slack app", "update Slack permissions", "reconnect Slack" | `slack-connect` |
| "Notify me", "alert me", "ask me when X", "which channels am I on?" (system → operator) | `communication` |
| "Send my notifications to Telegram / Slack / WhatsApp", "ping me on Slack instead" | `communication` |
| Gmail read/search/labels, Drive, Sheets, Docs, Calendar -- the Google APIs | `google-workspace` |

Pick the row that matches and load that skill. Each owns its own contract, tone, and steps -- this router does not repeat them.

## Two quick disambiguations

- **Send vs. notify.** "Send Frank an email" is an *outbound message to a third party* → `gmail-send`. "Tell me / alert me / ask me when X", or choosing which channel the system reaches you on (Telegram, Slack, email, in-app), is the *system reaching the operator* → `communication`. "Email me the summary" is the operator messaging themselves, which is still a send → `gmail-send`.
- **Send vs. connect.** A send assumes an inbox is already connected. You don't pre-check that here -- route to `gmail-send` and let it run its own preflight; if no inbox is connected it hands off to `email-connect`.
