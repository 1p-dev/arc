---
date: 2026-09-23
topic: dev box, lanes, dependencies
---

> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Never run `pnpm add` or `pnpm install` in a lane worktree whose node_modules is a symlink

Lane worktrees under `player-one-lanes/` symlink `runtime/node_modules` (and `ui/`, `platform-tests/`) to the main clone's. On 2026-09-23 a lane ran `pnpm add -w --lockfile-only` in its worktree to add a dependency. pnpm still installed into the shared tree and rewrote all 65 links in `runtime/node_modules/.bin` relative to the worktree path, so every other lane's `pnpm vitest` and oxlint failed with "not found" for about two minutes until the links were repaired.

How to add a dependency from a lane: edit `package.json`, update the lockfile in the MAIN clone (or leave the lockfile to the coordinator), and never let a package manager write through a symlinked `node_modules`. After any accidental install, check `node_modules/.bin` for broken links (`find runtime/node_modules/.bin -xtype l`).

## Current retrieval

- [git concurrency and scoped commits](../../../concepts/workflows/git-concurrency-and-scoped-commits.md)
- an internal note
- an internal note
