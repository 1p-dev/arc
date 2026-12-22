---
date: 2026-11-18
kind: decision
tags: [trash, trash-tool, trash-purge, purge, empty-trash, restore, permission-card, agent-equivalent, ui-trash, session-recovery, runDeleteOp, expectedKeys, digest]
topic: Agents list, restore and empty the Trash with the deferred trash tool; emptying is the operator's yes on a trash-purge card that names the scope and the exact count
---

# The agent Trash tool (2026-11-18)

Frank's yes (18 Nov, through the Arc coordinator): agents could restore one exact chat (`oc_sessions_restore_from_trash`) and permanently delete exact keys (`oc_sessions_delete` permanent, `oc_sessions_batch` up to 100), but nothing listed the Trash or emptied it; only the Trash page called `trash.list`, and ui-trash said coverage was partial.

## What was built

- **`trash`** (`runtime/src/agents/tools/sessions/trash-tool.ts`), deferred, in `TOOLS_SESSION_RECOVERY` (main only), `ownerOnly`, in the owner-only fallbacks and never aliasable. Why main and owner: the Trash is the whole instance's, every agent's deleted chats in every project, the same class as the recovery tools main already holds; a worker or coordinator works inside a project. The tool also refuses a sandboxed agent (`sandboxed_agent`), a turn the operator-device decider denies (another person's or a hosted chat, a channel stranger: `operator_only`), and a call that names no chat.
- **list**: `trashChatList` / `trashChatCount` / `trashChatProjectCounts` with the page's own filters, every project unless `projectId` (id or exact name), `limit` up to 200 and `offset`/`next`. The page's hidden runs (`:subagent:`, `:flowdown:`, `:cron:`, with the `:subagent:a2a-`, `:subagent:job-` and `agent:passthrough:aa:` carve-outs) are counted in the note and listed only with `includeHidden: true`. The runtime copy is `TRASH_PAGE_VISIBILITY` (`trash/purge-scope.ts`), pinned to the UI's sidebar fragments by `purge-scope.ui-parity.test.ts`.
- **restore**: up to 100 exact keys through `runRestoreFromTrashOp`, unchanged; a chosen child restored with its parent in the same call is reported `with: <root>`.
- **purge**: scope `selection` (keys), `project` or `all` (never a default), `includeHidden`. It raises a `trash-purge` permission card (`canon/permission-requests-trash.ts`) and deletes nothing. The card carries `count` and `digest` (sha256 of the sorted keys as JSON) and no agent-written reason, so nothing an agent wrote sits beside the count.

## How the count holds

- One reader, `readTrashPurgeSet` (`trash/purge-scope.ts`), synchronous over node:sqlite: the roots (a row whose parent is not in the listed set; a chosen child folds into a chosen parent) and the union of their `trashChatSubtreeKeys`, which can include children filed under another project and hidden runs under a visible root.
- `checkTrashPurgeChange` (host `checkChange`, every raise whatever raised it) re-reads the set and the project name (`trashProjectName`, the id when the project is gone): a forged name or count never reaches a card.
- `applyTrashPurgeRequest` (host `apply`, dynamic import only) re-reads it at Allow: any change, the same count of other chats included, throws "Nothing was deleted: ... Ask again." and the card stays open. Purges run one at a time (a module queue on `globalThis`), so a second card's check reads what the first left.
- Per root: skipped (`left`) if no longer in the Trash; kept if its subtree now holds a key not counted (trashed under it after the card); kept if `session_group.get` shows a live chat under it (read without side effects); then `runDeleteOp(c, root, "permanent", counted)`.

## The review's blocker, and the fix

The independent Opus review found the first cut checked once at Allow and then let each `runDeleteOp` move and delete whatever its `syncTrashTree` found linked under the root by its turn: a chat trashed under a later root, or a live child appearing after the pre-check, would be moved into the Trash and deleted uncounted. `runDeleteOp` and `syncTrashTree` now take an optional `expectedKeys`; with it, a resolved live tree or a moved Trash tree naming any other key throws `trash_purge_tree_uncounted:<keys>` before `trash.move` and again before any `sessions.delete`. The old callers pass none and behave as before (`trash-ops.expected-keys.test.ts` pins both).

Gotchas worth keeping:
- `session_group.get` without `includeTrashed` leaves out trashed children but keeps the asked-for chat, so for a trashed root `resolveTrashTree` gives the root plus any LIVE descendants, and `trash.move` would take those live ones into the Trash. A child restored on its own lives under a trashed parent.
- `resolveTrashTree` calls `chat.abort` on every member before anything else, live children included, which is why the purge reads the group first without side effects.
- A failed `runDeleteOp` may already have removed some transcripts before `trash.purge` refused; the Trash rows stay, and Delete again finishes them (`sessions.delete` reads an absent file as `already_absent`).
- The browser waits 30 s for `permission.request.resolve`; a long purge outlasts it. The card now says "Still working on it. This card updates when it is done; answer again in a moment to see how it went.", the registry answers a second click during an apply with "This answer is still being applied", and a card whose window closed while its apply ran gets two more minutes after the apply fails instead of staying pending with no timer.

## Moves

The Trash operations (`runDeleteOp`, `runRestoreFromTrashOp`, `syncTrashTree`, `resolveTrashTree` and helpers) moved unchanged from `session-recovery.ts` into `agents/tools/sessions/trash-ops.ts`; `oc_sessions_delete`, `oc_sessions_restore_from_trash`, `oc_sessions_batch` and `oc_sessions_recover_all` import them.

## Skills

ui-trash: coverage full; how an agent lists, restores and empties the Trash; empty it with `trash` purge only, never `oc_sessions_delete`/`oc_sessions_batch` in permanent mode (those take no card). heal-chat-recovery lists the Trash with `trash`. player-one-ui describes the card (Trash icon, Delete and No, no Permissions link).
