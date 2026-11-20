---
name: migrate-memory-systems
description: "One-time migration that sweeps every existing Memory Space to its v2 home without changing its internal layout: shared Spaces into the shared Memory systems workspace, an agent's canonical primary Memory into its own workspace. Relocates the existing Fold project through fold_relocate rather than re-indexing. Idempotent and re-runnable, and skips Spaces already in their v2 home. Load when the operator asks to migrate, relocate, upgrade or consolidate existing Memory Spaces."
metadata:
  player-one:
    emoji: "📦"
---

# Migrate Memory Spaces to their v2 homes

New Memory Spaces are already created in the v2 home. This migration moves **existing legacy Spaces** into the correct home while preserving their real content shape. It is a sweep: enumerate every Space, migrate those not yet in their v2 home and skip the rest. Engram may improve the shape later during sleep.

The registry is path-based (`workspace_path` + `system_root` per row), so old and new copies can coexist while a move is verified. That makes the migration safe to run incrementally and re-run.

## The v2 target

- **Shared Space** (`space_kind: "shared"`) goes to `<registered Memory systems workspace>/memories/<slug>`. Resolve the pinned workspace's current registered path; never guess or hardcode a state directory such as `~/.1p`. Legacy `access.owners` does not make it an agent primary.
- **Canonical agent primary** (`space_kind: "agent"` with a matching `owner_agent_id`) goes inside that agent's registered workspace at `<agent-ws>/memory`. Resolve the agent workspace from its registration, never a guessed path. If another Space already occupies that home, stop and report the conflict.
- **Home only, never shape:** copy the complete registered Space root byte-for-byte. Preserve every relative path, contract, setting, zone, legacy layout flag and indexed file. Engram handles later cleanup and taxonomy changes during sleep.

## Before you start

