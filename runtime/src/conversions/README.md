# One-time conversions

Code that converts an installation made by an older product into one Player One boots from. It runs once per installation, at boot, and only when it detects the old shape. Everything here is temporary and is **removed before open-sourcing**: nothing outside this directory may reach into it, apart from the one call site, the two build entries, the one boot test and the guard-test entries listed under "Removing it".

## easy-instance

Lets a Player One instance boot from a restored export of an old Easy instance (operator decisions, 2026-10-16). Data contents are not converted: memories, notes, transcripts and rows stay as they are. The job is to make the restored files land where Player One looks, with a link for the old location.

**Where it runs.** `ops/deploy/docker-setup.mjs` (the container pre-flight, run as `node` by `ops/deploy/start.sh` after the root ownership sweep) calls `runEasyInstanceConversionAtBoot()` as the first thing in `main()`, before any config is seeded or read and before the gateway starts. Bare metal (mai, host.example.com) never runs the pre-flight, and the gate refuses a tree whose state dir is its config home anyway.

**The gate** (`easy-instance/detect.ts`). With no marker, the tree is converted when any of these holds:

- a real `openclaw.json` or `easy.json` in the state dir and no `1p.json`;
- a non-empty `easy.db` and no non-empty `1p.db`;
- a workspace with a real `.openclaw/` directory and no `1p.json`.

A fresh volume has none of these. The marker `<state>/.converted-from-easy.json` is written `"in-progress"` before the first change and `"complete"` with a report after the last. With `"in-progress"` the run resumes; with `"complete"` (or an unreadable marker) only the old-home link is re-made, at every boot, because `/home/node` is the container overlay.

**The steps, in order** (each idempotent; see `easy-instance/index.ts`):

1. Checkpoint the WAL of every runtime database in the state dir.
2. `easy.db` becomes `1p.db` with its sidecars, through the runtime's own `adoptLegacyDbFile`; never an empty `1p.db`; `quick_check` must pass.
3. Remove the empty stray `state/gateway.db` and `state/orchestration.db`, and `home/jobs/orchestration.db` (a symlink to the live store, which stays a real file).
4. Rewrite `memory_systems.system_root`, `memory_systems.workspace_path` and `workspaces.localPath` from the old config home to `~/.1p` in one transaction. The only content rewrite: Fold paths are compared as text, so no link can serve them.
5. Each workspace's `.openclaw/` becomes `.1p/`, a link left under the old name (host step H3).
6. Remove the custom-skills caches (host step H11e).
7. Remove the old backups and junk: an explicit allowlist in `easy-instance/junk.ts`, with a second fence that refuses live databases, sidecars, the vault key ring and installation marker, boot markers, transcripts, sealed flow builds, flow app data, quarantined attachments, workspaces and the config. The `backups/` and `*.bak.*` files inside `flowdown-builds/flow_build_*` are deliberately kept: each such directory is a sealed artifact whose integrity hash covers every file in it, so deleting one makes that flow refuse to run until it is recompiled. The small copies beside live state files go too (operator decision, 2026-10-17): an agent's `sessions.json.*bak` and `profile.json.bak-*`, `plugin-state.json.bak-*` and `cron/jobs.json.bak`, while `sessions.json`, `profile.json`, `plugin-state.json` and `jobs.json` are fenced. The agents' tree stays protected apart from exactly those two copy shapes, and only as regular files under real directories. A `sessions.json.premigration.bak` goes only when `sessions.db` holds that agent's `migrated_from_json:<id>` marker: without one, the session store still reads it as the agent's only session index (`backup_without_marker` in `config/sessions/store.ts`), so it is kept and reported.
8. Remove old-name config symlinks (`home/openclaw.json`).
9. Set world-readable credential files to 0600 (count logged only).
10. Link `~/.openclaw` to `.1p`, never replacing a real directory.
11. Rename `openclaw.json` (or `easy.json`) to `1p.json`, last. Config content is not touched: `normalizeLegacyConfig` reads old spellings at load. `${OPENCLAW_*}` and `${EASY_*}` placeholders are reported, because substitution throws on them.

A step that cannot finish safely throws, which fails the pre-flight and so the container, rather than letting the gateway boot an empty instance on a half-converted tree.

**Dry run.** Set `PLAYER_ONE_EASY_CONVERSION_DRY_RUN=1` and boot (or run `node /app/deploy/docker-setup.mjs` as `node` inside the image). The plan is printed and nothing changes; the pre-flight then exits non-zero on purpose, because a gateway booted on the unconverted tree would write a fresh config and database that hide the old ones from the real run. Unset the variable to convert.

**Infra's part.** Unpack the platform tar onto the PVC, rename the top-level `openclaw-home/` to `home/` (the chart's subPath; `state/` and `fold/` are unchanged), boot, then take a fresh backup through the platform. `state/quarantined-attachments/` is left untouched.

## Removing it

Outside this directory there are exactly seven sites. `git grep -n -e easy-instance-conversion -e conversions/easy-instance` lists them (and this directory) today, and must list nothing afterwards:

1. Delete this directory, `runtime/src/conversions/`.
2. `ops/deploy/docker-setup.mjs`: delete the `await import("player-one/conversions/easy-instance")` block at the top of `main()`.
3. `runtime/tsdown.config.ts`: delete the `"conversions/easy-instance"` entry in `buildCoreDistEntries`.
4. `runtime/package.json`: delete the `"./conversions/easy-instance"` export.
5. Delete `platform-tests/unit/easy-instance-conversion-boot.test.ts`.
6. `runtime/src/migrations/marker-writers.test.ts`: delete the `runtime/src/conversions/easy-instance/steps.ts` line in `ALLOWLIST` (its "carries no stale allowlist entry" test fails until you do).
7. `runtime/src/player-one-db/sqlite-write-census.test.ts`: delete the two `conversions/easy-instance/steps.ts` entries, in `SQLITE_CONNECTIONS` and under `orchestration.db` in `SQLITE_WRITE_MODULES` (the census fails on an entry with no code left).
8. `runtime/src/backup/census.test.ts`: delete the `"every state database (WAL checkpoint), orchestration.db (Fold path rewrite) and sessions.db (marker read)"` line in `DATABASE_LOCATIONS`, which mirrors the write-census label in step 7 (the backup census fails on a location no write-census label names).

Then run `pnpm tsgo -p tsconfig.json` in `runtime/` and the pre-flight tests in `platform-tests/unit/docker-setup-*.test.ts`. Instances already converted keep working: their `~/.openclaw` link simply stops being re-made, which matters only to stored paths nothing rewrote (old flow and session records), so remove this only once no converted instance needs those.
