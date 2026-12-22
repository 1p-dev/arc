---
created: 2026-04-07
updated: 2026-04-07
---

# plugins.allow blocks load.paths plugins

`plugins.allow` in `openclaw.json` is a hard gate. Any plugin not in the allow list is blocked from loading, **including** plugins specified in `plugins.load.paths`. This is not obvious because `load.paths` feels like an explicit "load this plugin" directive, but `allow` takes priority.

## How it happened

1. `ops/deploy/openclaw.json` had `plugins.allow: ["team-orchestration", "whatsapp"]` plus explicit `plugins.load.paths` for both. This worked initially.
2. `docker-setup.mjs` `ensureExtensionInConfig()` (lines 315-325) re-creates `plugins.allow` on every pod start, adding only managed extensions (whatsapp). This overwrites the deploy config's allow list, dropping `team-orchestration`.
3. On pod restart, `team-orchestration` disappears. All plugin RPCs (`agents.profiles`, `job.operatorInbox`, `orchestration.events.since`, `session_index.list`, etc.) return "unknown method".

## Key findings

- **`plugins.allow` is a hard gate** -- non-listed plugins never load, regardless of `load.paths`
- **Built-in extensions** (`dist/extensions/`) auto-discover without needing `allow` or `load.paths` entries. Player One's `plugin-auto-enable.ts` bypasses the allow check for built-ins.
- **`docker-setup.mjs` runs on every pod start** via `installExtensions()`, not just first run. The `.setup-done` marker skips config seeding and template seeding, but `installExtensions()` still runs.
- **SIGUSR1 in-process restart** re-initialises plugins (hook runner, skills-sync) but does NOT re-discover extensions from disk. A full pod restart (or `docker-setup.mjs` re-run) is needed for extension discovery changes.
- **Channel extensions** (Telegram, Discord, etc.) auto-discover but only activate if they have config in `channels.<id>` or `plugins.entries.<id>`.

## Fix applied (2026-04-07)

1. **`ops/deploy/openclaw.json`**: removed `plugins.allow` entirely; removed `/app/dist/extensions/whatsapp` from `plugins.load.paths` (auto-discovers). Only `/app/team-orchestration` remains in `load.paths`.
2. **`docker-setup.mjs`**: `ensureExtensionInConfig()` now deletes `plugins.allow` if it exists instead of creating/populating it.

## Rule

Do not use `plugins.allow`. It is unnecessary for our setup and creates a maintenance trap. Built-in extensions auto-discover; `load.paths` handles non-built-in plugins. If `plugins.allow` appears in any config, delete it.

## History

- 2026-04-07: Discovered on a Kubernetes tenant; both bugs fixed.
