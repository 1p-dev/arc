> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Lanes push only their own branch, by explicit refspec (2026-09-24)

Worktrees share branch refs with the main clone. So `git push origin main` from any worktree pushes the shared local `main`, whatever that holds. On 2026-09-24 that pushed another session's unlanded commit, before its CI had finished.

Lanes push `git push origin HEAD:refs/heads/lane/<name>` (or `git push origin lane/<name>`) only: never `main`, never a bare `git push`, never `--all`. The orchestrator lands to main from a lane worktree's own branch with `HEAD:main`, and a session keeps unlanded merges off local `main`.

## Current retrieval

- [git concurrency and scoped commits](../../../concepts/workflows/git-concurrency-and-scoped-commits.md)
- an internal note
- an internal note
