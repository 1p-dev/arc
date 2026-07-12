---
name: todos
description: Use the conversation-scoped todo tool, editable webchat card, and Markdown checklist rendering. Load when maintaining, showing, or recovering a TODO list for multi-step work.
metadata: {"openclaw": {"emoji": "☑️"}}
tier: deferred
tags: [todos, tasks, planning, conversation]
---

# Conversation TODOs

`todo` stores one ordered list on the current session metadata. It survives transcript compaction but resets with `/new` or `/reset`.

- `action: "view"` returns the current `revision`, items, and ready-to-send `markdown`.
- `action: "edit"` replaces the complete list. Keep existing item IDs and pass the last `revision` as `expectedRevision`; on conflict, read the returned current list and reconcile.
- Use `pending`, `in_progress`, and `completed`. Keep only work that belongs to this conversation, and clear the list when it no longer carries useful state.

When `channel-webchat` is loaded, the tool call renders as an editable card, so do not repeat the whole list in prose unless the user asks. On Telegram and other text channels, include the returned Markdown checklist when the user needs to see the list.