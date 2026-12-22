> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The config doc baseline went stale, read email's auth schema, and was not hermetic (#806)

2026-09-24, lane {cb806}, branch `lane/config-baseline-806`.

`runtime/.generated/config-baseline.json` and `.jsonl` are built by `runtime/scripts/generate-config-doc-baseline.ts` (`pnpm config:docs:gen`, check with `pnpm config:docs:check`) through `runtime/src/config/doc-baseline.ts`. Channel schemas are read by importing each bundled channel's `extensions/<id>/src/config-schema.ts` through `runtime/scripts/load-channel-config-surface.ts`.

## What was wrong

- **Stale.** The last full regeneration was 20e4dafe4 (2026-09-08). Three later commits hand-edited single lines because a full `--write` rewrote about 1,300 unrelated lines. Regenerating changed 65 records (55 added, 10 changed, none removed), every one traceable to a tracked commit: inbound routing on seven chat channels (a22a1ba32, 26 records), email OAuth2 auth and inbound filters (f1e159fe0, dedba1bcf, 20 records), the mcp channel (c7ffed858, 10 added plus both heartbeat.target help texts), diagnostics.promptCapture (7dee1f4ee), and six help-text edits (3735902d8, 0a4afa2a7, 5072d7cd5, 26a955ccf, d9f550433).
- **Email mis-read.** `resolveConfigSchemaExport` took the first export ending in `ConfigSchema` (skipping `*AccountConfigSchema`) unless a BUILT `*ChannelConfigSchema` existed. Email's `EmailChannelConfigSchema` is raw zod and `EmailAuthConfigSchema` is exported first, so a regeneration documented the auth union (`channels.email.mode`, `provider`, `connectionRef.*`) as the channel and dropped all 78 `channels.email.accounts.*` records and `defaultAccount`.
- **mcp missing.** Not a bug in the generator: mcp has no `src/config-schema.ts`, so it falls back to its `1p.plugin.json` schema (empty, by design: the channel has nothing to configure), and the records were absent only because nobody regenerated after c7ffed858. Its `channels.mcp` label reads `@openclaw/mcp` because its package.json has no `openclaw.channel` block; adding one would put mcp in the channel catalogue, which setup flows read, so it was left alone.
- **Not hermetic.** The generator spread `process.env` into plugin discovery and the channel catalogue, used a fixed state dir `/tmp/openclaw-config-doc-baseline-state`, passed the runtime dir as a workspace (`runtime/.openclaw/extensions`), and read `dist/channel-catalog.json` (build output) and a catalogue beside the node binary. Measured: `PLAYER_ONE_PLUGIN_CATALOG_PATHS` pointing at a planted catalogue rewrote `channels.mcp`'s label and help in the committed file. In the catalogue, a `global` plugin (state dir `extensions/`) outranks a `bundled` one. Nothing on the dev box triggered any of these on 2026-09-24, so the stale diff itself was clean.
- **Silent fallback.** A channel config-schema module that failed to import fell back to the manifest schema without a word, so a missing dependency on one machine produced a different baseline.
- **Nothing guarded it.** `doc-baseline.integration.test.ts`'s "matches the checked-in generated baseline artifacts" rendered the checked-in JSON and compared it with the checked-in JSONL; it never built from sources. `config:docs:check` ran only inside `release:check`, which no workflow runs.

## What changed

- The loader takes the export NAMED for the channel: `<id>ChannelConfigSchema`, else `<id>ConfigSchema`, case-insensitive and without hyphens (`nextcloud-talk` matches `NextcloudTalkConfigSchema`, `msteams` matches `MSTeamsChannelConfigSchema`), built or raw. All 20 bundled channel modules follow it. No match throws, naming the exports it found. `loadChannelConfigSurfaceModule(modulePath, { channelId })` now requires the id.
- `openConfigDocBaselineSources(repoRoot)` in `doc-baseline.ts` builds the environment from nothing (HOME, state dir, bundled dir, both spellings), uses a fresh `mkdtemp` scratch dir removed afterwards, passes no workspace, and points `catalogPaths` and `officialCatalogPaths` at a file that does not exist.
- A config-schema module that exists but will not load fails the run.
- `pnpm check` runs `config:docs:check` beside `check:base-config-schema`, so the battery's `runtime-boundaries` lane (which derives its steps from `check`) regenerates and compares.

## Cost, and why a script step rather than a test

`config:docs:check`: 12-15 s wall on the dev box, 16-19 s CPU, about 700 MB peak. Nearly all of it is importing the channel config-schema modules, because several import whole runtime barrels: `src/plugin-sdk/irc.ts` alone costs 16 s to import, `plugin-sdk/channel-config-schema` 0.2 s. Discord, telegram, signal, slack and whatsapp schemas also import their full `runtime-api` barrels, so slimming IRC alone just moves the cost. Regenerating inside a vitest test measured 24.6 s of test time and 43 s of transform CPU, and would add 700 MB to a runtime-unit worker, so the script step is the cheaper one. Slimming the channel config-schema imports to `plugin-sdk/channel-config-schema` would cut the check to a few seconds; not done.

The in-vitest run executed under vitest's setup environment and still matched the committed files byte for byte, which is a second machine-independence check.

## Gotchas

- `player-one/plugin-sdk/*` specifiers resolve to `dist/plugin-sdk/*.js` for plain node, and to `src/plugin-sdk/*.ts` under tsx via tsconfig paths. The generator runs under tsx, so it reads the checkout's source even in a worktree whose `node_modules` is a symlink to the main clone.
- Another lane ({L4b}) was removing nine Qwen Portal records by hand on its own branch; after both merge, `pnpm config:docs:gen` settles it.

## Curation follow-up

Obvious related nodes: `engram/events/2026/09/2026-09-06-battery-boundary-checks.md` (the runtime-boundaries lane, now one step longer), an internal note. This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- an internal note
- an internal note
