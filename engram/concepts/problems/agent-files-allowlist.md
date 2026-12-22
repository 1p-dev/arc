---
created: 2026-03-18
updated: 2026-09-06
---

# Player One `agents.files.*` Allowlist (ROLE.md Gotcha)

## Problem

`ROLE.md` exists in agent workspaces but does not show up via Player One core `agents.files.list` and cannot be fetched via `agents.files.get`.

## Root cause

Player One core still gates `agents.files.list/get` behind a hardcoded allowlist
(`ALLOWED_FILE_NAMES` derived from `BOOTSTRAP_FILE_NAMES`) in
`runtime/src/gateway/server-methods/agents.ts`. `ROLE.md` is not included, so
both list and get reject it.

## Workaround adopted

The UI Info tab was rewritten to bypass `agents.files.*` entirely:

- Read via `workspace.files.download`
- Write via `workspace.files.upload`

These RPCs do not use the allowlist and therefore can show and edit any workspace file.

## Implication

Any code path that still relies on `agents.files.*` will continue to fail for
`ROLE.md` until Player One deliberately expands the runtime allowlist. This remains a
current Player One constraint despite the historical filename.
