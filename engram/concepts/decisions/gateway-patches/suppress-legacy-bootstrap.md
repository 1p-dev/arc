# suppress-legacy-bootstrap

- **Source**: `src/agents/workspace.ts`
- **Was**: `gateway-suppress-legacy-bootstrap.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Replaces the `writeFileIfMissing` calls for SOUL.md, IDENTITY.md, and TOOLS.md in `ensureAgentWorkspace` with calls that write a short deprecation placeholder instead of the default templates.

## Why

Player One seeds SOUL.md, IDENTITY.md, and TOOLS.md into every agent workspace via `writeFileIfMissing`. Without this patch, core recreates the legacy files on every fresh workspace init, wasting prompt tokens. The placeholder prevents core from re-seeding on subsequent starts (writeFileIfMissing is a no-op when the file exists).

## What it patches

ALL `.js` chunks in dist containing `ensureAgentWorkspace` and `soulTemplate`. Replaces the three `writeFileIfMissing(soulPath, soulTemplate)`, `writeFileIfMissing(toolsPath, toolsTemplate)`, and `writeFileIfMissing(identityPath, identityTemplate)` calls with placeholder writes.

## Sentinel

`/* patched: suppress-legacy-bootstrap */`

## Remove when

Upstream OpenClaw drops SOUL.md, IDENTITY.md, and TOOLS.md from its bootstrap seeding.
