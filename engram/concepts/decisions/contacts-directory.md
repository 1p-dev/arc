---
created: 2026-05-14
updated: 2026-09-30
---
# Contacts Directory

The contacts directory is a first-class routing and curation surface for operators, contacts, channel rows, and flow target resolution.

## Model

- Contact lists partition the phone book.
- Contacts live in a list and can carry tags for ad-hoc grouping.
- Channel rows define how to reach a contact, with uniqueness enforced per list, channel, and address.
- Runtime `rt.contacts.*` reads support artifact routing.
- Agent tools and the contacts UI own CRUD.

Resolution falls back to the main list for backwards compatibility when neither list nor legacy workspace scope is provided.

## Provider Link

Channel providers and contact channels remain independent. Providers own technical configuration and credentials; contact channels own routing intent. The shared `account` name is the symbolic link.

Soft hints may point between them, but hints are advisory and never load-bearing. Stale hints must be ignored.

## Channel Priority

Contact channel ordering is semantic. The server orders `contact_channels` by `priority DESC`, so drag-reorder UIs should write position as priority rather than storing a separate visual order.

For ask/reply flows, match replies against contact-aware channel identity, not only a raw transport address. Multi-channel humans need replies to resolve to the intended contact route.

## Pattern

Use contacts for "contact operator" and other human routing decisions. Do not denormalise provider addresses into contacts or auto-create contacts from provider setup.

## Workspace Scope

Contacts are global enough for current runtime routing. Workspace scoping is deprecated rather than hard-dropped: keep old fields readable for compatibility, but new tools and UI should not require a workspace to create or resolve a contact.

If workspace-specific contact views return later, they should be explicit filters or lists on top of the global directory, not hidden routing state that changes whether a contact can be found.

## Live contacts and speaker identity

The store in `runtime/src/flowdown/runtime/contacts.ts` emits changed IDs after visible writes; no-op writes emit nothing. `gateway/server/contacts-events.ts` batches for 200 ms, broadcasts at most 500 IDs per `contacts.changed` frame, never drops slow consumers, and applies WRITE scope like `contacts.list`. `contacts.list { ids }` applies the remaining filters too. `applyChangedContacts` in `ui/src/gateway/contactsApi.ts` replaces returned rows, removes missing ones and reloads the page only when a newly returned contact was not present. Speaker hooks re-read only drawn contacts; `OperatorIdentityProvider` re-reads only its operator card. The editor refreshes untouched drafts while preserving touched fields, so an incoming rename cannot be overwritten by a stale name when the operator edits tags.

`touchContactLastSeen` owns `lastSeenAt`: ingress passes the timestamp it already read, writes at most once per minute under the lock, corrects implausibly future stamps and changes neither `updatedAt` nor `contacts.changed`. People & agents defaults to Last seen; Contacts offers name/last-seen order. Sort is non-null timestamps first, descending, then display name and ID.

A2A row `remoteAuthor.contactId` is resolved locally, never accepted from peer wire metadata. The speaker must be a participant on the same connection; a row alone cannot assert a trusted contact. UI `lookupSpeakerContact` tries the contact key before the author key, preventing same-named people on one connection from sharing a label. See [[chat-metadata]] and [[a2a-conversations]] for remote transcript attribution.

## Operator card and imported pictures

The current Agent sharing administrative surface, including People & agents, is `/admin/agent-sharing`; `/admin/connections` in early A2A notes is historical. an internal note owns the sharing/profile rules and shared identity components: imported agents show remote identity with neutral unknown-face fallbacks, not invented local-agent identities or local-only controls. Its profile rules complement the contact-specific refresh policy below.

The operator's name, picture, language, timezone and agent notes belong on the operator contact card, not Branding or USER.md. First-run completion fills missing fields without overwriting existing facts and requires a confirmed language; browser hints are suggestions, not stored answers. See an internal note. `teamChatDisplay` is a private card-level setting (`show`, `compact`, `hide`, default `compact`), outside the exported `identity` block, live through the same `contacts.changed` event; the control lives in chat, not on the Contacts page. See an internal note.

Imported A2A names change only on Refresh card. Pictures are the explicit exception to the old imported-and-kept rule: `avatarVersion`/`pictureVersion` lets a changed picture refresh on the next exchange without polling or manual refresh. Matching/absent versions keep the copy; failed fetches keep the old image, and only `picture: false` removes it. Fetches remain bound to approved origins, with the importing side using the share card's own picture URL, not a reply-supplied path. Replacing the local image changes its cache-busting URL and emits a contact change.

Branding no longer serves the operator picture: `/__branding__/user-avatar.png` is 404, never a redirect from that public endpoint into a private card URL. Legacy fields remain solely for rollback until the operator-card migration marker is at least 14 days old; see an internal note.

## History

- 2026-05-14: v4 contacts directory shipped for Pattern A target resolution.
- 2026-05-15: Lists, tags, UI CRUD, gateway CRUD, contact skills, and provider-address hints made contacts first-class.
- 2026-05-17: Deprecated workspace scoping, added chat pre-flight clarity, and made the UI show the active contact context instead of hiding routing scope.
- 2026-05-21: Added priority-desc channel ordering, position-as-priority drag reorder, and contact-aware reply matching.
