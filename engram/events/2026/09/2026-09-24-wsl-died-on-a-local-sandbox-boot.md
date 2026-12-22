> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# WSL died during a lane's local instance boot with sandbox setup

2026-09-24 04:25:01: the WSL VM stopped. Its journal ends mid-second with no OOM, hung-task or panic record. Windows logged no sleep or crash; the VM's network was torn down at 07:27. Nothing ran until the operator restarted it at 10:26, a six-hour loss.

In that same second, a model-catalogue lane ({L5}) was booting a real test instance under its scratchpad to prove a UI change, and the instance's sandbox setup ran `sudo runtime-principal usage` (jail users). The same boot also ran at 04:23:11 without incident. Alongside it, another lane was checking out a new worktree, writing about 11,000 files. That worktree was left half-written: 11,620 files empty, which means `git worktree remove --force` and a fresh checkout. Memory was fine at 04:17: 12.9 GB free and 0.8 GB of swap used.

Operator, 2026-09-24: "its the sandbox tests probably, always is".

The rule, for every coordinator and lane: never boot a real instance, run sandbox or jail setup (runtime-principal, sandbox users), or run an e2e file on this box. Those proofs run on CI (`with_e2e=yes`) or live on dev-host after a deploy. Local proof is named unit test files through heavy.sh only. A lane whose proof needs an instance says so and hands it to the coordinator for dev-host.

Recovery notes: a lane's worktree after a VM death can hold files emptied to zero bytes. `git diff --numstat` shows them as 0 added and n deleted. Restore them from HEAD, or recreate the worktree, before anyone commits.

## Current retrieval

- an internal note
