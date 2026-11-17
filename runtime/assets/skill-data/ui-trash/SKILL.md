---
name: ui-trash
description: "The Trash page (/trash): deleted chats grouped by project, with preview, individual and bulk restore, and permanent deletion, linked child chats included. Load when the operator wants a deleted chat back or wants Trash emptied; the session recovery tools restore or delete one exact known chat."
tags: [trash, deleted, delete, restore, recover, undelete, empty-trash, permanent, bulk, selection, child-chats, preview, project-scope, generation, safety, chat-label]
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

- The `oc_sessions_restore_from_trash` tool restores an exact known chat and every linked child, verifies their generations and parent links, then clears the complete Trash group.
- The `oc_sessions_delete` tool with permanent mode can irreversibly remove an exact trashed chat group after the operator explicitly confirms that consequence. Treat any unverified probe or generation conflict as a refusal, not success.
- The page owns preview, row selection, project grouping and bulk actions. Row selection follows the sidebar's rule: a click or Ctrl/Cmd-click toggles one chat, and a Shift-click adds the range from the last chat clicked and keeps the chats already chosen. Ask which chat the operator means when an exact key is not available; do not infer one from a title alone.

The operator may restore or permanently delete one row, a selection, or every matching chat in a project group. The sidebar's Trash badge counts the same scope, one project or the whole installation under **All projects**, and the sidebar's own **Empty Trash now** empties what that badge counts. Under **All projects** **Delete everything** stands under the page's title at the left, in red, and permanently deletes every project's Trash after a confirmation that states the total; it scrolls away with the page and is gone while chats are selected. Choosing chats shows **N selected** and three actions, **Restore selection (N)**, **Delete selection (N)** and **Clear selection**, at the right end of the page's title row, which stops short of the search and notification icons floating at the top right. The actions are icons with their names (and show their words beside them when the row is wide), the count always reads in full, and the row stays one line, so choosing a chat never moves the list. Broad actions use the complete filtered group, including rows not yet loaded. The progress dialog runs the queue sequentially and can be minimised while the operator uses the rest of Arc; a persistent progress notice restores it. Keep the browser tab open. Cancel stops the remaining items after the current action finishes and does not roll completed work back.

**Force delete broken chats** is an opt-in checkbox in a permanent-delete confirmation, not the default action. Use it only for broken Trash metadata after the operator explicitly approves that exception. It removes the captured trashed generations. When the frozen root is still the exact current generation, it also removes linked child subtrees omitted by the broken snapshot, child-first. A different current chat at the same key and its children are preserved.

## Related places

- Dashboard -- `/dashboard`
- Active agents -- `/manage/active-agents/by-project`

The `page.navigate` panel command can take the operator to these places when asked. The `web-ui-pages` skill is the authority for any route not listed here.

## Deep material

- The `heal-chat-history` skill holds the chat-generation, parent-child and Trash proof invariants for recovery or deletion faults.
- The `heal-chat-recovery` skill chooses the narrowest safe repair when a restore is incomplete or a chat's transcript identity is broken.

Coverage is partial: exact restore and confirmed permanent deletion have tools; browsing, previewing, selecting and project or selection bulk actions are driven on the page.
