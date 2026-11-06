---
name: email-draft
parent: email-send
description: "The email draft card: an email the operator checks and edits before it goes (To, Cc, Bcc, Subject, a Markdown body), then Send or Ask for changes, and what each answer means. Load from email-send before a send from the web chat."
tier: deferred
tags: [email, draft, card, ui_show, review, edit, cc, bcc, subject, send]
metadata:
  player-one:
    emoji: "✉️"
disable-model-invocation: true
---

# Email draft card

The card shows the email as fields the operator edits, and their answer is what you send. `ui_show` answers `ui_unsupported_channel` on a channel: there, write the draft in words and ask.

## Recipes

- `email-draft` (an email to check and edit before it goes): { to, cc, bcc, subject, body, attachments: { offered: [{ value, label, description }], kept: [...] } }

Fill it with `ui_show { recipe: "email-draft", title: "Email to <name>", placement: "tab", data }`, cc and bcc as empty strings when unused and the body in Markdown. `attachments` holds the files you prepared for it: each in `offered` as `{ value, label, description }` (its path in the chat's workspace, its file name, its size such as `240 KB`), and every path again in `kept`; both empty when there are none. The operator opens a file from the card, or removes it. Over about 10 MB in all, say so in the card's `summary` and offer a link instead (email-send). It opens in a tab beside the chat; leave out `placement` only when the operator asked to see it in the chat. The card holds a body of up to 4,000 characters; for a longer email, write the draft in words and ask. It waits for the answer: end your turn, and name its buttons as the card does, **Send** and **Ask for changes**. The answer is the next message:

- **send**: send exactly the values in the answer's `ui_response` marker (`to`, `cc`, `bcc`, `subject`, `body`), never your earlier draft, and leave out an empty cc or bcc, and attach exactly the paths in `attachments/kept` (`filePaths`, relative to the chat's workspace); the answer's lines also name the files the operator removed, which do not go. Read them from the marker's `values`: its JSON keeps the body's line breaks and the `<address>` brackets, which the `key: value` lines above it flatten. The send itself is email-send's, with the card's `to` as the tool's `target`.
- **revise** (the Ask for changes button): ask what to change, then show the changed draft as a new card in the same tab, with `placement: "tab"` and the `tabId` the first result gave.
