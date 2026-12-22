---
date: 2026-11-15
kind: decision
tags: [chat-meaning, meaning-search, semantic-search, progress, progress-bar, time-left, pace, back-fill, admin-memory, embedding-models, chatMeaning.status, ui-chat-meaning]
topic: Search chats by meaning gets its own page with a progress bar, status and a measured time left
---

# Search chats by meaning: its own page, progress and pace (2026-11-15)

Frank, on the Embedding Models card switched on on dev-host ("256 of 8,422 chat titles and summaries embedded. The rest follow in the background, newest first."): "This should be a proper progress bar and status there - when enabled", then "and probably in its own page - under Memory pages".

## What changed

- **Page**: Admin › Memory › Search chats by meaning, `/admin/chat-meaning` (`ui/src/pages/admin/AdminChatMeaning.tsx`, parts in `pages/admin/chat-meaning/`), after Fold Community in `nav-tree.ts`. Laid out as Fold Community: the switch on one surface with the progress block under it while on; a Model section (Built on, the account it bills, Rebuild on <model>… with its confirmation); What is sent where. `ChatMeaningCard` is gone; Embedding Models keeps one line ("Search chats by meaning starts on the first model here. Manage it →"), and the Chat Index's Search tab links to it. The card had no anchor, so no old link pointed into it.
- **Status line** (`chat-meaning-progress.ts`, decided only from `chatMeaning.status`): Embedding with "About 2h 8m left" (or "Working out the time left"), Up to date with "Last chat embedded 3m ago" (or "Every chat is embedded" when unknown), Paused in amber for three causes: `!serving` (the runtime's reason, which already carries its fix, plus Open Accounts), `problem` (a failed round; it retries on the next), and no counts (the indexer did not answer).
- **Live**: `useChatMeaning` polls every 12 s (`BUSY_POLL_MS`) through `useVisiblePolling` while on, serving and not done; stops when done, when it cannot serve and while the tab is hidden.
- **Runtime fields** on `chatMeaning.status`: `ratePerMinute` and `lastEmbeddedAt`, from `runtime/src/search/chat-meaning/pace.ts`, an in-memory record each back-fill round writes (like `problem.ts`). Read-only, nothing persisted.

## The pace, and why it is measured this way

Each round notes `{ at, embedded, worked, more }` for the bound model's key. A pair of rounds counts only when the first stopped with more to do and the second worked; its rate is the second's units over the gap. The pace is the **lower median** of the pairs in the last 10 minutes, needing at least two. Why: switching on starts a round beside the scheduled one, so two rounds seconds apart read as ~768 a minute against the real ~64; a plain sum over the window overstated the pace up to 2x for the first minutes, and the median of two pairs [768, 64] is still wrong, the lower one is right. A round that could not work (off, cannot serve, no indexer, failed) breaks the run, so nothing is measured across a stop. `ratePerMinute` is given only while on, serving and with no failure standing, so a paused page never shows a stale estimate.

Gotchas:

- After a gateway restart the pace takes about two minutes (three rounds) to come back, and `lastEmbeddedAt` is unknown until the next round stores a vector. The indexer's `search_vectors.embedded_at` column would give a restart-proof last time (`MAX(embedded_at)` in `countUnits`), but that is a search-indexer change and was left out on purpose.
- `deps.now` in `chat-meaning.test.ts`'s world advances a second per call; the pace tests override it with a fixed clock.

## Checks

Gallery `ui/dev-cards/gallery-chat-meaning-page.tsx` (states off, starting, embedding, done, done-unknown, paused-account, paused-failed, paused-index, rebuild, loading, error) and `gallery-chat-meaning.shoot.mjs` (desktop and phone, light and dark, the switch and the rebuild with their writes, names, sideways scroll and 44 px targets).
