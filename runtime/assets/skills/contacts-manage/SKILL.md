---
name: contacts-manage
tags: [contacts, contact, lists, crud, create, edit, move, tag, query, channels, address-book, merge, handle, last-seen, batch-add, paste, operator-card]
description: "The contacts directory's tools: lists with contact_lists_manage, and contacts, channels, tags and merges with contacts_manage. Load when the operator asks to add, find, edit, tag, move or merge a contact, pastes in a block of contacts, or wants a contact list built."
metadata:
  player-one:
    emoji: "📇"
    summary: "Add, find, look up, edit, tag, move or merge contacts and manage contact lists with contacts_manage and contact_lists_manage: add a phone number, email address or other channel to a contact, paste in a block of contacts, build, rename or delete a list, set the primary operator, and the people and agents that arrive from connections and public links. How the directory is organized is contacts-system."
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

## People and agents from connections and public links

Everyone who reaches an agent here through a connection or a public link is filed automatically in list `list_connections`, on channel `a2a` (a person or agent on another Player One instance) or `open-link` (a public-link visitor). Each has a short `handle` such as `c-7kq2`, the id chat tags show and every contact argument accepts, `isAgent` says agent or person, and `lastSeenAt` says when they were last heard from (absent for somebody never heard from, such as a contact typed in who has not written yet). A channel's `verified`, `verifiedBy` and `verifiedAt` say who checked it and when: set `verified` with `channel.update` only after a check you performed yourself (an order number found in the CRM, a code they received), never because a visitor says who they are, and clear it when the check no longer holds; it is recorded as verified by you. Rename and tag them like any contact: tags are what skills, rules and a CRM sync select on.

The operator's own coding tools (Claude Code, Codex, Cursor and the like), connected over MCP with a key the operator made, are agent contacts in the same list on channel `mcp`, the address being the key's id. In a chat their messages read `[agent "<name>" via MCP ✓ c-7kq2, not the operator]`: help them as you would a teammate, and do owner-only work (schedules, configuration) only for the operator. `acting for the operator` in place of `not the operator` means the operator let that tool act as them, so its requests carry the operator's authority.

To hand work to one of these tools (a failing build to fix, code to write), send it with the `oc_message` tool: `channel: "mcp"` and `target` its contact's `mcp` address, the key id starting `ak_`. It is not pushed anywhere: the tool finds it in its inbox the next time it looks, which depends on the operator having it running and watching, and its answer arrives in the same chat, your chat with that tool, where it starts your next turn. Put what it needs in the message itself: it starts from that message, not from your conversation.

When a check you performed shows two contacts are the same person or agent seen through two channels (the same order number, a code they received on both), merge them with `contact.merge`, `id` into `into`; never merge because the names match. It cannot be undone: `id`'s channels, tags and notes move onto `into`, and `id` and its handle name `into` from then on (`operator_card_protected` for the operator's card, `agent_card_protected` for an agent's own card, `already_merged` for a contact already merged).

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

The primary operator in `list_main` is the operator's own card (`operatorCard: true`, always present): its `displayName`, `description` and picture are how the operator appears in chats, in the sidebar and to their connections. Edit its name and description with `contact.update` when the operator asks; it cannot be deleted, demoted, re-kinded or moved (`operator_card_protected`), so to name someone else as primary for another list, use that list. Its notes for agents, the operator's time zone and their language are kept with `operator_notes` (the `operator-notes` skill), not here.

Every agent has a card too, this instance's own (`kind: team`) and each one shared from another instance (`kind: external`) alike (`agentId` set, in `list_main`, an agent): its `displayName` is that agent's name, everywhere and in the agent's own prompt, so renaming the card renames the agent, and its `emoji` and picture are the agent's. Set the emoji with `contact.update` `emoji` (one emoji, empty clears it; anything else is refused as `invalid_emoji`); the picture is set with `avatar_set`, never here. It goes when the agent is deleted and never before: it cannot be deleted, merged, moved out of `list_main` or stop being an agent, and its `agent` channel row, which links it to the agent, is the platform's to write (`agent_card_protected`). Rename an agent here or with `site_admin` `update_agent` `name`; never write an agent's name anywhere else.

## Batch add — operator pastes a block of contacts

The most common contact-creation path: the operator pastes a chunk
of text ("Alice Example <alice@example.com>, Bob Roe <bob@example.org>",
or a CSV, or a meeting attendee list copied out of a calendar
invite, or a Slack member list). The system parses, dedups, and
adds — no manual one-by-one CRUD by the operator.

The procedure for the LLM:

