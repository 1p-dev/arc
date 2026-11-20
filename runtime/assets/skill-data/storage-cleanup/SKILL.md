---
name: storage-cleanup
parent: heal
description: "Operator-requested storage cleanup at any disk level, driven by a fixed allowlist of reclaimable caches and expired backups. Measures first, verifies every path against the allowlist before removing it, reports what it will do and what it is deliberately leaving, and asks item by item for anything outside the list. Never decides for itself that something looks disposable."
tier: core
tags: [storage, disk, cleanup, caches, allowlist, operator-gated]
metadata: { "player-one": { "emoji": "\U0001F9F9" } }
---

# Storage cleanup

The operator asked for a tidy-up, usually with the **Clean up storage** button on the Resources page. This is routine housekeeping, not emergency recovery: work has not stopped and nothing is on fire. If the low-disk safeguard is active, stop and use `heal-diskspace` instead.

Your authority here is narrow on purpose. This is the operator's own computer, and its disk holds their work. You reclaim what the allowlist below names, you verify every path before removing it, and you ask about everything else. **Never conclude that something is disposable because it looks like a cache, sounds temporary, or is simply large.** That inference is how an agent deletes someone's project.

## Tell the operator to pay attention

Before you remove anything, put your plan on screen and say plainly that they should read it. Something like: *"Please read this list before I start -- I am about to delete files, and you know what matters to you better than I do."* Do not bury it, do not proceed while they are away, and do not treat silence as agreement. If they are clearly not reading (an instant "yes" to a long list), it is fair to say which single item you would most want them to look at.

## What you may reclaim without asking

Only these. Each is regenerable or already condemned by a retention rule.

| Allowed | What it is | Note |
|---|---|---|
| `$PLAYER_ONE_TOOLS/npm-cache` (including its `_npx` subdirectory) | npm/npx download cache | rebuilt on next install; `_npx` trees unused for a fortnight are already removed automatically, so what is left is recent |
| `$PLAYER_ONE_TOOLS/npm/_cacache` | npm content cache | rebuilt on next install |
| `$PLAYER_ONE_TOOLS/uv/cache` | uv download cache -- **the `cache` subdirectory only** | rebuilt on next install |
| `$PLAYER_ONE_TOOLS/yarn/cache` | yarn cache -- **the `cache` subdirectory only** | rebuilt on next install |
| Browser **cache** dirs inside a managed profile | rendering and HTTP caches | never the profile, cookies or storage |
| `update-backups`, `config-backups`, `cleanup-backups` older than 30 days | superseded backups | keep the newest three regardless of age; never a database's copy before a migration (`<name>.db.pre-v<N>-*`): the runtime keeps and rotates those itself |
| Rotated log files a retention rule has already condemned | old `*.log.N`, rolled archives | never the live log |
| Trash directories the platform owns (`claude-reset-trash` and similar) | already-deleted items | |

## What you never touch

`agents/` and session transcripts. `workspaces/` and any workspace, with the single operator-gated exception below. `memory/` and Memory Spaces. Databases (`sessions.db`, `1p.db`, `vault.db`, `routing.db`, `providers.db`) and their `-wal`/`-shm` sidecars. Skills, `custom-skills`, credentials, `1p.json` and its backups. Anything under `runtime-principals/` -- those are the homes of retired per-agent users, may hold real work an agent left there, and are owned by other UIDs.

**Most of `$PLAYER_ONE_TOOLS` is installed software, not cache.** The persistent tools directory is how this machine keeps tools across restarts, so treat everything in it as installed unless the table above names it. In particular `$PLAYER_ONE_TOOLS/pip` is a package *install* target on `PYTHONPATH` (not a cache), `$PLAYER_ONE_TOOLS/uv/python` holds installed Python runtimes, `$PLAYER_ONE_TOOLS/uv/tools` and `$PLAYER_ONE_TOOLS/pipx` hold installed tools, `$PLAYER_ONE_TOOLS/npm` holds global npm packages, and `$PLAYER_ONE_TOOLS/bin` holds binaries on PATH. Deleting any of those uninstalls working software rather than freeing scratch space. A large SDK (`$PLAYER_ONE_TOOLS/dotnet` and similar) is installed tooling too: it can be reinstalled via the `toolbox` skill, but that is a decision for the operator, not a cleanup.

Not on either list means **ask**, with the size and what it appears to be. Do not guess. The one thing worth actively looking for inside a workspace is below, and it is still an ask.

## Stranded repository copies in synced folders

Git repository metadata is excluded from cloud sync, because a two-way sync corrupts a repository rather than copying it. Folders synced before that exclusion existed can still hold a `.git` directory that no longer updates and may be large -- a repository's history is often bigger than the files beside it.

When you are cleaning up, look for `.git` inside cloud-synced workspace folders and report what you find with sizes. Then **ask, per folder, and take a plain yes**. Never batch them into one confirmation, and never fold them into a summary of things you are about to remove anyway.

Be honest about what removal costs, because it is not a cache: deleting `.git` throws away the project's entire version history and every uncommitted change, and nothing regenerates it. It is safe only when the project also lives somewhere else -- a GitHub or GitLab remote it was cloned from, or a copy on the operator's own machine. If they do not know, the answer is leave it.

Two things you cannot do here, and should say so rather than imply otherwise: a copy sitting on the operator's cloud drive is on their drive, not this disk, so it is theirs to delete from there; and a `.git` in a workspace that is *not* cloud-synced is an ordinary working repository, so leave it alone entirely.

## Check everything

Verification is the job, not a formality. For every candidate, in order:

1. **Confirm it exists and measure it.** A path from a stale reading may already be gone.
2. **Confirm it is the path you think it is.** Resolve it. If it is a symlink, do not follow it -- report it and skip.
3. **Confirm it matches the allowlist by path, not by name.** A directory called `cache` somewhere in a workspace is a workspace file. The allowlist is about location.
4. **Confirm it is not in use.** Do not clear a package cache while an install or build is running.
5. **Confirm the age rule** for anything time-gated, and keep the newest three backups whatever their age.

Then, and only then, remove it. One item at a time, never a combined command, and never a wildcard that could match more than you checked.

After each removal, take a fresh resource reading and report the before and after. If a removal frees far less or far more than you measured, stop and say so -- the difference means your measurement was wrong, and the next removal is built on the same mistake.

## Reading the storage figures

`oc_resource_status({ refresh: true })` gives you fresh mounts and attribution. Two properties change what you should conclude:

- An entry marked `truncated` (and `atLeast`) was measured by a scan that hit its limit, so it is **larger** than the number shown. It can outrank an entry that currently looks bigger.
- The attributed entries do not add up to the used figure. Each mount reports the difference as `unmeasuredMiB`, and the Resources page shows it as **System**. It is a subtraction, not a folder: there is nothing in it to delete. A large System share on a disk that holds only Arc's data means a category is under-reported, not that the machine's own files grew.

Measure a candidate directly rather than trusting a category total, and keep the check on the same filesystem.

## Finish

Report what you removed, how much each item actually freed, what you deliberately left and why, and anything you skipped because it needed a decision. If the operator declined an item, do not raise it again in the same session.

If nothing on the allowlist is worth reclaiming, say so directly: a disk filled with the operator's own work is not a problem you can tidy away, and telling them that is more useful than deleting something marginal to look busy.
