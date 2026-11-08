---
name: todos
description: Use the conversation-scoped todo tool, read-only webchat visualiser, and Markdown checklist rendering. Load when maintaining, showing, or recovering a TODO list for multi-step work.
metadata: {"player-one": {"summary": "The conversation's todo list: the `todo` tool (view, edit, statuses, revision), its read-only webchat card and its checklist format on text channels. For any agent keeping, updating or showing a TODO list, task list or checklist to track progress on multi-step work in this chat.", "emoji": "☑️"}}
tier: deferred
tags: [todos, tasks, planning, conversation]
---

# Conversation TODOs

`todo` stores one ordered list on the current session metadata. It survives transcript compaction and clears when the chat is reset.

- `action: "view"` returns the current `revision`, items, and ready-to-send `markdown`.
- `action: "edit"` replaces the complete list. Keep existing item IDs and pass the last `revision` as `expectedRevision`; on conflict, read the returned current list and reconcile.
- Each item's `text` is the line the user scans: a short note of at most 120 characters. Instructions, IDs, paths, hashes and conditions go in its `detail`, which the web card folds under the line and the text channels leave out.
- Use `pending`, `in_progress`, `completed`, and `failed`. A failed item must include a concise `reason`; keep that reason current when retrying or replacing the work. Keep only work that belongs to this conversation, and clear the list when it no longer carries useful state.

When `channel-webchat` is loaded, the tool call renders as a read-only card. The agent is the only writer, so keep it current with `todo`; do not repeat the whole list in prose unless the user asks. On Telegram and other text channels, use `[-]` pending, `[>]` active, `[x]` completed, and `[!]` failed, with a failure reason on the next indented line. The tool's returned `markdown` already follows this format.