1. **Ensure the shared workspace exists** (it's ensured at boot, but confirm a "Memory systems" workspace is present and pinned before relying on it).
2. **List + classify.** `memory_system_list`, then for each decide: already in its v2 home? (compare `system_root` to the target) → skip. Otherwise → agent-primary or non-agent target.
3. **Dry-run first.** Print the full plan — every system, its current `system_root`, its target, and what cleanup it needs — and let the operator look before you move anything. Don't migrate silently.
4. **One at a time, never mid-sleep.** Migrate systems sequentially. Before touching one, use `engram_status` to confirm that its Memory Space has no active or queued sleep run. A move during a sleep pass corrupts both. Skip it and revisit it when Engram is clear.

## Per-system procedure

Do these in order. Each step checks "already done?" so a re-run resumes cleanly.

1. **Snapshot the binding.** Use `memory_system_get` and record `system_root`, `workspace_path`, `fold_project`, `fold_project_id`, `space_kind`, `owner_agent_id`, `is_legacy_engram`, settings and contracts.
2. **Copy and verify while keeping the source.** Follow *Moving a directory safely* below. Copy the complete root without changing any relative path. Exclude the contents of configured mounted zones, preserve their configuration and recreate only their mount point or linkage at the same relative path. Verify file count, size and hashes for everything owned by the Space. Keep the source in place after verification.
3. **Re-home the Fold project with both copies present.** Call `fold_relocate` with the verified destination root and containing workspace. It updates Fold and the registry together while preserving the binding. Record whether that atomic relocation committed and which root is now live. Never detach and recreate an existing Fold project. A Space with no prior Fold binding may use `memory_system_attach_fold` at the destination because there is no index to preserve.
4. **Verify the live destination before deleting anything.** Confirm the registry points at the destination, the binding ID is unchanged, the Files view resolves, the real inbox route still exists, and a `raw: true` `context_search` returns a known hit immediately for a relocated project. Recheck destination hashes against the untouched source.
5. **Delete the source only after every check passes.** If relocation, registry, Files, search or hash verification fails, leave both copies intact and report the exact recovery state. Do not point the registry back and forth or retry indefinitely.
6. **Remove the old standalone workspace registration.** Do this only after the old files are safely removed and only when that workspace row is now genuinely unused. Do not create a replacement row for a subdirectory of the agent or shared Memory workspace.
7. **Rescan metadata.** Run `memory_system_rescan` at the destination. It re-derives the title and purpose from `README.md`, the search description from `SUMMARY.md` with legacy README fallback, and categories from the existing layout. It must preserve the Fold binding and legacy layout flag.
8. **Leave cleanup to Engram.** Do not edit contracts, create `SUMMARY.md`, change zones, rewrite settings, move inboxes, manufacture `memory/`, or clear `is_legacy_engram` as part of this location transaction. The normal cleanup pass updates SUMMARY, READ, WRITE and taxonomy later against the verified live shape.
9. **Record the outcome** as migrated, skipped-already-v2, skipped-busy or failed-with-recovery.

## Moving a directory safely

This is the heart of the migration and the only place data can be lost. Treat it as sacred. Do it per system, never in a batch.

1. **Pre-move inventory.** Read `settings.json` first and record every zone with a `mount`. Build a manifest of the Space-owned source tree: every other file's relative path, byte size and content hash, plus empty directories and the mounted-zone linkage metadata. Explicitly prune mounted-zone contents from `find` or any equivalent walk. Record the total owned file count and bytes. Keep the manifest in memory and note it in the report.
2. **Copy, do not move.** Recursively copy the Space-owned tree while staying on the source filesystem and excluding every mounted-zone path (`rsync -a --one-file-system` with explicit excludes, `cp -a -x` with equivalent exclusions, or another verified method). Preserve `settings.json` unchanged. Recreate only each empty mount point or link at the same relative path; never copy the external contents. The source stays untouched.
3. **Verify the copy.** Re-inventory the destination using the same mounted-zone exclusions. It passes only if the owned file count matches exactly, every source relative path exists, and every owned file's size and hash match. Separately verify that each configured mount point still targets the same external source without traversing it. Keep both copies after this check.
4. **Relocate and verify live operation.** Complete steps 3 and 4 of the per-system procedure while the source remains untouched.
5. **Remove the source last.** Delete it only after Fold, registry, Files, search and a final hash comparison all pass. A failure at any point leaves both copies in place.
6. **Re-run safety.** When both copies already exist, verify them again before resuming. Never assume an earlier copy, relocation or validation completed.

Never rely on a move that reports success without the post-move hash check. Never delete on a "probably fine". When in doubt, keep both and report.

## Legacy Engram Spaces

A legacy Engram may index the Space root, an `engram/` wrapper or a mixed working corpus. This migration changes only its absolute home. Preserve its complete internal tree and keep `is_legacy_engram` true. If the indexed root cannot be copied with every relative path unchanged, skip that Space and report it. Converting the layout is `modernise-memory-space`, a separate operation on a Space already in its home; do not improvise one here.

A Space carrying real content on two inbox routes at once is a different problem, and it blocks Sleep rather than the move. Migrate its home as normal, then follow the ambiguous-layout merge in the `heal-engram` skill.

## Hard constraints

- **Never lose a single user file.** This is the overriding rule; everything else yields to it. Always copy → verify (count + per-file size + hash) → only then delete, per *Moving a directory safely*. Never `mv` a tree in one shot, never delete a source before the destination is proven complete, never delete on a "probably fine". On a partial failure, leave both copies in place and make no further registry changes. Report whether `fold_relocate` had already committed and which root the registry currently treats as live; do not point it back and forth. A left-behind duplicate is harmless; a lost original is catastrophic. The migration is re-runnable — a clean resume beats a forced completion.
- **Preserve the index.** Always relocate Fold via `fold_relocate` (no re-index). If `fold_relocate` is unavailable or fails, **stop on that system** and report it — do not detach/recreate (that loses the embeddings and burns a full re-index). The one exception is its refusal `fold_relocate_claimed` or `fold_relocate_not_made_here`: that project is not this system's to move, so follow the step the refusal gives (register at the new root, then `memory_system_attach_fold`), which leaves the project as it is and indexes the system afresh, and say so in the report.
- **Don't traverse mounted zones.** For a Space with a mounted zone, copy only Space-owned files, preserve its settings, and recreate the mount point or linkage at the same relative destination. Never inventory, copy, move, hash or reorganise the mount's external contents. Remember that only `~/.1p` and `/data/state` are on the persistent volume.
- **Keep slugs and shape.** Migrate location only. Renaming a slug or changing an indexed relative path breaks existing references and invalidates metadata-only Fold relocation.
- **Idempotent.** Every step is guarded by a "already in v2?" check; running the sweep twice is a no-op on already-migrated systems.

## If something goes seriously wrong

If a system hits something you can't safely recover — a move that half-completed and won't verify, `fold_relocate` erroring on every retry, a system you can't classify, or anything where the data looks at risk — **stop on that system.** Leave BOTH copies in place, do not touch the registry, and either move on to the others or stop the whole run if the problem is systemic. Then:

1. **File it.** Load the `bug-report` skill and submit a short, factual report: what you were doing, which system (slug + both paths), the exact error, and what you left in place.
2. **Tell the operator plainly, without alarm.** Something needs a hand from support, you've kept everything safe, and support will sort it out quickly. Ask them to contact support. For example: *"I've hit something I don't want to force on my own with one of your memories. I've left everything exactly as it was, nothing is lost. Could you contact support? They'll get it sorted quickly."*

Do not retry indefinitely, do not force it, and never delete anything to "clean up". A stalled migration with all data intact is a good outcome; a forced one that lost a memory is not.

## Final report

A short summary: how many migrated, skipped (already v2 / busy), and failed (with the per-system recovery note). List anything you flagged for the operator (engram ambiguity, an agent that already had a `<agent-ws>/memory`, a system you couldn't classify, anything filed to support).
