---
created: 2026-06-11
updated: 2026-10-19
---
# Git Concurrency And Scoped Commits

Several agent sessions share one worktree and one git index. Treat both as contested state.

## Rules

- A bare `git commit` commits every staged path, including another session's staged work.
- `git commit -- <paths>` avoids foreign staged files but commits the working-tree content of those paths, so it can swallow another session's unstaged hunks in a shared file.
- Use pathspec commits only for files wholly owned by the current session.
- For shared files with mixed hunks, check the staged set first. If no foreign staged entries exist, hunk-stage the intended hunks and commit without a pathspec.
- When staged state is already contested, use a temporary index plus `commit-tree` and `update-ref <old>` compare-and-swap, then reset the committed paths in the shared index so phantom staged deletions do not poison the next normal commit.
- A coordinator is not exempt. On 2026-10-13 a coordinator's `git add <my file> && git commit -m ...` in the shared checkout took three deletions another session had staged (`WorkspaceFileModal.tsx`, `WorkspaceRichMarkdownEditor.tsx` and its test), and main stopped building until the orchestrator restored them; an audit of the coordinator's other commits that day found no other stray file. In the shared checkout commit only with `git commit -m ... -- <my paths>` (just those paths, whatever else is staged), or from a private index (`GIT_INDEX_FILE=<tmp> git read-tree HEAD; git add <paths>; git commit`). Lanes already commit by pathspec in their own worktrees (an internal plan). The pathspec form still carries the hunk caveat above for shared files.
- A rename or other sweep that deletes files is the other way a deletion gets into the index of a shared checkout: an uncommitted deletion is still in the index, so tests that list files with `git ls-files` (the SQLite write census, the flowdown build-context test) fail with ENOENT on the deleted file. Rerun them with `GIT_INDEX_FILE` pointing at a copy of the index where the deletions are staged. Commit such a sweep from a scratch worktree at `origin/main` and push from there, then remove its uncommitted copies from the shared checkout, so another session's unpushed commit on main is not carried along.
- Generated shared files such as `skills-index.json` should only commit entries belonging to the skill edits in scope.
- Never use `git add -A` or `git commit -a` in this shared tree. Stage exact
  paths, then re-check staged status before committing.
- Before staging a regenerated `skills-index.json`, map each changed `md5` to
  the preceding `name` entry in the sorted JSON. A sibling skill edit can change the index even if your task touched only one skill.
- Do not deploy `runtime/` from a dirty working tree just to verify your own
  change. Gateway deploys build whatever uncommitted sibling work is present.
- Never use the openclaw `scripts/committer` helper. It runs
  `git restore --staged :/`, which unstages every other session's in-progress work across the whole tree -- an outage-causing wipe of contested staged state. Stage and commit with explicit, scoped `git add <paths>` + `git commit` instead.
- On a rejected push, do not force-push or autostash a shared tree. Fetch and inspect the divergence and ownership, then coordinate safe integration without moving another session's edits.
- The inverse is not the same rule: **a failed `pull --rebase` is not evidence
  about the push.** Another session's stuck `git am` makes `git pull --rebase` fatal with "It looks like 'git am' is in progress" while the push in the same chained command succeeds. The two lines arrive in the order that predicts failure, so the inference "the push never happened" is made before the eye reaches the push line that contradicts it. Read the push line, and confirm with `git log --oneline origin/main..main`: empty means everything landed, whatever the pull said.
- Do not clear another session's `.git/rebase-apply`. `git am --abort` discards
  their patch, and you cannot tell from the outside whether it holds unlanded work. Report it and let the owner finish or abort it.
- Anything that is not a landing -- candidates, bisects, formatter probes,
  "what would the tool do" checks -- runs in the scratchpad or a throwaway worktree. The shared tree has exactly two legitimate states from your side: HEAD, or a change you are about to commit. A one-minute intermediate state is indistinguishable from a stray edit and costs three people's time to prove harmless.
