> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Contacts polish: live changes, last seen, changed pictures across A2A, Branding's operator fields gone

Lane `{cpol}` of the 2026-09-20 A2A round, for `{a80}`, branch `lane/contacts-polish`, 2026-09-24. Four gaps in the contacts system built that week, one commit each (`2b9fa0596`, `bb0439aa2`, `9b86a3f48`, `d022f6268`).

## 1. `contacts.changed { ids }`

- The contacts store (`runtime/src/flowdown/runtime/contacts.ts`) is the one writer of `contacts` and `contact_channels`, so it emits the in-process change (`flowdown/runtime/contact-events.ts`, the same shape as `sessions/participant-events.ts`) after every write a page shows: create, update, delete (the contact and the contacts merged into it), channel add/update/delete, a peer's or the operator's picture, a handle issued on first read (`handleOf`), both sides of a merge, and `ensureChannelContact` only when it created, upgraded or re-keyed. A write that changed nothing (the same peer picture, a known speaker) emits nothing. Backup restore (`backup/apply-knowledge.ts`) writes the tables directly and emits nothing: a restore is followed by a reload anyway.
- The gateway (`gateway/server/contacts-events.ts`, wired in `server.impl.ts`) gathers ids for 200 ms and broadcasts `contacts.changed { ids }`, at most 500 ids a frame (`CONTACTS_CHANGED_MAX_IDS`), never `dropIfSlow`. Registered in `GATEWAY_EVENTS` (`server-methods-list.ts`) and the event scope guards (`server-broadcast.ts`) as `[WRITE_SCOPE]`, because `contacts.list` asks the write scope: a read-only connection would learn ids it cannot read.
- `contacts.list` takes `ids` (under every other filter), so one call answers a frame. A merged or deleted id comes back missing, which is how a page learns to drop it.
- UI: `applyChangedContacts` (`ui/src/gateway/contactsApi.ts`) folds a re-read into a page: replace what came back, drop what did not, and read the page itself again only when a returned contact was not shown (somebody new belongs on it). Used by the Contacts page and the People & agents tab. `useSessionSpeakers` reads `session.participants.get` again only when a drawn contact is named; `OperatorIdentityProvider` reads `contacts.operator.get` again only for the card.
- TRAP fixed with it: the Contacts page's `ContactEditor` compared its drafts with the `contact` prop and saved every meta field when any was dirty. With live re-reads, a rename by an agent while the operator edited tags would have been overwritten by the old name. The editor now takes up a fresh read at render time for every draft the operator has not touched (the `cardBase` idiom it already used for the card's notes).

## 2. `contacts.lastSeenAt`

- One writer, `touchContactLastSeen(contactId, lastSeenAt, nowMs)`: the caller passes the stamp from the read it already made, so a speaker heard from within the minute costs no read and no write; otherwise one point write through the write slot, guarded again under the lock (`lastSeenAt IS NULL OR <= now-60s OR >= now+60s`), the MCP key's `last_used_at` pattern. Two messages at once write once; a stamp far ahead (fast clock, restored bundle) is corrected. Not an edit: `updatedAt` stays and no `contacts.changed` is sent.
- Written at the existing ingress points, never awaited: `a2a/conversation/speaker-contact.ts` (the `ChannelContactRef` read carries `lastSeenAt`; a new contact is stamped in its INSERT), the MCP harness participant read (`chat-send-harness.ts`), and the inbound channel message enrichment (`player-one-registrations/runtime/dispatcher.ts` `enrichInboundWithContact`).
- Column + `idx_contacts_list_last_seen (listId, lastSeenAt)`; pinned in `orchestration-schema.test.ts`; census note updated. `sort: "lastSeen"` = `lastSeenAt IS NULL, lastSeenAt DESC, displayName, id`.
- The People & agents tab opens on Last seen and shows "Seen 5m ago"; the Contacts page offers By name / Last seen and shows it on cards.

## 3. A changed picture across A2A

