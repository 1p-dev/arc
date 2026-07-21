---
name: migrate-memory-systems
description: One-time migration that sweeps every existing memory system and moves each to the v2 home + shape — non-agent systems into the shared "Memory systems" workspace, an agent's primary memory into <agent-ws>/memory — relocating its Fold project WITHOUT a re-index (the `fold_relocate` tool) and normalising the contract files (README/READ/WRITE), zones, and access. Load when the operator asks to migrate / relocate / upgrade / consolidate existing memory systems to the new layout. Idempotent and re-runnable; skips systems already in their v2 home.
metadata:
  openclaw:
    emoji: "📦"
---

# Migrate memory systems to the v2 home + shape

New memory systems are already created in the v2 layout. This migration moves the **existing (legacy)** ones into the same homes and shape, **in place**, so old and new look identical. It's a sweep: enumerate every system, migrate the ones not yet in their v2 home, skip the rest.

The registry is path-based (`workspace_path` + `system_root` per row), so a half-migrated instance keeps working — old and new coexist. That's what makes this safe to run incrementally and re-run.

## The v2 target (what each system is moving toward)

- **Non-agent system** (operator/shared — `owners` isn't a single real agent) → the shared, pinned **"Memory systems"** workspace: `~/.openclaw/workspaces/memory-systems/memories/<slug>`. Keep the `memories/<slug>` infix.
- **Agent's primary memory** (`owners` is one real agent — `<agent>-mem`, `<agent>-engram`, or the legacy `engram` owned by `main`) → **inside the agent's own workspace**: `<agent-ws>/memory`, with the Fold-indexed content at `<agent-ws>/memory/memory/`. Resolve `<agent-ws>` from the agent's **registered** workspace path (it is NOT always `workspaces/<id>` — `coordinator`/`mediator` live at `agents/<id>/workspace`, some are custom mounts). If that agent ALREADY has a system at `<agent-ws>/memory`, this one is an extra → send it to the shared workspace instead, and note it.
- **Shape (both):** contract files (`README.md`/`READ.md`/`WRITE.md`) at the system root; `system/` holds `access.json` + `settings.json` (+ `changelog.md`/`sleep-log.md`); `memory/` holds the Fold-indexed zones `inbox/ concepts/<cat>/ events/ library/ user/`.

## Before you start

1. **Ensure the shared workspace exists** (it's ensured at boot, but confirm a "Memory systems" workspace is present and pinned before relying on it).
2. **List + classify.** `memory_system_list`, then for each decide: already in its v2 home? (compare `system_root` to the target) → skip. Otherwise → agent-primary or non-agent target.
3. **Dry-run first.** Print the full plan — every system, its current `system_root`, its target, and what cleanup it needs — and let the operator look before you move anything. Don't migrate silently.
4. **One at a time, never mid-sleep.** Migrate systems sequentially. Before touching one, use `engram_status` to confirm that its Memory Space has no active or queued sleep run. A move during a sleep pass corrupts both. Skip it and revisit it when Engram is clear.

## Per-system procedure

Do these in order. Each step checks "already done?" so a re-run resumes cleanly.

1. **Snapshot the binding.** `memory_system_get` — record `system_root`, `workspace_path`, `fold_project` (+ `fold_project_id`), `owners`, and the current README/READ/WRITE bodies. (Legacy `engram` systems: also note the `engram/` or `fold/engram/` sub-shape and any `memory.md`.)
2. **Move the directory — copy, verify, only then delete.** Follow *Moving a directory safely* below to the letter. NEVER `mv` a tree in one shot, and NEVER remove the source before the destination is proven byte-complete. Preserve contents exactly — do not reshuffle files yet. This is the single most dangerous step: every file here is irreplaceable operator data.
3. **Re-home the Fold project — no re-index.** Call **`fold_relocate`** with `slug`, `new_system_root` (the folder you just moved the system to), and `new_workspace_path` (the shared "Memory systems" ws, or the agent's own). It re-points the system's existing Fold project at the new content dir (`<new_system_root>/memory/`) **without re-scanning** — the embeddings stay valid because the files only changed absolute path, not content or relative structure — **and in the same call updates the registry `workspace_path` + `system_root` while preserving the `fold_project_id` binding**. This is the whole reason migration is cheap; never fall back to detach+create+reindex (that throws the index away). A system with **no Fold project at all** (never attached — nothing indexed, nothing to lose) instead gets one at its new home via **`memory_system_attach_fold`** after the move; keep the two paths straight (attach on a bound system verifies + heals its binding — and heals a moved root by relocating **plus reindexing**, the very cost `fold_relocate` avoids — while relocate errors on an unbound one).
4. **Verify the registry.** `fold_relocate` already carried the path update + binding through (step 3), so this is a check, not a re-register — there is nothing left to write here. Confirm the row now shows the new `system_root`/`workspace_path` and still has its `fold_project_id`.
5. **Normalise the on-disk shape** (only if the system isn't already two-zone):
   - Move a legacy `access.json` at the root → `system/access.json`.
   - Move legacy content out of `engram/concepts`, `engram/inbox`, or root-level `concepts/`/`inbox/` into `memory/concepts/`, `memory/inbox/`.
   - Scaffold any missing zone dirs: `memory/events/`, `memory/user/`.
   - A legacy `memory.md`: file its contents into `memory/inbox/` (let the next engram pass consolidate) rather than leaving it at the root.
6. **Clean up the contract files** (this is where most stale state lives):
   - **README.md** — ensure the **first heading** is a real title (it becomes the UI name), and add a one-line **`## Summary`** near the top if absent (it's what shows beside the system in other agents' search results). Don't rewrite the operator's prose; just guarantee those two.
   - **READ.md** — rewrite the layout/structure section to describe the v2 zones (`inbox/ concepts/ events/ library/ user/`) and drop any references to the old location or old folder names. Keep the system's own voice/category descriptions.
   - **WRITE.md** — make the filing rules **zone-aware**: curated inbox → `concepts/`/`events/`; `library/` is sharded (reference, mechanical tidy only); `user/` is organize-once (the operator's own drops, tidied once then left alone); `untouched` mounts are never reorganised. Remove instructions that assumed the old shape. (The reserved Engram run prompt owns the per-zone consolidation behaviour — don't restate it.)
7. **Normalise access.** Ensure `access.json` has the `*` row; **drop the retired `p` (promote) flag**; make sure the owner has `s:true` and `*` is what the operator intends. Use `memory_system_update_access` so the cache refreshes.
8. **Write zones — preserve everything else in settings.** Ensure `settings.json` carries a `zones` config (default set, plus any `untouched` mount the operator has). The dir copy already brought the system's `settings.json` across, so its **sleep settings** (`threshold_files` / `threshold_minutes` / `enabled`) and `memory_write_skill` are intact — keep them. Use `memory_system_settings_set` (it read-modify-writes only the fields you pass); **never rewrite the whole settings object** — writing the full `MemorySystemSettings` blindly is the known clobber footgun that drops `memory_write_skill` and zones. A migrated system keeps the same sleep cadence it had.
9. **De-register the old standalone workspace.** The legacy `mem-<slug>` / `<agent>-mem` had its own named-workspace row so the Files tab could resolve it. The v2 home is a subdir of an already-registered workspace (the shared "Memory systems" ws, or the agent's own), so the old row is now dangling — remove it. Do NOT create a new one.
10. **Re-derive + verify (mind Fold's indexing time).** Run **`memory_system_rescan`** with the system's slug — it re-derives `title`/`summary`/categories from the README at the new root (Fold binding untouched). Then confirm: the Files tab resolves the new `system_root`; the inbox/zones look intact; and `context_search` as the owner returns hits. Because `fold_relocate` is metadata-only, the index survives the move and search should work **immediately** — if a relocated system comes back empty, treat that as a real failure, stop and investigate (do not delete the source). The exception is a system you had to **fresh-attach** via `memory_system_attach_fold` (it had no prior Fold project): its new index builds over time, so give Fold a beat, check the project's stats/status before calling it searchable, and don't fail it just because the first search is empty while the index is still filling. Fold indexing is not instant.
11. **Record the outcome** for the final report (migrated / skipped-already-v2 / skipped-busy / failed-with-recovery).

## Moving a directory safely (copy → verify → only then delete)

This is the heart of the migration and the only place data can be lost. Treat it as sacred. Do it per system, never in a batch.

1. **Pre-move inventory.** Build a manifest of the source tree: every file's relative path, its byte size, and a content hash. Record the total file count and total bytes. Include dotfiles and empty dirs. `exec` something like `find <src> -type f -printf '%P\t%s\n' | sort` plus a hash pass (`find <src> -type f -exec sha256sum {} \;`); keep the manifest in memory (and note it in the report).
2. **Copy, do not move.** Recursively COPY the tree to the destination, preserving structure, timestamps and permissions (`cp -a`, `rsync -a`, or equivalent). The source stays untouched.
3. **Post-move verification (must pass before anything is deleted).** Re-inventory the DESTINATION the same way. It passes only if: the file count matches exactly, every source relative path exists at the destination, and every file's size AND hash match the manifest. A single mismatch, extra file, or missing file = FAIL.
4. **Only on a clean pass, remove the source.** Delete the old directory only after step 3 passes byte-for-byte. If step 3 fails for any reason (mismatch, tool error, interrupted copy), STOP: leave BOTH copies in place, do not delete anything, do not update the registry to the new path, and report the system as failed with the exact source + destination paths so the operator can inspect. A left-behind duplicate is safe; a deleted original is not.
5. **Re-run safety.** If a prior run copied but hadn't yet deleted the source (both exist), re-verify the destination against the source before removing — never assume the earlier copy finished. If the destination already exists and passes verification, the copy step is a no-op.

Never rely on a move that reports success without the post-move hash check. Never delete on a "probably fine". When in doubt, keep both and report.

## Legacy `engram` — modernise where clean, judge where not

A legacy engram (`is_legacy_engram = 1`) lives at `<ws>/engram/` or `<ws>/fold/engram/` with a `memory.md`, and it holds the most valuable, oldest data. The catch: `<ws>/fold` is **also the agent's working-corpus Fold root**, so **one Fold project indexes both** the engram memory (`engram/` subfolder) and whatever working files sit in `fold/`. That conflation means a **perfect** reshape into the clean new layout (engram at `<agent-ws>/memory/memory/`, its **own** Fold project separate from the working corpus) is not always safe: re-rooting the shared project would drop the working-corpus indexing, and telling engram content apart from stray working files isn't always clean.

So treat each legacy engram as a **judgement call, per system** — modernise it only when you can do so cleanly:

- **Clean case → modernise.** If you can cleanly separate the engram content from the working corpus AND re-home its Fold index without risking either, back it up first and normalise it into the new shape (the per-system procedure + *Moving a directory safely*), then clear `is_legacy_engram`.
- **Messy case → leave it working.** If the Fold attach covers the wrong or mixed set (extra folders, working files tangled with engram content), or you cannot tell engram from working files safely, **leave the legacy system exactly as it is** — it's registered, contract-filed and searchable, so it works. Record it for the operator and move on. A working legacy shape beats a half-broken "modern" one. **Make its `WRITE.md` match its real layout** — where its inbox, concepts, events and old `memory.md` actually live — so the engram agent and `save_memory` keep filing into the right places. A left-alone system still needs a WRITE.md that describes the shape it's in, not the shape it "should" be.
- **Never force it.** Do not attempt a reshape that could scramble the Fold index or lose engram content. When in doubt, leave it, note it, and let the operator decide.

## Hard constraints

- **Never lose a single user file.** This is the overriding rule; everything else yields to it. Always copy → verify (count + per-file size + hash) → only then delete, per *Moving a directory safely*. Never `mv` a tree in one shot, never delete a source before the destination is proven complete, never delete on a "probably fine". On any partial failure leave BOTH copies in place, don't update the registry, and print the exact recovery command. A left-behind duplicate is harmless; a lost original is catastrophic. The migration is re-runnable — a clean resume beats a forced completion.
- **Preserve the index.** Always relocate Fold via `fold_relocate` (no re-index). If `fold_relocate` is unavailable or fails, **stop on that system** and report it — do not detach/recreate (that loses the embeddings and burns a full re-index).
- **Don't touch `untouched` mounts.** For a system with a mounted zone (e.g. a Google Drive), move the system's own files and re-point the mount config to the new path, but **never move or reorganise the mount's contents** — and remember only `~/.openclaw` and `/data/state` are on the persistent volume.
- **Keep slugs.** Migrate location + shape, not identity. Renaming a slug breaks its `fold:<slug>` source and every access/reference that names it — out of scope here.
- **Idempotent.** Every step is guarded by a "already in v2?" check; running the sweep twice is a no-op on already-migrated systems.

## If something goes seriously wrong

If a system hits something you can't safely recover — a move that half-completed and won't verify, `fold_relocate` erroring on every retry, a system you can't classify, or anything where the data looks at risk — **stop on that system.** Leave BOTH copies in place, do not touch the registry, and either move on to the others or stop the whole run if the problem is systemic. Then:

1. **File it.** Load the `bug-report` skill and submit a short, factual report: what you were doing, which system (slug + both paths), the exact error, and what you left in place.
2. **Tell the operator plainly, without alarm.** Something needs a hand from support, you've kept everything safe, and support will sort it out quickly. Ask them to contact support. For example: *"I've hit something I don't want to force on my own with one of your memories. I've left everything exactly as it was, nothing is lost. Could you contact support? They'll get it sorted quickly."*

Do not retry indefinitely, do not force it, and never delete anything to "clean up". A stalled migration with all data intact is a good outcome; a forced one that lost a memory is not.

## Final report

A short summary: how many migrated, skipped (already v2 / busy), and failed (with the per-system recovery note). List anything you flagged for the operator (engram ambiguity, an agent that already had a `<agent-ws>/memory`, a system you couldn't classify, anything filed to support).
