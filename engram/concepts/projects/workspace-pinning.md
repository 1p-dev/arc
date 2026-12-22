---
created: 2026-03-11
updated: 2026-03-11
---

# Workspace Pinning and Sort by Last Used

Workspace pinning and last-used sorting for the workspace selector UI.

## Database columns

- `isPinned` (INTEGER) -- 0 or 1
- `lastUsedAt` (TEXT) -- ISO timestamp, updated on workspace interaction

## Backend (`workspace-manager.ts`)

- `workspaceSetPinned(workspaceId, isPinned)` -- toggle pin state
- `workspaceTouch(workspaceId)` -- update lastUsedAt timestamp
- `workspaceAutoPinMain()` -- auto-pin default workspace + main agent workspace on startup

## Gateway methods

- `workspace.pin` -- set/unset pin
- `workspace.touch` -- update last used timestamp

## Sort order

`isPinned DESC, lastUsedAt DESC, updatedAt DESC, createdAt ASC`

## UI

- Pin button on WorkspaceSelector cards
- Touch on navigate/tab select

## History
- 2026-03-11: Workspace pinning and last-used sort implemented and deployed to dev-host
