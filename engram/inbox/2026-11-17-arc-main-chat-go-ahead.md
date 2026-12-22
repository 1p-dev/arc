---
date: 2026-11-17
kind: event
tags: [arc, main chat, management chat, go-ahead, ArcGoAhead, isArcMainChat, arcMain, session_team.get, session_team.tree, KnownSession, Main pill]
topic: The arc go-ahead shows in the management chat, which leads no division: arcMain on the top row of a team read
---

# The arc go-ahead follows the management chat (2026-11-17)

Found by the co-manager lane ("Not done" in `2026-11-17-division-with-several-managers.md`). Plan: an internal plan, "the management chat leads no division".

## The bug

`isArcMainChat` (`ui/src/components/chat/SessionPlace.tsx`) read the chat's own row: a session that leads a division, with no `arcTeam` and no role. That was the main chat of an arc built before 17 Nov. Since then the main chat is the chat no session started, with divisions below it, and it leads nothing. So `ArcGoAhead` ("Go-ahead for this arc", in the information panel, `ChatHeaderControls`) never showed for a new arc, and the Main pill never drew on its main chat either (both read `sessionRole`).

The runtime was already right: `arc.approve` refuses only a session with a lead above it (`not_arc_top`), and `approvedArcOf` reads `arcApprovedAt` on the top of the tree. Only the UI could not find the chat.

## The rule

- **Old:** `arcTeamsLed` non-empty, no `arcTeam`, no role.
- **New:** a chat no session started (no `reportsTo`, `spawnedBy` or `parentSessionKey`), with no `arcTeam` and no role, that either leads a division itself (the old shape, kept) or has a live direct report that leads one (`arcTeamsLed` non-empty). A chat over several arcs is the same chat. A division's lead has a chat above it, so it is not one; a plain top chat with no division below it is not one.

## Where the fact lives

The browser cannot see "a division below it": `session_team.get` lists a chat's helpers inside a 24 hour window, 64 at most, so a division's lead quiet for a day sits behind "More helpers". So the runtime says it.

- `runtime/src/chat-catalog/session-team-arc-main.ts`: `readArcMain` (the full judgement, for a top row) and `arcMainOnChain` (the positive only, from a lead chain). The main chat's shape is `isMainChat` in `sessions/arc-team.ts`, now exported, so the founding rule and this share one definition; a row whose own entry names a starter (`parentRelation`) is not a top either. `readArcMain` looks first at the reports the team read already holds (its window of recent helpers and their entries) and asks the catalogue only when some report is unseen: the direct reports are read a page of 100 at a time by key (`idx_session_index_root_lead`), each page with one batched entry read, stopping at the first lead of a division. It returns undefined, not false, when a report's entry could not be read and none led, so a transient store failure cannot clear a flag a browser held.
- `session_team.get` stamps `arcMain` on the top row it returns: true, false or nothing on `current` when the asked-for chat is the top; `false` on `current` when it has a chat above it (this clears a flag held from when it was the top); and `true` (never false) on `leads[0]` when the chat on the chain that reports to it leads a division. `session_team.tree` stamps its root. Other rows carry nothing. No new RPC; the field is `arcMain?: boolean` on `SessionGroupMember`.
- UI: `KnownSession` keeps `arcMain`. `rememberSessions` leaves what it holds when a row says nothing of it, so a read of a division's chat, which lists the main chat in its lead chain without looking, cannot drop the main chat's go-ahead. A row that says false clears it. `sessionRole` returns Main when `arcMain` is true, then falls back to the old row-only rule, so an arc built before 17 Nov (and a runtime that predates the field) still shows it.

## Cost, and what is not covered

- A plain top chat with more live direct helpers than the team read's window holds (a long-lived main chat with hundreds of helpers) costs one page of keys and entries per 100 reports on each `session_team.get` of that chat, which the UI caches for 30 seconds and refetches on structural events (1.5 second throttle). A top chat whose helpers are all in the window, and an arc main chat with a recent manager, cost nothing extra. No cap: a cap would give a false negative. If the scan shows in a profile, the replacement is a column on `session_index`, not a cap. A negative answer is not cached on purpose: a division just founded would stay hidden.
- `session_group.get` rows do not carry `arcMain` (nothing in the UI remembers them).
- The chain's positive does not apply the Trash filter the top's own read does (`readLeadChainRows` reads `deletedAt IS NULL`), so for a moment after a division's lead is trashed a read from below it can say true where the top's own read says false. The next read of the top settles it.
- The Main pill on a team-chat card for a new-shape main chat stays unpilled until the browser has read that chat or a chat in its tree.
- `rememberSessions` evicts the longest-held of 2000 sessions, which could be a main chat's flag; the panel then waits for the next team read (30 seconds at most).

## Tests

- Runtime `chat-catalog/session-team-arc-main.test.ts`: the new shape, a quiet lead outside the window, several arcs, a lead past the first page, a plain top chat (with and without helpers, and with exactly one full page of plain reports), a trashed lead and a lead further down, a top chat with a role, a division or a starter on its own row, a chat moved under another, an unreadable report, the old shape, a division's lead and a worker, the chain's positive (two and three levels), its silence and a division led further down, the tree root.
- UI `test/arc-go-ahead.test.tsx`: the new shape shows it, a plain top chat and a division's lead do not, the old shape still does (existing cases), and the real path (`useSessionTeam` through `rememberSessions` to `ArcGoAhead`: the read of the open chat, the lookless read keeping it, a false read clearing it, and a division lead's read that lists the main chat above it).
- Screenshots: `ui/dev-cards/gallery-arc-go-ahead.shoot.mjs` on the chat settings gallery (`?arc=main|given|old|division`), desktop and phone, light and dark. The phone shot showed the heading and the given date each breaking in two; the header row now wraps (`flex-wrap`), so the state drops under the heading when there is no room.

## Live check on dev-host (after a roll)

In an arc made today, open the management chat (the top chat) and press the information button: the panel ends in "Go-ahead for this arc", "Not given", with "Give this arc the go-ahead". Open a division's manager chat: no go-ahead, and its Division row names its division. Opening the main chat from a division's chat keeps the panel.
