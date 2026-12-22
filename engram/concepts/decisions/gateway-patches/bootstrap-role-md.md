# bootstrap-role-md

- **Source**: `src/agents/workspace.ts`
- **Was**: `gateway-bootstrap-role-md.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Adds ROLE.md to the bootstrap file system so it is loaded into agent prompts alongside AGENTS.md, USER.md, etc.

## Why

Player One has a hardcoded list of bootstrap filenames. ROLE.md is not in this list, so it is never injected into the agent prompt even when present in the workspace.

## What it patches

ALL `.js` chunks in dist containing `VALID_BOOTSTRAP_NAMES` and `loadWorkspaceBootstrapFiles`:

1. Adds `"ROLE.md"` to the `VALID_BOOTSTRAP_NAMES` Set
2. Adds a ROLE.md entry to the `entries` array in `loadWorkspaceBootstrapFiles`

**Targets:** `workspace-*.js`, `agent-scope-*.js`, `query-expansion-*.js` (all copies)

## Sentinel

`/* patched: bootstrap-role-md */`

## Remove when

Upstream OpenClaw adds ROLE.md to its bootstrap file list.
