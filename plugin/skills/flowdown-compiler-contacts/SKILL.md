---
name: flowdown-compiler-contacts
description: Contacts-directory check for Flowdown Node artifacts when the flow talks to people (ASK OPERATOR, named person sends, notify the team, draft to customer). Verify the contact exists BEFORE emitting target:{kind:"contact", id:"..."}, return missing-contact to the build chat rather than auto-creating, handle the tag-based selection pattern. Load when the source flow has ASK OPERATOR, sends to a named person, or notifies the operator.
color: indigo
emoji: "👥"
disable-model-invocation: true
metadata:
  openclaw:
    emoji: "👥"
---

# Flowdown Compiler — If the flow talks to people, check the contacts directory first

Patterns to recognise in `FLOW.md`: `**ASK OPERATOR:**`, `**WAIT** for
reply`, "send the recap to Frank", "notify the on-call team", "draft
a reply for the customer". Each one resolves a real human destination
through the **contacts directory** at runtime.

Before emitting `target: { kind: "contact", id: "..." }` for a named
person, verify the contact exists:

```js
// Before generating artifact code that targets 'frank':
const exists = await rt.contacts.get({ id: "frank" });
// (or in pre-flight via contacts_manage list/find from the build chat)
```

If the contact is missing, **don't auto-create it from the worker** —
return the gap to the build chat in plain English ("Looks like the
flow expects to message someone called Frank — is he in the contact
list, or shall we add him?"). The operator decides who's in their
phone book; `contacts_manage` is how main agent adds them.

For unnamed-but-routed cases (`{kind:"operator"}` —  "ask the
operator", whoever that is): pre-flight should already have verified
that `list_main` has a primary operator. If not, the build chat
adds one before re-trying the compile.

For tag-based selection ("write to all admins"), emit a small loop
in the artifact:

```js
const admins = (await rt.contacts.find({ listId: "list_main", filterTags: ["admin"] })).contacts;
for (const admin of admins) {
  await rt.notify_human({ target: { kind: "contact", id: admin.id }, ... });
}
```

Load `contacts-system` for the mental model + `contacts-manage` for
CRUD recipes when authoring or pre-flighting any messaging-heavy
flow.
