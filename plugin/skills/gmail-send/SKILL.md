---
name: gmail-send
description: "Send an email from the operator's own Gmail (or any connected inbox / sending service). Use when the user says 'email me', 'send an email to X', 'email Frank the summary', 'cc my accountant', 'reply to that email'. For a plain send this is the skill -- NOT google-workspace, which cannot send Gmail as the user. Only touch the Gmail API for API-specific work (labels, threads, triage)."
metadata:
  openclaw:
    emoji: "📤"
disable-model-invocation: false
---

# Gmail Send

Sending an email from the operator's connected inbox. The *how* lives in the `message` tool's own schema once it's loaded -- this skill points you at the right surface (the obvious-looking Google Workspace CLI is a dead end for a plain send) and names the email-specific bits.

## Decision rule

- **Plain send** -- a normal email to one or more people -> **the `message` tool**, channel `email`. Covers almost every "email me / email X" request.
- **Gmail-API feature** -- labels, threads, bulk inbox triage -> the Gmail API via `gws` (Route B). gws does the API operation, never the send.

If you're unsure, it's a plain send.

## Send via the connected inbox

The `message` tool is your standard cross-channel send tool; if it isn't already attached, `tools_load` it (its schema documents every field). Email send:

```
message({ action: "send", channel: "email",
  to: "frank@example.com",         // also cc / bcc, comma-separated
  subject: "Quarterly numbers",     // optional; omit -> first line of the body
  message: "Hi Frank,\n\nHere's the summary you asked for…" })
```

Email-specific, on top of the tool's generic fields:

- **`to` / `cc` / `bcc`** each take one or more addresses, comma-separated (`"a@example.com, B West <b@example.org>"`). The send reads **`to`**, not `target`.
- **`subject`** is optional -- leave it off and the first line of the body is used.
- It goes out over SMTP from the operator's connected account, so it lands in their Sent and replies return to them.

### Preflight: is an inbox connected?

A send needs the operator's email connected. Confirm `gateway({ action: "channels.list" })` includes `email` **and** an account exists under `channels.email.accounts.*`. If not, nothing's connected -- load `email-connect` and, in operator-language, *"let's connect your email first -- which one, Gmail?"*, then come back and send.

Verify a send by the **actual send** (and receipt if you can), never by `operator_channel_config({ action: "test" })` -- that's the operator-alert path and reports unrelated results. If a send ever errors `Outbound not configured for channel: email`, the instance is on an old build without the email send adapter: tell the operator sending isn't wired up yet and stop. **Never** fall back to raw `smtplib`.

## Route B -- the Gmail API (labels / threads / triage only)

Only for a Gmail-API feature a plain send can't give -- apply a **label**, act on a specific **thread**, bulk **triage**. Route through `google-workspace`, which names the leaf and loads `gws-shared` first.

**gws cannot send Gmail as the user** -- domain-wide delegation is gone from the CLI, and `--from` only picks a verified send-as alias of the authenticated mailbox. So even here the actual *delivery* is the `message` tool; use the Gmail API only for the label/thread/triage operation.

## Not this skill

- **"Connect my email / set up my Gmail / use a sending service"** -> `email-connect`.
- **"Notify me / ask me / where should alerts go"** (the *system* reaching the *operator*) -> `communication`.
- **Gmail read / search / Drive / Sheets / Docs / Calendar** -> `google-workspace`.
- **A Telegram / Slack / other-channel message** -> the `message` tool on that channel.

## What NOT to do

- Don't reach for `gws` / Google Workspace for a plain send -- the dead end this skill exists to prevent.
- Don't fall back to raw `smtplib` (or any side-channel) if a send errors -- say it's not wired up and stop.
- Don't pass `target` instead of `to` -- the send reads `to`.
