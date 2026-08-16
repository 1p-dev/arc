---
name: modernise-memory-space
description: Convert one legacy Memory Space to the modern `memory/` layout in place, preserving its Fold index through a metadata-only relocate rather than a re-index. Load when the operator asks to modernise, convert or upgrade the format of a Memory Space, or when a legacy Space needs the modern shape before something else can proceed. Converts layout only, never location; `migrate-memory-systems` moves a Space's home, and `heal-engram` merges a Space whose content sits on two routes at once.
metadata:
  openclaw:
    emoji: "🧬"
---

# Modernise a legacy Memory Space

Conversion moves the Space's content directory to `memory/` and flips its registry flag. Every relative path *inside* the content root stays exactly where it was, so Fold's project only changes its root and the relocate itself is metadata.

**It still costs a full re-index of that Space, and you tell the operator so before you start.** Moving the files one at a time is churn the workspace watcher reports to Fold, and that batch lands after the relocate as removals against the new root, whose relative paths are identical. Fold drops those memories and re-embeds them from the new location minutes later. Measured on a five-file Space: the index went to zero, then rebuilt itself. Recall for that Space returns nothing in between, and on a large Space this is real time and real provider tokens. Nothing is lost and no file is copied, but this is not a free rename.

## What you are converting

A legacy Space carries its content on one of two routes: `engram/inbox` with `engram/library`, or `inbox` with `library` directly under the registered root. Modern Spaces use `memory/inbox` and `memory/library`. The contract files (`README.md`, `READ.md`, `WRITE.md`) and `system/` live at the registered root in every shape and stay there.

Where the registered root *is* the content root, the contract and setup files were inside the indexed tree and drop out of the index once it moves. That matches the modern layout, where only the memory content is indexed. Say so in your report rather than treating it as loss.

## Stop instead of improvising

- **Both routes hold real content.** That is the ambiguous-layout fault, not a conversion. Merge with `heal-engram` first, then convert.
- **A mounted zone sits inside the moving tree.** Never traverse or move a mount's external contents.
- **The Space's Fold project root is shared with the agent's working corpus.** The trees cannot be separated safely; leave the Space working as it is.
- **The Space has no Fold binding.** Convert, then `memory_system_attach_fold` at the new root. There is no index to preserve, so no relocate.
- **The Space lives in a workspace you cannot reach.** Each agent's workspace is reachable only by that agent. Report the slug and tell the operator they can do it themselves from the Memories page: open the Space, then Files, and move the contents of the old route into `memory/`.

## Order, and why it is this one

1. **Switch sleep off for that Space** with `memory_system_settings_set` (`enabled: false`). It takes partial updates and preserves zones.
2. **Move the files.**
3. **Flip the flag.**
4. **Re-point Fold.**
5. **Verify, then switch sleep back on** and confirm with `engram_status`. Turning it back on schedules a fresh baseline check straight away, which is what re-reads the converted layout.

Sleep goes off first because of the window in the middle: a Space still flagged legacy whose content has reached `memory/` reads as two competing layouts and takes a permanent ambiguity fault. With sleep off that window is inert, and no consolidation run can write into a tree you are moving.

## Moving

`workspace_move_file`, one file at a time, keeping every path under the content root unchanged: `engram/concepts/x.md` becomes `memory/concepts/x.md`. It creates the destination directories as it goes, so the modern tree builds itself. There is no directory move on this surface and none is needed.

It refuses a destination that already exists. Treat that refusal as a stop and report it, rather than moving the file aside under another name.

Inventory both trees with `workspace_list_files` before you start and count them again at the end. Every file is accounted for at its destination, or the conversion is not finished.

## Flipping the flag

`memory_system_register` with `slug`, `workspace_path`, `system_root` and `is_legacy_engram: false`, and nothing else. Omitted Fold fields are preserved; a guessed one corrupts the binding.

## Re-pointing Fold

`fold_relocate` with the **unchanged** `system_root`. Once the files have moved, the indexed root resolves to `<system_root>/memory`, and that is what it re-points to. Leave `reindex` off: nothing under the root changed position.

Run it after the move, never before. It refuses a root that does not exist yet, and that refusal is the guard against relocating onto an empty tree.

Leaving `reindex` off does not keep the index. The watcher's own batch re-indexes the Space regardless, a few minutes later and outside your turn, so treat the flag as "do not queue a second job" rather than as index preservation.

## Leave the zone configuration absent

A legacy Space with no `zones` in its settings resolves to the compatibility default, which names `inbox`, `concepts`, `events`, `library` and `user` -- the shape it actually has. Writing the new-Space zone set would re-police those trees under different policies. This operation converts location within the Space, not policy. Engram refines the taxonomy during a later sleep.

## Done looks like

- `engram_status` shows the Space with sleep enabled and its baseline checking clean on the modern layout. Its `faultAt` and `faultReason` stay behind as diagnostic history; they are not a field you clear, and their presence after a good check means nothing.
- A `context_search` you ran before the conversion returns the same hit **again once re-indexing has finished**, now from its `memory/` path. Immediately after the move it returns nothing, which is the rebuild in progress and not a fault. Tell the operator recall for that Space is briefly cold rather than letting them discover it.
- `memory/inbox` and `memory/library` hold the content, and nothing remains under the old route. The empty directories left behind are harmless.
- `memory_system_rescan` on the slug refreshes the derived registry fields.

## If it stops half way

Re-runnable from the inventory: files already moved are simply no longer at the source, the flag may already be false, and the relocate is safe to repeat.

If Fold errors, stop on that Space and report it. Never detach and recreate the project to force it through -- that loses every embedding and buys a full re-index. Load `bug-report` for anything you cannot safely finish, leave the Space as it stands, and tell the operator plainly that nothing is lost and support will pick it up.
