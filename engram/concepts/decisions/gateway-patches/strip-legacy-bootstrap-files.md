# strip-legacy-bootstrap-files

- **Source**: `src/agents/workspace.ts`
- **Was**: `gateway-strip-legacy-bootstrap-files.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Removes SOUL.md, IDENTITY.md, and TOOLS.md from bootstrap file loading so they never appear in agent prompts.

## Why

We have replaced these with ROLE.md (identity/personality) and AGENTS.md (tool guidance). The `agent:bootstrap` hook in the plugin cannot intercept this because `agent:bootstrap` is a user-land hook concept (HOOK.md), not a plugin SDK event -- `api.registerHook("agent:bootstrap", ...)` registers silently and never fires. The only reliable way to prevent injection is to patch the gateway dist.

## What it patches

ALL `.js` chunks in dist containing `loadWorkspaceBootstrapFiles`:

1. Removes the `DEFAULT_SOUL_FILENAME`, `DEFAULT_TOOLS_FILENAME`, and `DEFAULT_IDENTITY_FILENAME` entries from the `entries` array in `loadWorkspaceBootstrapFiles`
2. Removes them from `MINIMAL_BOOTSTRAP_ALLOWLIST`

**Targets:** `workspace-*.js`, `agent-scope-*.js`, `query-expansion-*.js` (all copies)

## Sentinel

`/* patched: strip-legacy-bootstrap-files */`

## Remove when

Upstream OpenClaw drops SOUL.md, IDENTITY.md, and TOOLS.md from its bootstrap file loading, or when a plugin SDK hook for bootstrap file filtering becomes available.
