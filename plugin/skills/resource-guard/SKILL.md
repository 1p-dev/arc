---
name: resource-guard
description: "Reduce memory pressure before the container is OOM-killed: read resource status, find the biggest reducible consumers, and shed background load while never touching interactive chats. For disk pressure or a low-disk safeguard, route immediately to heal-diskspace and follow its operator gate. Tools: oc_resource_status, job_list, job_status, job_cancel, worker_list, worker_cancel, oc_subagents, process, exec. Triggers: memory pressure, memory critically low, resource guard, running out of memory, reduce load, OOM, shed load, disk pressure, disk full, free disk space."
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

- **Protected exec reservation without real memory pressure:** load `heal-exec-reservation`. It owns exact-session termination and accounting verification; do not shed unrelated jobs or processes to work around an admission block.
- **Never stop interactive chats.** People come first; only background work is shed.
- **Smallest loss first.** Pause/cancel resumable jobs before cancelling workers, workers before killing subagents, and kill a raw process last -- that one loses its work outright.
- **Re-measure after every action** and stop shedding as soon as the state drops below high. Do not start new work or spawn subagents while pressure is high or critical.
- **Narrate as you act**: what you stopped, why it was chosen over the alternatives, what survives, and afterwards one summary with before/after numbers and what to restart later (staggered, not all at once).
- **If nothing reducible is running** (the top consumer is the gateway itself), kill nothing: report the numbers and the largest consumers -- a restart decision belongs to the operator. If memory keeps climbing despite shedding, say a restart may be coming rather than letting it surprise anyone.

## Disk pressure

Load `heal-diskspace` immediately. It owns the disk-specific health surface, the hard-safeguard operator gate, safe cleanup boundaries, and fresh measurement after every action.

Do not begin disk inspection or apply this memory-shedding sequence first. When the low-disk safeguard is active, stop ordinary work and wait for the operator to choose the recovery chat exactly as `heal-diskspace` directs.
