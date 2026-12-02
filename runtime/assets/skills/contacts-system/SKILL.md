---
name: contacts-system
tags: [contacts, contact, list, lists, directory, address-book, tags, admins, vips, reach, crud]
description: "How the contacts directory (address book) is organized: named lists, contacts within each list, channel rows in order, and how a contact's mode picks which to reach them on, free-form tags such as admins or VIPs, how inbound senders are matched to a contact, and why one address cannot belong to two contacts in a list. For knowing who the system can reach or targeting a group; adding and editing contacts is contacts-manage."
metadata:
  player-one:
    emoji: "📇"
disable-model-invocation: true
---

# Contacts — the system's phone book

A flow says "ask the operator", "draft a reply for Sam", "send the
agenda to all conference attendees". The contacts directory is what
turns those words into a real channel + address + delivery decision.

## The shape

Three things, in order:

1. **Contact lists.** Named directories. There is always at least one
   list, called `main` (id `list_main`). Operators can create
   additional lists like `guest-conference-2026` or `team-internal`.
   Each list is its own phone book — addresses are unique *per list*,
   so the same email can appear in `main` and a guest list without
   collision. Guest systems carry their own list and never see the
   host's main directory.

2. **Contacts within a list.** A person (or external account) the
   list can communicate with. Has a `displayName`, a `kind`
   (`operator | team | customer | external`), an optional
   `isPrimary` flag (at most one primary contact per
   (list, kind) combination), free-form `metadata`, and a `tags`
   array for ad-hoc grouping.

3. **Channel rows under each contact.** One row per way to reach the person — telegram, email, whatsapp, slack, sms, web. Each row has an `address` whose grammar depends on the channel, and shows what its channel can do. The rows' order is the order a mode tries them.

## Address uniqueness

The DB enforces `UNIQUE(listId, channel, address)`. Trying to add
the address `alice@example.com` to two contacts in the same list
returns the error `address_in_use` with the existing contact id
attached. The rule exists so target resolution is deterministic — if
an inbound email arrives, exactly one contact in the list owns it.

The same address CAN appear in a different list (Alice in `main` and
Alice in `guest-team-internal`). Choose deliberately: same person in
two lists means two separate contact rows and the `notes` /
`metadata` don't sync between them.

## Tags

Tags are free-form labels on a contact. Any string. Used for
selection that isn't pre-modelled by `kind`. Examples:

- `["admin"]` — all the people who can approve dangerous actions.
- `["vip", "early-adopter"]` — for special handling in customer flows.
- `["conference-2026", "speaker"]` — overlapping audience segments
  inside a guest list.

A flow that says "write to all admins" calls
`contacts_manage({action: "list", filterTags: ["admin"]})` to pull
the matching contacts, then iterates and notifies each one. The
`filterTags` filter is AND-semantics: a contact matches only if it
carries every tag in the filter.

Use tags for filtering. Use the `kind` field for routing semantics
(operator vs customer vs team) — the runtime treats them
differently.

## Routing — how the runtime picks a channel

Anything sent to a contact goes where that contact's mode in force says for its level. A contact with no modes of its own (most people other than the operator) gets the best one: the first row, in order, whose channel can deliver now. The operator is the primary operator contact and routes the same way.

If no channel can deliver (`no_route`), flow `ask_human` returns `no_destination` and `notify_human` returns `notify_no_destination`. If no primary operator exists at all, target resolution falls back to a fresh mediator with no destination context.

What a flow asks or tells a contact is an item in the one inbox, tagged with where it came from and who it is for: the person answers it like any other, and the owner sees it among what waits on others. The flow's own back-and-forth with them stays in the flow.

## Inbound enrichment

When a `channel.message` event arrives (an inbound email, telegram
message, etc.), the dispatcher does a reverse lookup on
`(channel, address)` and decorates the event with a `senderContact`
ref if the address is in any list. Flows can branch on
`senderContact?.kind` to handle known customers differently from
cold inbounds. The dispatcher does NOT auto-create a contact row
for unknown senders — that's an operator decision, surfaced via
`contacts_manage`.

## Storage scale

Each list is designed for thousands of rows. Inbound reverse-lookup
is one indexed read on `(channel, address)`. Target resolution for
a primary operator is one indexed read + a fetch of typically 1-10
channel rows. Listing the directory pages over `(listId, displayName)`.

There's no special "groups" table — tags + lists cover the
"thousands of contacts in named segments" use case.

## When to load the manage skill

You're authoring or curating contacts (creating lists, adding
people, wiring channels, tagging admins). Load `contacts-manage`
for the tool actions and parameter shapes.

## When to leave this skill alone

You're writing artifact code that needs a contact ref. The
artifact-side reads are `rt.contacts.find / .get / .primary /
.findByAddress` — see `flowdown-tools` § CONTACTS for the verb
surface. Artifacts can't write; only agents can (via
`contacts_manage`).
