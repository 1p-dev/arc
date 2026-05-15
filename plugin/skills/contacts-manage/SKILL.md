---
name: contacts-manage
description: How to CRUD the contacts directory — create/edit lists, add/move contacts between lists, attach channels in priority order, tag for grouping, query by kind / tag / search. The two tools are `contact_lists_manage` (for the lists themselves) and `contacts_manage` (for contacts + channels within a list). Read `contacts-system` first for the mental model.
metadata:
  openclaw:
    emoji: "📇"
disable-model-invocation: true
---

# Managing the contacts directory

For the shape of the system (lists, contacts, channel rows,
uniqueness, routing), read `contacts-system` first. This skill is
the procedure for the LLM-side CRUD.

Two tools:

- **`contact_lists_manage`** — top-level lists (`main`,
  `guest-conference-2026`, etc.).
- **`contacts_manage`** — contacts and channel rows within a list.

Both take `{action: "..."}` plus action-specific params.

## Discovering what's there

Always start by reading state before writing:

```
contact_lists_manage({ action: "list" })
```

Returns every list with id, name, description. The `main` list is
always present (id `list_main`).

To inspect a single list's contents:

```
contacts_manage({ action: "list", listId: "list_main", limit: 200 })
```

## Creating a list

```
contact_lists_manage({
  action: "create",
  name: "Conference 2026 Attendees",
  description: "Confirmed speakers + ticket holders for QCon 2026."
})
```

Names are unique across all lists. The id is auto-generated unless
you pass an explicit slug like `id: "list_qcon-2026"`.

## Adding a contact to a list

```
contacts_manage({
  action: "contact.create",
  listId: "list_qcon-2026",
  displayName: "Alice Example",
  kind: "external",
  tags: ["speaker", "track-a"]
})
```

Returns the new contact id. If `listId` is omitted the contact lands
in `list_main`. If `kind` is omitted the call fails — it's required
because routing semantics depend on it (`operator` vs `team` vs
`customer` vs `external`).

`tags` is the right hook for "all admins", "all VIPs", etc. It's
free-form — pick stable strings and reuse them.

## Adding a channel to a contact

```
contacts_manage({
  action: "channel.add",
  contactId: "contact_<id>",
  channel: "email",
  address: "alice@example.com",
  urgencies: ["normal", "critical"],
  priority: 10
})
```

The channel row inherits its parent contact's `listId` automatically.
Address uniqueness is enforced *per list* — if `alice@example.com`
already belongs to a different contact in the same list, the call
returns `address_in_use` with the existing contact id. The fix is
either: pick a different address, move the existing channel to the
new contact via `channel.update`, or add the contact in a different
list.

For Telegram / WhatsApp / Slack / SMS the `address` is the
chat-id-style identifier the channel adapter uses. For email it's
the email address. For web it's `session:<id>` (pin to an existing
session) or `new` (auto-mint a fresh session per ask, which then
requires `notifyVia: <channel_row_id>` pointing at how to notify
the operator the new session exists).

## Moving a contact to another list

```
contacts_manage({
  action: "contact.update",
  id: "contact_<id>",
  listId: "list_qcon-2026"
})
```

The contact's child channel rows move with it (their `listId` is
denormalised and gets updated automatically). If a moved channel
collides with an existing address in the destination list, the move
fails — resolve manually first.

## Tagging for selection

Tags get set on `contact.create` (above) or via `contact.update`:

```
contacts_manage({
  action: "contact.update",
  id: "contact_frank",
  tags: ["admin", "founder"]
})
```

To pull every contact carrying ALL of a tag set:

```
contacts_manage({
  action: "list",
  listId: "list_main",
  filterTags: ["admin"],
  limit: 500
})
```

`filterTags` is AND-semantics. A contact matches only if it carries
every tag in the filter. Use this for "write to all admins":

```
const admins = (await contacts_manage({
  action: "list",
  listId: "list_main",
  filterTags: ["admin"]
})).contacts;

for (const a of admins) {
  await rt.notify_human({
    target: { kind: "contact", id: a.id },
    message: `Admin briefing: ${headline}`,
    urgency: "normal"
  });
}
```

## Setting a primary operator

```
contacts_manage({
  action: "contact.update",
  id: "contact_frank",
  isPrimary: true
})
```

At most one `(listId, kind)` row can have `isPrimary: 1`. Setting a
new primary clears the previous (DB-enforced via partial unique
index). Flows that fire `rt.ask_human({target:{kind:"operator"}})`
without a `listId` resolve to the `list_main` primary by default.

## Renaming or describing a list

```
contact_lists_manage({
  action: "update",
  id: "list_qcon-2026",
  name: "QCon 2026 Speakers",
  description: "Filtered down to confirmed speakers only."
})
```

## Deleting a list

```
contact_lists_manage({ action: "delete", id: "list_qcon-2026" })
```

Refuses to delete a list that still has contacts — move them first
or delete them. The `main` list is undeleteable.

## Errors you'll actually hit

- `address_in_use` — the (channel, address) pair already belongs to
  another contact in the same list. Message includes the existing
  contact id. Fix: pick another address, edit the existing row, or
  move the contact between lists.
- `not_found` (list) — you tried to write into a list id that
  doesn't exist. Check `contact_lists_manage({action: "list"})`.
- `not_found` (contact / channel) — the row id was wrong.
- `invalid_kind` — `kind` must be one of `operator | team | customer
  | external`.
- `invalid_address` — the address grammar doesn't match the channel
  capability (e.g. `address: "new"` on telegram).

## Don't do

- **Don't create a list per workspace.** Workspaces aren't lists;
  lists are an in-workspace partition. `main` covers the host's
  primary directory; named lists cover guest scenarios.
- **Don't tag everyone with `kind`-flavoured tags.** Use the `kind`
  field for "is this an operator / customer / team / external".
  Tags are for cross-cutting groupings (`admin`, `vip`, `beta`).
- **Don't reach for an artifact-side write.** Artifacts can READ
  contacts via `rt.contacts.*` but cannot create or edit. Surface
  any write request through `notify_human` so the operator (and
  main agent) can use these tools.
