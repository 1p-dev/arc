---
name: gmail-send
tags: [email, gmail, send, mail, reply, cc, inbox, compose, outbox]
description: "Send an email from the operator's own Gmail, or any connected inbox or sending service. Use when the user says email me, send an email to X, email Frank the summary, cc my accountant, reply to that email. For a plain send this is the skill, NOT google-workspace, which cannot send Gmail as the user. The Gmail API is for labels, threads and triage only."
metadata:
  easy:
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

The `message` tool (it surfaces at runtime as `oc_message`) is your standard cross-channel send tool; if it isn't already attached, `tools_load` it (its schema documents every field). Email send:

```
message({ action: "send", channel: "email",
  to: "frank@example.com",         // also cc / bcc, comma-separated
  subject: "Quarterly numbers",     // optional; omit -> first line of the body
  message: "Hi Frank,\n\nHere's the summary you asked for…" })
```

Email-specific, on top of the tool's generic fields:

- **`to` / `cc` / `bcc`** each take one or more addresses, comma-separated (`"a@example.com, B West <b@example.org>"`). The send reads **`to`**, not `target`.
- **`to` also accepts a saved contact's name** (e.g. `"Frank"`): an `@`-address is sent as-is, anything else resolves through the operator's **contacts** directory. A bare name that isn't a saved contact errors `Unknown target` -- if you're not sure they're saved, use the address.
- **`subject`** is optional -- leave it off and the first line of the body is used.
- **Attach a file** by pointing the tool at it (the `filePath` / media field) -- it's sent as an email attachment and `message` becomes the body. Only files under the workspace are attachable (e.g. a report you just generated).
- It goes out over SMTP from the operator's connected account, so it lands in their Sent and replies return to them.

### Offer to save a new recipient as a contact

After successfully sending to a **new** address that isn't already a saved contact, offer to keep it: *"Want me to save <name/address> so you can just say their name next time?"* If yes, load `contacts-manage` and add them (name + email). Don't auto-save without asking, and don't offer for the operator's own address.

### Preflight: is an inbox connected?

A send needs the operator's email connected. Confirm `gateway({ action: "channels.list" })` includes `email` **and** an account exists under `channels.email.accounts.*`. If not, nothing's connected -- load `email-connect` and, in operator-language, *"let's connect your email first -- which one, Gmail?"*, then come back and send.

Verify a send by the **actual send** (and receipt if you can), never by `operator_channel_config({ action: "test" })` -- that's the operator-alert path and reports unrelated results. If a send ever errors `Outbound not configured for channel: email` (old build, no send adapter) or `Channel "email" is not loaded on this instance` (plugin not loaded), email sending isn't wired up on this instance: tell the operator and stop. **Never** fall back to raw `smtplib`.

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
