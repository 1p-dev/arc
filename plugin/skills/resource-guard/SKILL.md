---
name: resource-guard
description: "Reduce memory or disk pressure on this instance before the container is OOM-killed or the disk fills: read resource status, find the biggest reducible consumers, and shed load or free space cooperatively while never touching interactive chats. Tools: oc_resource_status, job_list, job_status, job_cancel, worker_list, worker_cancel, oc_subagents, process, exec. Triggers: memory pressure, memory critically low, resource guard, running out of memory, reduce load, OOM, shed load, disk pressure, disk full, running out of disk, free disk space, out of disk."
tags: [resources, memory, disk, operations, safety]
tier: deferred
metadata:
  openclaw:
    emoji: "🛡"
---

# Resource Guard

Everything on this instance -- every chat, job, and background process -- shares one container with a hard memory limit. Hitting it means the kernel kills the whole container at once, and interrupted work re-creates the pressure after restart. Your goal: release memory pressure with the smallest possible loss of work, then tell the user plainly what you did.

## What's available

- `oc_resource_status` -- the container's envelope: pressure state, used vs limit, top processes by memory, and disk usage per watched mount with a breakdown of what is taking the space. Your measurement and your verification. If it is missing on this build, read the cgroup directly with `exec` (`memory.current` vs `memory.max` under `/sys/fs/cgroup/...` from `/proc/self/cgroup`) and `df` for disk.
- Ownership lookups: `process` (background exec sessions), `worker_list` + `job_list`/`job_status` (which job owns which worker), `oc_subagents` (live subagent runs). A process parented to the gateway that none of these claim is unowned.
- Shedding levers: `job_cancel` (resumable later via `job_resume`), `worker_cancel` (cooperative), `oc_subagents` kill, `process` kill, or `exec` a targeted `kill <pid>` for an unowned process.

## The way we do it

- **Never stop interactive chats.** People come first; only background work is shed.
- **Smallest loss first.** Pause/cancel resumable jobs before cancelling workers, workers before killing subagents, and kill a raw process last -- that one loses its work outright.
- **Re-measure after every action** and stop shedding as soon as the state drops below high. Do not start new work or spawn subagents while pressure is high or critical.
- **Narrate as you act**: what you stopped, why it was chosen over the alternatives, what survives, and afterwards one summary with before/after numbers and what to restart later (staggered, not all at once).
- **If nothing reducible is running** (the top consumer is the gateway itself), kill nothing: report the numbers and the largest consumers -- a restart decision belongs to the operator. If memory keeps climbing despite shedding, say a restart may be coming rather than letting it surprise anyone.

## Disk pressure

A full disk is quieter and nastier than OOM: nothing crashes, but config writes, transcripts, and databases silently stop persisting. An automatic cleanup pass (history rollups, cron run-log pruning, WAL truncation) has already run before you were called -- if you are here, it was not enough.

- **Measure first.** `oc_resource_status` shows usage per mount and the attribution table (which grower owns the space). The alert that woke you carries the same table. Verify with `du -sh` on the named paths before and after each action.
- **Free space in this order, largest reducible first:**
  1. The media cache (`media/` in the state dir) -- downloaded/converted artifacts, safe to prune old entries.
  2. Old cron run logs and rotated/archived session transcripts already past their retention policy.
  3. Workspace temporary files: build outputs, downloaded archives, scratch data an agent left behind.
  4. SQLite `VACUUM` on the biggest database only if the table shows it dominating and the win is worthwhile (it needs free space to run and blocks writers briefly).
- **Never delete user data without asking.** Documents, source trees, and anything an agent produced FOR the user are theirs; caches, logs, and temporaries are yours to clean. When in doubt, list the candidate and its size, and ask.
- **Do not write large files while critical** -- including your own work products. Free first, then resume.
- **Re-measure after every action** and stop as soon as the state drops below high. Finish with one summary: what you removed, how much space each item freed, and what you deliberately spared. If nothing reducible remains (the space is all user data or live databases), report the numbers and hand the decision to the operator -- a bigger disk may simply be needed.
