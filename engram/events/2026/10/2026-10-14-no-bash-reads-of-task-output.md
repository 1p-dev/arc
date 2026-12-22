> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Don't read background task output with Bash

Date: 2026-10-14. Source: cards coordinator session.

The operator got approval prompts when the coordinator ran `tail`, `cat` or `cd ...;` chains on the session's task output files under `<tmp>/.../tasks/`. Those files are outside the workspace and the scratchpad, so each read asks for approval. A lane agent's `rm` and `cd` chains, run while it removed a worktree, caused the same prompts.

**Why:** the operator is often away, and every prompt stalls the session until they come back.

**How to apply:**
- Wait for the task notification rather than polling its output file.
- For status checks, run plain commands from the repo root, such as `scripts/lock.sh status` and `git -C <repo> log`.
- In lanes, remove worktrees with `git worktree remove --force` and `git worktree prune`, never `rm`.

## Current retrieval

- an internal note