- The sender names which picture it is: a base64url SHA-256 of its source file, 22 characters (`a2a/profile/picture-version.ts`, cached per file on size and mtime, so a message costs one stat). On the wire author as `avatarVersion` beside `avatarPath` (agent: its avatar file; operator: the card's stored copy), and on the share card as `pictureVersion`. Both optional: an older peer reads nothing new, and an older sender's picture is imported once and kept, as before.
- The receiver keeps the version beside its copy: `<key>.version` in the shared-avatar store (`avatar-store.ts`, read once per key then from memory; never served because the route answers only the three picture extensions). `writeA2aSharedAvatar({ version })`; a write without one forgets any old version.
- Hosted side (`peer-picture.ts` `resolveA2aPeerAuthorAvatar`): same version or none keeps the copy; a different version fetches once from the same path on the approved return origin and replaces the copy under the same key; failure memory is per key and version (an hour), and the old face answers meanwhile.
- Importing side (`resolveA2aImportedAgentAvatar`, called from `ingress.ts` for outgoing grants): a reply naming a different version fetches the SHARE CARD's own picture URL on the publication's origin (person-approved), never a path the reply named.
- Card refresh (`service.ts` `refreshProfileOnto`): a card naming the kept version fetches no picture; a pairing stores the card's version with its copy (`pairing/outgoing.ts`). Behaviour change: a picture that fails to arrive now KEEPS ours; only a card saying `picture: false` removes it (it used to remove ours on any missing picture).
- RULING ({a80}, 2026-09-24, confirmed): this relaxes the 2026-09-20/22 "imported and kept" ruling for the picture only. A changed picture follows the other side on the next exchange, without anybody pressing Refresh card; that is the gap the operator asked to close. The NAME of an imported agent still changes only on Refresh card, and must stay that way. Nothing is fetched on a timer, and an unchanged picture costs nothing. `skills/agent-sharing` and `skill-data/ui-agent-sharing` say so.
- The replaced copy's `?v=` (mtime) changes, so the speaker's contact takes it through the ingress's existing changed-picture write, and pages redraw via `contacts.changed`.

## 4. Branding's operator fields

- `SiteSettings` lost `userName`, `userRole`, `userAvatarDataUrl`; no default "User" name. `readLegacyOperatorSiteSettings` is the one reader left (the card migration's). `writeSiteSettings` carries whatever an older install stored through verbatim, so a move that has not run (or failed and retries) still finds them.
- Branding no longer materialises or serves the operator's avatar. `/__branding__/user-avatar.png` is a plain 404 even with an old file on disk. DECISION: 404, not a redirect to the card's picture, because the `/__branding__` route is public (CORS `*`, read pre-auth by the login screen): a redirect would publish the operator's face and the card picture's unguessable path. Nothing in the repo links the old address since `02d21071b`; a stale tab falls back to Gravatar and initials.
- `brandSourceHash` lost the avatar input, so every instance re-materialises its branding once on the next boot.
- `2026-09-24-branding-operator-fields-cleanup` (boot-once, introducedIn 0.3.257) removes the three keys from `site-settings.json` and from `plugin-state.json`'s `siteSettings` (other keys kept, rename-replaced) and deletes the old `user-avatar.png`.
- RULING ({a80}, 2026-09-24): not by release number. It runs only when the card migration's marker `completedAt` is at least 14 days old (`BRANDING_OPERATOR_FIELDS_KEPT_DAYS`), so a rollback to the build before the card (which reads these fields) still finds them in that window. A missing marker or an unreadable `completedAt` keeps them. Pinned: deferred at 13 days and at 14 days minus 1 ms, runs at exactly 14.
- The runner gained `deferral(context)` for this (`migrations/types.ts`, `index.ts`, README): asked after `verify` (a tenant already in the target shape is still marked at once) and before `run`; a reason means outcome `deferred`, no run, no marker, one INFO line, asked again next boot. A throw would have logged a failure on every boot for two weeks. A throwing deferral is a failure and never runs.
- The marker key moved to `migrations/marker-key.ts` so a migration can read another's marker without importing the runner (index -> registry -> migration cycle).

## Instruments

- A scoped type check that is not a whole-tree one: `npx oxlint --type-aware --type-check <files>` from `runtime/` reports TypeScript compiler errors for the named files only. For `ui/`: `PATH=../runtime/node_modules/.bin:$PATH oxlint --type-aware --type-check --tsconfig tsconfig.app.json <files>` (ui has no tsgolint of its own). Verified with a planted TS2322 in each project before trusting a clean run.
- `oxfmt` refuses paths with `..`: format `platform-tests/` files from inside it with `../runtime/node_modules/.bin/oxfmt --config ../runtime/.oxfmtrc.jsonc`; without `--config` it silently uses 80-column defaults.

## Tests

Runtime: `flowdown/runtime/contact-events.test.ts`, `gateway/server/contacts-events.test.ts`, `flowdown/runtime/contact-last-seen.test.ts`, `migrations/2026-09-24-branding-operator-fields-cleanup.test.ts` (new); `contactsGateway.test.ts`, `speaker-contact.test.ts`, `chat.harness-send.test.ts`, `orchestration-schema.test.ts`, `peer-picture.test.ts`, `service.test.ts`, `share-route.test.ts`, `envelope.test.ts`, `outbound.test.ts`, `ingress.test.ts`, `instance-overview.test.ts` (extended). Platform: `dispatcher-inbound-last-seen.test.ts` (new), `branding-assets.test.ts`, `site-settings-patch.test.ts`. UI: `contacts-page-live.test.tsx` (new), `connections-people-tab.test.tsx`, `session-speakers.test.ts`, `operator-identity.test.tsx`. Runner: `migrations/index.test.ts` (deferral). Mutations bit: the picture version compare (4 tests), the cleanup's marker guard (1 test), the 14-day gate (the 13/14-day test).

## Current retrieval

- [contacts directory](../../../concepts/decisions/contacts-directory.md)
- an internal note
