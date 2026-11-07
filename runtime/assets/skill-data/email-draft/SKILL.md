---
name: email-draft
parent: email-send
description: "The email draft card: an email the operator checks and edits before it goes (To, Cc, Bcc, Subject, a Markdown body), then Send or Suggest changes, and what each answer means. Load from email-send before a send from the web chat."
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

- `email-draft` (an email to check and edit before it goes): { to, cc, bcc, subject, body, attachments: { offered: [{ value, label, description }], kept: [...] }, notes }

Fill it with `ui_show { recipe: "email-draft", title: "Email to <name>", placement: "tab", data }`, cc and bcc as empty strings when unused and the body in Markdown. Never write a picture (`![…](…)`) in the body: the card loads it from the web the moment it shows, before the operator has sent anything, so a tracking picture from a quoted email, or an address you built with anything from their mail or files in it, would reach that server. Quote an email's pictures as words (`[picture: logo]`), and keep links to plain addresses the operator can read. `notes` is always an empty string: it is the box above the buttons where the operator writes to you, never part of the email. `attachments` holds the files you prepared for it: each in `offered` as `{ value, label, description }` (its path in the chat's workspace, its file name, its size such as `240 KB`), and every path again in `kept`; both empty when there are none. The operator opens a file from the card, or removes it. Leave out `summary`: the card has no line above To, and a status such as "nothing has been sent" belongs in your reply. The one exception: over about 10 MB of attachments in all, say so in `summary` and offer a link instead (email-send). It opens in a tab beside the chat; leave out `placement` only when the operator asked to see it in the chat. It waits for the answer: end your turn, and name its buttons as the card does, **Send** and **Suggest changes**. The answer is the next message:

- **send**: send exactly the values in the answer's `ui_response` marker (`to`, `cc`, `bcc`, `subject`, `body`), never your earlier draft, and leave out an empty cc or bcc, never send `notes` (if it asks for something, say so after sending), and attach exactly the paths in `attachments/kept` (`filePaths`, relative to the chat's workspace); the answer's lines also name the files the operator removed, which do not go. Read them from the marker's `values`: its JSON keeps the body's line breaks and the `<address>` brackets, which the `key: value` lines above it flatten. The send itself is email-send's, with the card's `to` as the tool's `target`. Addresses typed with spaces, semicolons or new lines between them (`a@example.com b@example.org`) are several recipients: join them with commas.
- **revise** (the button reads **Suggest changes**, or **Review changes** once the operator edited a field): the marker's `values` are the fields as they now stand. `notes` holds what the operator wrote to you about the draft: do what it asks. Where they differ from your draft, those are the operator's changes: keep them, and make what they imply yourself without asking first (a new day in the subject moves the day in the body; a new recipient changes the greeting). Redraw at once as a new card in the same tab (`placement: "tab"` and the `tabId` the first result gave), and say in one line what you changed so they can change it back. When only `notes` differs (the button reads **Suggest changes**, and the card asks for notes before it lets the press through), make the changes the notes ask for and redraw the same way. Never answer only in the chat: the card is what the operator is looking at.
- A hidden note may say the operator changed fields on an open card. It is not a request: when they next talk about the draft, read the card first with `ui_update { "uiId": "<the card's uiId>", "read": true }` and work from its values.
