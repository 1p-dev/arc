---
created: 2026-03-11
updated: 2026-08-21
---

# Plugin State Persistence (plugin-state.json)

Plugin-specific data must not be stored in `openclaw.json`. Player One's config validator rejects unknown top-level keys, causing gateway startup failures.

## Problem

The plugin wrote `preloadSkills` under a `pluginData` key in `openclaw.json`. Player One's strict config schema rejected this, causing a crash loop on startup.

## Solution

Moved persistence from `1p.json` to `plugin-state.json` -- a plugin-owned file in stateDir (`api.runtime.state.resolveStateDir()`).

### Implementation
- `persistPreloadSkills()` shared helper in `debug-utils.ts`
- Startup migration: reads existing `pluginData.preloadSkills` from `1p.json`, merges into `plugin-state.json`, deletes `pluginData` from `1p.json`
- `agent-create.ts` calls `persistPreloadSkills()` for new agents
- `agent.profile.update` RPC handler uses the same helper

## Rule

Never write unknown top-level keys to `1p.json`. Use plugin-owned files in the state directory for plugin-specific persistence. The state dir is stored via `setStateDir()` in `debug-utils.ts`.

## Key files

- `plugin/src/debug-utils.ts` -- `setStateDir()`, `persistPreloadSkills()`
- `plugin/src/agent-provision.ts` -- startup migration
- `plugin/src/tools/agent-create.ts` -- new agent skill persistence

## History

- 2026-03-11: Discovered and fixed; migrated from 1p.json pluginData to plugin-state.json

## Durable registry read failures

Plugin-owned persistence must distinguish a missing file from an unreadable or malformed one. The hosted-site registry caches only successful reads; absence means an empty registry, while other faults surface as HTTP 500 or tool errors, are rate-bounded in logs, and retry on the next call. Concurrent reads coalesce, and a failed read can never seed a later write with fabricated emptiness. Fire-and-forget boot readers own explicit rejection handlers so truthful error propagation cannot become an unhandled-rejection restart loop. See an internal note.
