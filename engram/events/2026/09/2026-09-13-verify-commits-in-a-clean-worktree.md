# Verify a commit in a clean worktree with `tsc -b`, never the shared tree (2026-09-13)

What happened. 35b465fe2 staged `ui/src/components/chat/ModelMenuPopover.tsx`
whole, which swept another session's uncommitted tooltip edits (an import of
`EXPANDING_CONTROL_TOOLTIP_DELAY_MS` and a `delayMs` prop that
`ComposerActionTooltip.tsx` does not export on main) into the commit. Local
`tsc` passed because it checked the shared tree, where the dependency existed
uncommitted; the host built the commit and refused it. A first fix
(46485def5) added tests but not the separation and failed the same way.

Fix that worked (b9b1a9230). Rebuild the file's committed content from the
last good commit plus the intended hunks, write it to the index from a blob
(`git hash-object -w` + `git update-index --cacheinfo 100644,<blob>,<path>`)
so the shared tree is untouched, commit, then verify the COMMIT:
`git worktree add --detach /tmp/chk HEAD`, symlink `ui/node_modules`, run
`npx tsc -b` in `ui/` (the host's gate is build mode across project
references, not `tsc --noEmit -p tsconfig.app.json`), then
`git worktree remove --force /tmp/chk`. `git stash` is not safe in the shared
tree. Rule from the coordinator (player-one-ac): no tag while main is red; a
site-wide behaviour change (the submenu placement rule) needs a test before
it rides a tag. Related: the frozen memory on concurrent-session commit
scoping (stage shared files hunk by hunk).
