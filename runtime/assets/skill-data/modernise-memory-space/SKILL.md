---
name: modernise-memory-space
description: "Convert one legacy Memory Space to the modern memory/ layout in place, keeping its Fold index through a metadata-only relocate instead of a re-index. Converts layout only, never location. Load when the operator asks to modernise, convert or upgrade the format of a Memory Space, or when a legacy Space needs the modern shape before something else can proceed. Moving a Space's home, and merging one split across two routes, are other skills."
metadata:
  player-one:
    emoji: "🧬"
---

# Modernise a legacy Memory Space

Conversion moves the Space's content directory to `memory/` and flips its registry flag. Every relative path *inside* the content root stays where it was, so Fold's project only changes its root: `fold_relocate` re-points it as metadata and every memory, vector and embedding survives. Nothing is copied and nothing is re-embedded.

That outcome depends entirely on the order below. Done in the wrong order the same conversion silently destroys the index, so treat the sequence as the procedure rather than as one way of arranging it.

## What you are converting

A legacy Space carries its content on one of two routes: `engram/inbox` with `engram/library`, or `inbox` with `library` directly under the registered root. Modern Spaces use `memory/inbox` and `memory/library`. The contract files (`README.md`, `READ.md`, `WRITE.md`) and `system/` live at the registered root in every shape and stay there.

Where the registered root *is* the content root, the contract and setup files were inside the indexed tree and drop out of the index once it moves. That matches the modern layout, where only memory content is indexed. Say so in your report rather than treating it as loss.

## Stop instead of improvising

- **Both routes hold real content.** That is the ambiguous-layout fault, not a conversion. Merge with `heal-engram` first, then convert.
- **A mounted zone sits inside the moving tree.** Never traverse or move a mount's external contents.
- **The Space's Fold project root is shared with the agent's working corpus.** The trees cannot be separated safely; leave the Space working as it is.
- **The Space has no Fold binding.** Convert, then `memory_system_attach_fold` at the new root. There is no index to preserve, so no relocate.
- **The Space lives in a workspace you cannot reach.** Each agent's workspace is reachable only by that agent. Report the slug and tell the operator they can do it from the Memories page: open the Space, then Files.

## The order

1. **Switch sleep off** for that Space with `memory_system_settings_set` (`enabled: false`), so no consolidation run writes into a tree you are moving.
2. **Flip the flag first.** `memory_system_register` with `slug`, `workspace_path`, `system_root` and `is_legacy_engram: false`, and nothing else. Omitted Fold fields are preserved; a guessed one corrupts the binding. Doing this before the files move is also what makes the conversion safe: a modern row never runs the two-route ambiguity check, so the permanent fault cannot fire while the Space is half-moved.
3. **Create the modern directories** by writing `memory/inbox/.keep` and `memory/library/.keep` with `workspace_write_file`, which creates parent directories as it goes. This is the step that makes the platform resolve the Space's indexed root to `memory/`, and the whole conversion depends on it happening before any content moves. A `.keep` dotfile is invisible to the inbox count. Give it a single newline as its content: the writer rejects an empty body.
4. **`memory_system_rescan` the slug** so the watcher picks up the new indexed root immediately. Its cache otherwise holds the old root for up to a minute, and anything that moves inside that window is reported to Fold as a deletion.
5. **`fold_relocate`** with the **unchanged** `system_root`. It resolves the indexed root itself, finds `memory/`, and re-points the project as metadata. Leave `reindex` off.
6. **Move the content**, one file at a time with `workspace_move_file`, keeping every path under the content root unchanged: `engram/concepts/<topic>.md` becomes `memory/concepts/<topic>.md`.
7. **Delete the two `.keep` files**, verify, and switch sleep back on. Turning it on schedules a fresh baseline check, which re-reads the converted layout.

### Why the order is the whole procedure

The workspace watcher reports file changes to Fold relative to the Space's **indexed root**, and drops anything outside it. Once that root is `memory/`, files leaving `engram/` are outside it and are never reported, while files arriving under `memory/` are reported as changes at paths whose memories already exist, so Fold updates them in place. Measured on a three-memory Space: three memories and three vectors before, the same three after, with the watcher's batches reading `3 changed, 0 removed`.

Move the files before the flag and the directories, and the watcher records each departure as a removal keyed by its relative path. Those paths are identical under the old and new roots, which is the same property that makes the relocate free, so the batch arrives after the relocate and deletes exactly the memories it was meant to preserve. Measured on the same shape: `0 changed, 5 removed`, the index at zero, and a full re-embed four minutes later.

## Moving

`workspace_move_file` refuses a destination that already exists. Treat that refusal as a stop and report it, rather than moving the file aside under another name. The one exception is an inbox note: once the flag is flipped, the Space's baseline check copies notes still on the old inbox route into `memory/inbox` and keeps the originals, so a `memory/inbox` file with the same content as its `engram/inbox` original is already admitted. Delete that original instead of moving it.

Inventory both trees with `workspace_list_files` before you start and count them again at the end. Every file is accounted for at its destination, or the conversion is not finished.

## Leave the zone configuration absent

A legacy Space with no `zones` in its settings resolves to the compatibility default, which names `inbox`, `concepts`, `events`, `library` and `user` -- the shape it actually has. Writing the new-Space zone set would re-police those trees under different policies. This operation converts location within the Space, not policy. Engram refines the taxonomy during a later sleep.

## Done looks like

- `memory/inbox` and `memory/library` hold the content, nothing remains under the old route, and the two `.keep` files are gone. The empty directories left behind are harmless.
- The Space's Fold project reports the **same memory and vector count as before the move**, from a root ending in `memory/`. That count is the proof the index was preserved; a drop to zero means the order went wrong and the Space is re-embedding.
- A `raw: true` `context_search` you ran before the conversion still returns the same hit.
- `engram_status` shows the Space with sleep enabled and its baseline checking clean. Its `faultAt` and `faultReason` stay behind as diagnostic history; they are not a field you clear, and their presence after a good check means nothing.

## If it stops half way

Re-runnable from the inventory: files already moved are no longer at the source, the flag may already be false, and the relocate is safe to repeat.

If Fold errors, stop on that Space and report it. Never detach and recreate the project to force it through: that loses every embedding and buys a full re-index. Load `bug-report` for anything you cannot safely finish, leave the Space as it stands, and tell the operator plainly that nothing is lost and support will pick it up.