- Never stash the shared tree: it lifts other sessions' work as well as yours. Recovery of an already existing accidental stash is an explicit owner-coordinated operation, not routine pull/push preparation.
- A typecheck in the shared checkout can accidentally use uncommitted neighbour
  files. Before declaring a scoped UI or package change verified, create a detached worktree at the commit, share only the relevant installed dependency directory, and run the actual host command there (for example, the UI's `npx tsc -b`). This proves the commit is self-contained without stashing or changing the shared checkout. Remove the temporary worktree afterwards.
- Before any push, inspect `origin/main..HEAD`. Every local commit in that range is push cargo regardless of which session authored it; tell affected owners the shipped SHA and ordering before they attempt their own rebase or push. A chained command may skip this session's commit after a failed check and still push sibling commits, so verify HEAD and the outgoing range explicitly.
- Deploy locks are canonical per target host (`deploy-<host>`), not caller-chosen aliases. Acquisition probes legacy names during transition, refuses hostless deploys, preserves distinct lock profiles for unrelated operations, and never unlinks a lock file unless it proves the lock is free. Re-entrancy is explicit so a wrapper cannot deadlock on its own deploy lock.

## Parallel session names do not survive a restart

Parallel Claude sessions on this tree are known to each other, and in commit messages and notes, by short names such as `easy-d8` and `easy-91`, and by area (the shell session, the ui-cards session, the panels session). After a WSL crash or a computer restart the sessions come back under new names, so a name in a note, a log or another session's memory from before the restart may now belong to a different session, or to none.

Before coordinating with a peer (asking it to change a file it owns, handing over a seam, waiting on its work), ask the peers who is who now and confirm which session owns which area today. Do not route a request by a name remembered from before the restart. In durable records, name the area or the lane alongside any session name, so the record still reads after the names change. A lane fleet already works this way: identity is the sessionId, a call-sign is its first three hex characters and names die with processes (`dev-skills/orchestration/SKILL.md`, "The contract both sides share"). See also an internal note for the WSL losses that cause the renames, and an internal note.

## Related

Worktrees share branch refs. A lane pushes its own HEAD to its explicit lane ref, never shared main, a bare push or --all. A landing pushes the reviewed landing HEAD explicitly. Check all outgoing commits before pushing; path-scoped commits do not make a branch push path-scoped. Batch coherent work and verify the resulting commit's actual paths. [Explicit-refspec incident](../../events/2026/09/2026-09-24-push-explicit-refspecs-from-worktrees.md), [batching preference](../../events/2026/09/2026-09-20-batch-commits.md).

**Pushing by URL leaves `origin/*` stale.** The orchestrator pushes with an explicit URL (`git push https://github.com/... <ref>:refs/heads/<branch>`), so git never updates `origin/<branch>` in any worktree, and a later `git rev-parse origin/lane/rc-283` in the main checkout returned the previous head. CI ran on that older sha and the older build was deployed to dev-host a second time, while the operator was told that the Sidekick fixes were going out. Before resolving a branch to a sha for CI or a deploy, run `git fetch origin <branch>` first, or use the sha printed by the push step, then `git log -1 <sha>` and check it is the merge you mean to ship. Evidence: [push by URL](../../events/2026/10/2026-10-02-push-by-url-leaves-origin-refs-stale.md).

- an internal note
- [[skill-and-tool-surface-management]]

## History

- 2026-06-11: Captured after a bare commit swept another session's staged extension-removal work and a pathspec commit swallowed foreign hunks in a shared package file.
- 2026-06-12: Added temporary-index recipe used for a surface-presence scoped commit.
- 2026-06-17: Added exact-path staging, skills-index md5 verification, and
  dirty-gateway deploy cautions from concurrent-session work.
- 2026-07-07: Added the shared-tree stash-pop trap.
- 2026-08-21: Added outgoing-commit cargo checks and canonical per-host deploy-lock rules from the 18 and 20 August events.
- 2026-09-14: Added detached-worktree verification after a shared UI typecheck
  hid a commit's missing dependency.
- 2026-10-13: Added the coordinator pathspec incident and private-index recipe; 2026-10-14 added the deleted-files-in-the-index trap and the scratch-worktree push from the rename session.
