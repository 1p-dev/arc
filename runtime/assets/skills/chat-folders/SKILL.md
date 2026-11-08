---
name: chat-folders
description: "Organise Player One sidebar chats into project-specific nested folders. Load when the operator asks to inspect, create, rename, move, reorder or delete chat folders, place chats in a folder, remove chats from folders, or review folder contents. Uses the chat_folders tool from project-set."
tier: deferred
metadata:
  player-one:
    emoji: "🗂️"
    always: false
    summary: "Organize, group or tidy the current Project's sidebar chats into nested folders with the chat_folders tool: list folders and their chats, create, rename, move, reorder and delete folders, and file chats into a folder or back to unfiled. For an operator request about chat folders or sorting the chat list; moving a chat to another Project is a separate Projects operation."
---

# Chat folders

Chat folders organise the current Project's sidebar. They do not cross Project boundaries and there is no all-Projects folder scope.

Use `chat_folders`; never edit `ui.prefs`, 1p.db or preference JSON directly. If the tool is not attached, call `tools_load({ toolsets: ["project-set"] })`.

## Contract

- `list` returns folder ids, names, parents and direct sidebar chat/unread counts.
- `list_chats` pages through one folder by id or exact name. Omit `folder` for unfiled chats and pass `nextCursor` back as `cursor`.
- `create` accepts `name`, optional `parent`, and optional exact `sessionKeys`. Creating and assigning together is atomic.
- `rename`, `move` and `reorder` accept a folder id or exact name. Omit `parent` with `move` to return a folder to the top level.
- `assign` accepts exact `sessionKeys`; omit `folder` to move them to unfiled. Chats from another Project are rejected.
- `delete` removes the named folder and every descendant, but never deletes chats. All affected chats become unfiled. It requires `confirm=true`.

Names are trimmed, limited to 40 characters and unique across the Project. A collision receives the next numeric suffix, such as `Research 2`, `Research 3`.

Pinned state is independent of folder membership. A pinned chat keeps its assignment but appears in Pinned instead of the folder body, so folder pages and direct counts describe the visible folder rows.

## Working method

Inspect before changing. Use exact session keys returned by `list_chats` or the session tools, and make the smallest requested change.

Before deleting, list the folder tree, state how many folders and chats will become unfiled, and obtain explicit confirmation unless the operator's current request already confirms that exact deletion.

After a mutation, run `list` or the relevant `list_chats` page and report the resulting folder names and chat placement.

Moving a chat to another Project is a separate Projects operation. Move it first, then organise it with `chat_folders` from a chat whose current Project is the destination.
