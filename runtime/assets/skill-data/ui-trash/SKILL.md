---
name: ui-trash
description: "The Trash page (/trash): deleted chats grouped by project, with preview, individual and bulk restore, and permanent deletion, linked child chats included. Load when the operator wants a deleted chat back, asks what is in the Trash, or wants it emptied; the trash tool lists, restores and, on the operator's yes on a card, empties it."
tags: [trash, deleted, delete, restore, recover, undelete, empty-trash, permanent, bulk, selection, child-chats, preview, project-scope, generation, safety, chat-label, trash-tool, purge, cron-runs]
parent: ui-assistant
metadata:
  player-one:
    emoji: "🗑️"
disable-model-invocation: true
---

# Trash (/trash)

Trash holds deleted chats until they are restored or permanently removed. It follows the persisted scope in the global project dropdown, showing one project's deleted chats or grouping every project's rows when **All projects** is selected. It has no scope control or special global default of its own. The list uses search-free infinite loading, counted selection and project-wide actions.

**Hide is not deletion.** Hiding a chat removes only its sidebar row, leaves the chat live and searchable, and offers **Unhide** from the open chat's action menu. Only deleted chats appear here.

Deleting a parent chat moves its complete linked child-chat tree with it. A child chat deleted on its own leaves its parent's linked tree at once, so it no longer lists under the chat that started it, and restoring it puts it back under its parent. A deleted chat also gives up its label (the short name a harness chat is started under), which becomes free for another chat; restoring takes the label back when nobody else holds it, otherwise the chat keeps a short suffix after its label. Restore and permanent deletion use the immutable generation captured when the chat entered Trash. A different newer generation at the same chat key is preserved and causes the old Trash action to refuse rather than overwrite or delete current work. A chat whose first turn never completed carries no generation at all; there is no current work to protect, so it deletes through the ordinary permanent delete.

## Acting on this page

An agent does what the page does with the `trash` tool (deferred: load it with `tools_load`; main and owner only).

- **List**: `trash` action=list, newest first, every project unless `projectId` (an id or exact name) is given, with each project's count, `limit` up to 200 and `offset` from the last page's `next`. A row with `parentKey` is a linked child chat. The cron, subagent and flowdown runs the page leaves out are counted in the note and listed only with `includeHidden: true`. Tell the operator what is there in their words: titles, projects and how long ago, not keys.
- **Restore**: action=restore with `keys`, up to 100 exact keys from the list. Each chat comes back with its linked child chats into its project's sidebar, as the page restores it; a chosen child whose parent is restored in the same call comes back with it. A key not in the Trash is refused and nothing is touched.
- **Empty**: action=purge with `scope` selection (`keys`), project (`projectId`) or all, and `includeHidden` to take the hidden runs too. It deletes nothing itself: it raises a card in the chat that names the scope and the exact number of chats it deletes, linked child chats included, in the runtime's words only, and only the operator's **Delete** on it deletes them. Say in your reply what it deletes and that it cannot be undone. If the Trash changes before they answer, nothing is deleted and the card says to ask again: read the list again and ask again. A chat with a live chat linked under it is kept and named in the answer. Raise the card when the operator asked to empty the Trash or to delete chats for good, not to tidy up on your own: the card is their decision, and an unasked one is noise.
- Name chats by their exact keys from the list. Ask which chat the operator means when a title is not unique; never infer a key from a title.
- `oc_sessions_restore_from_trash` restores one exact chat, and `oc_sessions_delete` in permanent mode removes one exact chat after the operator explicitly confirms that consequence. Empty the Trash with `trash` action=purge, never with `oc_sessions_delete` or `oc_sessions_batch` in permanent mode: those take no card, and the operator's yes on the count is the point. Treat any unverified probe or generation conflict as a refusal, not success. These two, `oc_sessions_batch`, `oc_sessions_recover_all`, `oc_sessions_repoint` and `oc_sessions_adopt` are owner-only and answer like `trash`: a turn the operator is not driving (a contact's message, another instance's chat, a sandboxed agent, work passed on from one of them) gets `operator_only` or `sandboxed_agent` and nothing is touched. Tell the operator; do not retry another way.
- An Arc app never moves, restores or deletes chats: `trash.move`, `trash.restore`, `trash.purge` and `trash.cleanupAbsent` refuse an app's connection (`app_not_permitted`). The page and a chat's Delete are the operator's own connection and are unaffected.
- The page owns preview and row selection. Row selection follows the sidebar's rule: a click or Ctrl/Cmd-click toggles one chat, and a Shift-click adds the range from the last chat clicked and keeps the chats already chosen.

The operator may restore or permanently delete one row, a selection, or every matching chat in a project group. The sidebar's Trash badge counts the same scope, one project or the whole installation under **All projects**, and the sidebar's own **Empty Trash now** empties what that badge counts. Under **All projects** **Delete everything** stands under the page's title at the left, in red, and permanently deletes every project's Trash after a confirmation that states the total; it scrolls away with the page and is gone while chats are selected. Choosing chats shows **N selected** and three actions, **Restore selection (N)**, **Delete selection (N)** and **Clear selection**, at the right end of the page's title row, which stops short of the search and notification icons floating at the top right. The actions are icons with their names (and show their words beside them when the row is wide), the count always reads in full, and the row stays one line, so choosing a chat never moves the list. Broad actions use the complete filtered group, including rows not yet loaded. The progress dialog runs the queue sequentially and can be minimised while the operator uses the rest of Arc; a persistent progress notice restores it. Keep the browser tab open. Cancel stops the remaining items after the current action finishes and does not roll completed work back.

**Force delete broken chats** is an opt-in checkbox in a permanent-delete confirmation, not the default action. Use it only for broken Trash metadata after the operator explicitly approves that exception; an agent's equivalent is `oc_sessions_delete` with `mode: "force_permanent"` on one exact chat, on the same explicit approval. It removes the captured trashed generations. When the frozen root is still the exact current generation, it also removes linked child subtrees omitted by the broken snapshot, child-first. A different current chat at the same key and its children are preserved.

## Related places

- Dashboard -- `/dashboard`
- Active agents -- `/manage/active-agents/by-project`

The `page.navigate` panel command can take the operator to these places when asked. The `web-ui-pages` skill is the authority for any route not listed here.

## Deep material

- The `heal-chat-history` skill holds the chat-generation, parent-child and Trash proof invariants for recovery or deletion faults.
- The `heal-chat-recovery` skill chooses the narrowest safe repair when a restore is incomplete or a chat's transcript identity is broken.

Coverage is full: the `trash` tool lists the Trash per project or all, restores chats by exact key and empties a selection, a project or all of it on the operator's yes on a card. Previewing a trashed chat and choosing rows with the mouse are the page's own; an agent names the chats instead.