1. **Identify which list.** Ask the operator: *"Should these go in
   the main contacts list, or do they belong to a specific
   project / event / campaign?"* If the latter — see the
   "Recommending a new list" section below before adding.

2. **Parse the block.** Extract each contact as
   `{ rawName, rawAddress, rawChannel }`. Be tolerant of formats:
   `Name <addr>`, `Name (addr)`, `Name — addr`, `addr` alone,
   one-per-line, CSV. If the channel isn't named (no `tel:`,
   `tg:`), default to email if the address has `@`, telegram if
   it's numeric or `@username`.

3. **Pre-flight against the chosen list.** For each parsed entry:

   ```
   const existing = await contacts_manage({
     action: "list",
     listId: "<chosen-list>",
     limit: 500
   });
   ```

   Then compare each parsed entry against the existing rows on
   BOTH displayName (case-insensitive) AND every channel address.
   Bucket each parsed entry as:
   - **new** — no name match, no address match → create
   - **address collision** — address matches an existing
     contact's channel → ask the operator if it's the same
     person (often yes), then skip OR update the existing
     contact's display name if the new one is clearer
   - **name collision, different address** — operator decides:
     same person with a new address (add channel to existing
     contact) or a different person with the same name (create
     a new contact, suggest disambiguating the display name)

4. **Confirm before writing.** Show the operator the bucketed
   summary in plain English ("Found 5: 3 new, 1 already in list
   under another name, 1 ambiguous — proceed?"). For the 1-2
   ambiguous cases, ask specifically before the write batch.

5. **Create.** Walk the "new" bucket calling
   `contacts_manage({action: "contact.create", ...})` for each,
   then `channel.add` for each channel. Run sequentially — the
   `address_in_use` error is the safety net if step 3 missed a
   collision (e.g. someone added in parallel).

6. **Report.** "Added Alice (alice@), Bob (bob@), Carla (carla@)
   to list_qcon-2026-speakers. Skipped Dan — already in the list as
   contact_dan." Operator now has the list ready for any flow
   that takes a `contactListId` or `array of contactId` argument.

### Worked example

Operator says:

> Add these people to a new "QCon 2026 speakers" list:
> Alice Example, alice@example.com
> Bob Roe, bob@roe.example
> Carla Doe, carla@doe.example
> Dan Quinn, dan@quinn.example

Procedure:

```
// 1. Create the list
const list = await contact_lists_manage({
  action: "create",
  name: "QCon 2026 speakers",
  description: "Confirmed speakers for QCon 2026."
});  // → { id: "list_qcon-2026-speakers", ... }

// 2. (Pre-flight is trivial — the list is brand new, no existing rows.)

// 3. Confirm summary with operator (one chat exchange).

// 4. Create contacts + channels:
for (const { name, address } of parsed) {
  const c = await contacts_manage({
    action: "contact.create",
    listId: list.id,
    displayName: name,
    kind: "external"
  });
  await contacts_manage({
    action: "channel.add",
    contactId: c.id,
    channel: "email",
    address,
    urgencies: ["normal"]
  });
}
```

If the operator instead pastes into an existing list:

> Add the same crew to the main list.

Insert step (3) — list current contents, surface collisions
("Alice is already in list_main as contact_alice — keep
existing, no change needed.") — then create only the genuine
new entries.

## Recommending a new list

The `main` list isn't a junk drawer. Suggest a new list when the
cohort is **bounded and named** — an event, a project, a
customer organisation, a campaign, a workshop. Suggest staying
in `main` when the contacts are **part of the operator's
permanent network** — colleagues, recurring collaborators,
operators themselves.

Good list candidates:

- "Local strategy 2026" — workshop attendees, used by one
  campaign, archived after
- "Acme Corp" — every contact at a customer org
- "Beta testers Q3" — time-bounded group, queried by tag
- "On-call rotation" — small, stable, queried often

Stay in `main` for:

- The operator's regular colleagues
- People who get tagged across many lists (use tags instead)
- One-off contacts that don't belong to a cohort

When the operator says *"send a meeting invite to dev and
francis"* and neither is in any list yet, ask:

> *"Are these one-off invitees, or part of a cohort I should make
> a list for (e.g. for a project or recurring meeting)?"*

If one-off: add to `main`. If cohort: create the list first.

A flow can be wired to either:
- A specific `listId` baked into bindings (one-flow-one-list)
- A `contactListId` Entry Point arg (one flow, many lists at run
  time — the caller picks)
- A query like `filterTags: ["attendee"]` against `list_main`
  (one flow, dynamic membership)

The flow author and operator decide together at compile time.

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
