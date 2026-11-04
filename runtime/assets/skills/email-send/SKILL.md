---
name: email-send
tags: [email, gmail, send, mail, reply, cc, inbox, compose, outbox]
description: "Send an email from the operator's connected inbox (Gmail, Outlook or any other) or sending service. Use when the user says email me, send an email to X, email Frank the summary, cc my accountant, reply to that email. A plain send is this skill, not google-workspace. The Gmail API is for labels, threads and triage."
metadata:
  player-one:
    emoji: "📤"
disable-model-invocation: false
---

# Email Send

Sending an email from the operator's connected inbox. The *how* lives in the `oc_message` tool's own schema once it's loaded -- this skill points you at the right surface (the obvious-looking Google Workspace CLI is a dead end for a plain send) and names the email-specific bits.

## Decision rule

- **Plain send** -- a normal email to one or more people -> **the `oc_message` tool**, channel `email`. Covers almost every "email me / email X" request.
- **Gmail-API feature** -- labels, threads, bulk inbox triage -> the Gmail API via `gws` (Route B). The send itself stays here unless the operator asks to send through the Gmail API.

If you're unsure, it's a plain send.

## Show the draft first

In the web chat, show an email as a card before it goes, so the operator can check and change it: the recipients, the subject and the body are fields they edit. Skip the card when they said to just send it, for a scheduled or automated send, and on a channel (Telegram, email and the rest; `ui_show` answers `ui_unsupported_channel` there): write the draft in words and ask instead.

## Recipes

- `email-draft` (an email to check and edit before it goes): { to, cc, bcc, subject, body }

Fill it with `ui_show { recipe: "email-draft", title: "Email to <name>", data }`, cc and bcc as empty strings when unused and the body in Markdown. The card holds a body of up to 4,000 characters; for a longer email, write the draft in words and ask. It waits for the answer: end your turn. The answer is the next message:

- **send**: send exactly the values in the answer's `ui_response` marker (`to`, `cc`, `bcc`, `subject`, `body`), never your earlier draft, and leave out an empty cc or bcc. Read them from the marker's `values`: its JSON keeps the body's line breaks and the `<address>` brackets, which the `key: value` lines above it flatten.
- **revise**: ask what to change, then show the changed draft as a new card.

## Send via the connected inbox

The `oc_message` tool is your standard cross-channel send tool; if it isn't already attached, `tools_load` it (its schema documents every field). Email send:

```
oc_message({ action: "send", channel: "email",
  target: "frank@example.com",     // also cc / bcc, comma-separated
  subject: "Quarterly numbers",     // optional; omit -> first line of the body
  message: "Hi Frank,\n\nHere's the summary you asked for…" })
```

Email-specific, on top of the tool's generic fields:

- **`target` / `cc` / `bcc`** each take one or more addresses, comma-separated (`"a@example.com, B West <b@example.org>"`). The recipient goes in **`target`**: the tool refuses `to`. People rarely type the commas: addresses separated by spaces, semicolons or new lines (`a@example.com b@example.org`) are several recipients, so join them with commas.
- **`target` also accepts a saved contact's name** (e.g. `"Frank"`): an `@`-address is sent as-is, anything else resolves through the operator's **contacts** directory. A bare name that isn't a saved contact errors `Unknown target` -- if you're not sure they're saved, use the address.
- **`subject`** is optional -- leave it off and the first line of the body is used.
- **Attach a file** with `filePath`, or several with `filePaths` (up to 10): they go as one email with every file attached, and `message` becomes the body. Files in your workspace are attachable, and in a project chat the project's workspace too. Give the absolute path, or a path relative to the chat's workspace (the project's, in a project chat), such as `drafts/report.pdf`. Not `buffer`: a send refuses it, so save the file first and pass its path.
- **A big attachment may not arrive.** Most providers refuse an email over 20 to 25 MB in all, and attachments grow by about a third on the way. Over about 10 MB in all, tell the operator before sending and offer a link instead: a shared drive they have connected (Google Drive, OneDrive, Dropbox), or a transfer service such as WeTransfer.
- It goes out over SMTP from the operator's connected account, so it lands in their Sent and replies return to them.

### Offer to save a new recipient as a contact

After successfully sending to a **new** address that isn't already a saved contact, offer to keep it: *"Want me to save <name/address> so you can just say their name next time?"* If yes, load `contacts-manage` and add them (name + email). Don't auto-save without asking, and don't offer for the operator's own address.

### Preflight: is an inbox connected?

A send needs the operator's email connected. Confirm `gateway({ action: "channels.list" })` includes `email` **and** an account exists under `channels.email.accounts.*`. If not, nothing's connected -- load `email-connect` and, in operator-language, *"let's connect your email first -- which one, Gmail?"*, then come back and send.

Verify a send by the **actual send** (and receipt if you can), never by `operator_channel_config({ action: "test" })` -- that's the operator-alert path and reports unrelated results. If a send ever errors `Outbound not configured for channel: email` (old build, no send adapter) or `Channel "email" is not loaded on this instance` (plugin not loaded), email sending isn't wired up on this instance: tell the operator and stop. **Never** fall back to raw `smtplib`.

## Route B -- the Gmail API (labels / threads / triage only)

Only for a Gmail-API feature a plain send can't give -- apply a **label**, act on a specific **thread**, bulk **triage**. Route through `google-workspace`, which names the leaf and loads `gws-shared` first.

**Sending through the Gmail API (`gws-gmail-send`) works only when the operator has connected Google Workspace with their own Google login**, which is hard to set up and few have. Use it only when they ask for it and it is connected; otherwise the delivery is the `oc_message` tool, and the Gmail API does only the label, thread or triage operation.

## Not this skill

- **"Connect my email / set up my Gmail / use a sending service"** -> `email-connect`.
- **"Notify me / ask me / where should alerts go"** (the *system* reaching the *operator*) -> `communication`.
- **Gmail read / search / Drive / Sheets / Docs / Calendar** -> `google-workspace`.
- **A Telegram / Slack / other-channel message** -> the `oc_message` tool on that channel.

## What NOT to do

- Don't reach for `gws` / Google Workspace for a plain send: it needs a Google login most operators have not connected, and the connected inbox already sends.
- Don't fall back to raw `smtplib` (or any side-channel) if a send errors -- say it's not wired up and stop.
