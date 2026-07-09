---
name: resource-guard
description: "Reduce memory pressure on this instance before the container is OOM-killed: read resource status, find the biggest reducible consumers, and shed load cooperatively (pause or cancel jobs, cancel workers, stop runaway background processes) while never touching interactive chats. Tools: oc_resource_status, job_list, job_status, job_cancel, worker_list, worker_cancel, oc_subagents, process, exec. Triggers: memory pressure, memory critically low, resource guard, running out of memory, reduce load, OOM, shed load."
tags: [resources, memory, operations, safety]
tier: deferred
metadata:
  openclaw:
    emoji: "🛡"
---

# Resource Guard

You have been engaged because this instance is close to its container memory limit. If nothing changes, the kernel will OOM-kill the whole container: every chat, job, and background process dies at once, and interrupted work amplifies the problem after restart. Your job is to release memory pressure with the smallest possible loss of work, then report plainly what you did.

## Ground rules

- **Never stop interactive chats.** People come first; only background work is shed.
- **Cooperative before forceful.** Prefer pausing and checkpointing over cancelling, and cancelling over killing processes.
- **Explain every action** in this chat as you take it: what you stopped, why it was chosen, what survives.
- **Re-measure after every action** with `oc_resource_status`. Stop shedding as soon as the state drops below high.
- Do not spawn subagents or start new background work while pressure is high or critical.

## The loop

1. **Measure.** `oc_resource_status` — note the pressure state, percent of limit, and the top processes by memory. The largest consumers list is your target order. If the tool is not loaded, get it via `tools_load`; if it is unavailable on this build, read the cgroup directly with `exec` (`/sys/fs/cgroup/.../memory.current` vs `memory.max`, `ps -eo pid,ppid,rss,comm --sort=-rss`).
2. **Attribute.** Match heavy processes to their owners: `process` lists background exec sessions; `worker_list` and `job_list`/`job_status` show which jobs own which workers. `oc_subagents` shows live subagent runs. A process whose parent is the gateway but which no job, worker, subagent or exec session claims is unowned.
3. **Shed, smallest loss first.** Work down this ladder until the state leaves high/critical:
   - Ask running coordinators (via their job) to checkpoint and pause; `job_cancel` a queued or just-started low-priority job (it can be `job_resume`d later).
   - `worker_cancel` the workers of the heaviest job — cooperative, they get a chance to stop cleanly.
   - `oc_subagents` kill for a runaway subagent run that ignores cancellation.
   - Kill a runaway background process: `process` kill for tracked exec sessions, or `exec` a targeted `kill <pid>` for an unowned one (the usual culprits: transcription, video, large builds). This is the last resort and loses that process's work.
4. **Verify.** `oc_resource_status` (or the cgroup files) again. If memory keeps climbing towards the limit despite shedding, say so explicitly and notify the operator that a restart may be coming.
5. **Report.** One summary: numbers before and after, every action taken, what was spared, and what the user should restart later (and to stagger restarts rather than relaunching everything at once).

## When it is not the jobs

If the top consumer is the gateway process itself or nothing reducible is running, do not kill anything. Report the numbers, name the largest consumers, and tell the operator what you found — a restart decision at that point is theirs, not yours.
