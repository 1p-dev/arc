---
name: dev-git-flow
parent: dev-core
description: Non-obvious git mechanics for clean history — autosquash, git-absorb, --update-refs stacks, rerere, and when conventional commits stop paying.
metadata: {"player-one":{"emoji":"🌿","always":false}}
disable-model-invocation: true
---

# Git workflow: the moves that aren't obvious

dev-core covers the basics (atomic commits, `--force-with-lease`, branch hygiene). This is the non-obvious layer.

## Fixups that route themselves
The high-leverage pattern isn't "write good commits up front" — it's commit freely, then collapse. Enable `git config --global rebase.autosquash true` and `rebase.updateRefs true` once.
- `git commit --fixup=<sha>` then `git rebase -i` auto-stages it in place. Use `--fixup=amend:<sha>` to also rewrite that commit's message, `--fixup=reword:<sha>` to change *only* the message.
- Don't hunt for the target sha by hand: `git add -p` your fix, then `git absorb --and-rebase` (the `git-absorb` tool). It commutes each hunk against the last 10 commits (`--base <ref>` to widen) and writes the fixup to the one commit it can't reorder past. Hunks that commute with everything are left staged — that's a signal the change is genuinely new, not a fix.

## Stacked branches without a SaaS tool
Stacked diffs (Graphite et al.) buy small reviewable PRs but their cost is cascading rebases when an early PR changes — that's why commercial tooling exists. Native git removes most of that cost:
- `git rebase -i --update-refs main` (or just `rebase.updateRefs true`) rebases the whole stack and moves every intermediate branch ref in one pass. Rebase from the **top** branch of the stack downward.
- Gotcha: it updates local refs only. You must still `git push --force-with-lease` each branch — pass `--force-with-lease=branch:expected-sha` per branch, or loop over the stack. Branches checked out in another worktree are skipped silently.

## Stop re-solving the same conflict
`git config --global rerere.enabled true`. Git records each manual conflict resolution under `.git/rr-cache` and replays it automatically next time the identical hunk conflicts. This is what makes repeated rebases of a long-lived branch (or a frequently re-based stack) actually cheap — without it you re-resolve the same merge by hand on every rebase.

## Worktrees: the bootstrap tax is the catch
`git worktree add` is the right tool for parallel agent/feature work (no stash dance, no re-clone). What bites:
- hooks, refs, remotes, and the object store are **shared**; the index, untracked files, and build output are **per-worktree**. `node_modules` does NOT come along — symlinking it between worktrees breaks the moment dependencies diverge. Use pnpm (global content-addressed store, hard-links per worktree) so each `pnpm install` is near-free instead.
- Two worktrees can't check out the same branch. Submodules aren't auto-initialized.

## Commit messages: where conventional commits stop paying
`type:` prefixes are worth it only for machine consumption (changelog/semver automation). Their failure mode: people treat the prefix as the message and write *less*. The body is where value lives — explain **why** and **what breaks**, not what (the diff shows what). For a breaking change, the body must say what users do about it, not just `BREAKING CHANGE:`. If there's no automated release pipeline reading the prefixes, a precise plain subject beats a `chore:` with no body.

## Large-repo speed (10k+ files)
`git config feature.manyFiles true` (turns on fsmonitor + untracked cache + index v4) and `git maintenance start`. Drops `git status` from ~1s to <100ms and keeps the commit-graph/repack current in the background. Don't skip this and then blame git for being slow on a monorepo.

Go deeper: andrewlock.net's "stacked branches with --update-refs" series; the `tummychow/git-absorb` README for commute semantics and `--base`.
