---
date: 2026-11-16
kind: decision
tags: [sharing, shared-by-you, shared-now, share-row, stop-sharing, admin-page]
topic: The Sharing page's Shared by you tab opens with one list of what is shared now, one row component
---

# Sharing page opens with what is shared now (2026-11-16)

Frank: "the sharing admin page should start with a list of things currently shared, that's what they need to see", then "bad design" on the old read-only copy rows (a squeezed title column, Active, Live and "Live, updated" saying the same thing, six equal buttons).

- `/admin/agent-sharing` (Shared by you) now opens with **Shared now**: every live owned share of every kind in one list, newest first, each a `ShareRow` (`ui/src/components/connections/ShareRow.tsx`, words in `share-row-words.ts`). It replaces `ReadonlyCopyRow` and `OwnedShareRow`.
- A row: kind icon (or the agent's face), name, at most one chip (Live or Copy for a read-only copy; Suspended or Used up where they apply; nothing for a share that simply stands), one meta line (what it is, by whom, when, kind facts, expiry), Open and Copy link, a more menu (New link, Update copy, Make it Live or Freeze as a copy, Open chat), and a small red Stop sharing that asks first. Stop sharing stays on the row, not in the menu, because the End button was already once "hard to see".
- Open on a read-only copy opens the reader's address in a new tab (the tab is opened before `shares.get` answers, since a browser lets only a click open one). On files and invites it opens the chat.
- With nothing shared: "Nothing is shared right now." Below the list: No longer shared (ended or run out), Public links (the settings card: counters, Suspend, limits, Open to anyone; its Copy link, New address and Close moved to the row), and What each kind is.
- Stop sharing is the one word for ending any kind; each kind's confirm still says its own cost.
- No new gateway method: `shares.list` with no `sessionKey` already answers every share and read-only copy of the installation. The runtime keeps no creator on a share, so "by <who>" is the owner's profile name for files and invites and "you" for a copy. A per-share creator would need a runtime field.
- Not checked in a browser: layout was covered by jsdom tests only, and the phone layout (actions drop under the text) wants a look on the browser image.
