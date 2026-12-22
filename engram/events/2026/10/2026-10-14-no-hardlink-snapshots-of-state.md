> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Never back up a state directory with hard links

On 2026-10-14 the orchestrator took a `cp -al` snapshot of staging-host's state directory (`~/.openclaw`) as a quick backup before a deploy. The gateway kept running, but its next start failed with:

```
Invalid config at ~/.1p/1p.json:
- plugins: plugin: unsafe plugin manifest path: ~/.openclaw/extensions/player-one-models/openclaw.plugin.json (validation)
```

The new runtime failed, and so did the deploy's automatic rollback to the previous runtime, because the cause was on disk, not in the code. staging-host (<gateway-host>) was down from 00:59 to 01:07 UTC.

## Why

`loadPluginManifest` (runtime/src/plugins/manifest.ts) opens the manifest through `openBoundaryFileSync` with `rejectHardlinks: true`. A hard-link snapshot raises every file's link count to 2, and the boundary check reports that as a `validation` failure. Any boundary file read with `rejectHardlinks` fails the same way.

## What to do instead

- Back up with real copies: `sqlite3 <db> "VACUUM INTO '<backup>'"` for each database, and `tar` or plain `cp` for config files and the unit file.
- Check free disk before copying large trees.
- After a move or backup, `find <state> -xdev -type f -links +1` should list nothing new. Older multi-link files inside workspace `node_modules` (esbuild ships some) are unrelated.

## Recovery

Delete the snapshot directory. The originals' link counts return to 1, and the gateway starts at once. Nothing else needs restoring.

## Current retrieval

- an internal note
- an internal note
