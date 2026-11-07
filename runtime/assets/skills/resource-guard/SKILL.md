---
name: resource-guard
description: "Reduce memory pressure before the container is OOM-killed: read resource status, find the biggest reducible consumers, shed background load without touching interactive chats. Disk pressure goes to heal-diskspace. Triggers: memory pressure, memory critically low, running out of memory, OOM, shed load, safe mode, safe mode locked, clear safe mode, background work held after a restart, disk full."
tags: [resources, memory, disk, operations, safety]
tier: deferred
metadata:
  player-one:
    summary: "Relieving memory pressure before the container is OOM-killed: reading `oc_resource_status`, shedding idle browsers, jobs and stray processes without touching interactive chats, and safe mode. For a memory-pressure warning or before heavy parallel work; disk pressure is `heal-diskspace`."
    emoji: "🛡"
---

# Resource Guard

Everything on this instance -- every chat, job, and background process -- shares one container with a hard memory limit. Hitting it means the kernel kills the whole container at once, and interrupted work re-creates the pressure after restart. Your goal: release memory pressure with the smallest possible loss of work, then tell the user plainly what you did.

## What's available

- `oc_resource_status` -- the container's envelope: pressure state, used vs limit, top processes by memory, and disk usage per watched mount with a breakdown of what is taking the space. Your measurement and your verification. If it is missing on this build, read the cgroup directly with `exec` (`memory.current` vs `memory.max` under `/sys/fs/cgroup/...` from `/proc/self/cgroup`) and `df` for disk. Safe mode is startup state, not part of this reading: if your instructions say the instance is in safe mode, its absence from the tool response never means it is over.
- `gatewayMemory` inside that response -- Player One's own footprint, split into live JS heap versus off-heap, with `diagnosis` and its `shedableByAgent` flag. Read this before shedding anything; see the table below. On builds without it, `rssMiB` for the runtime in `topProcesses` is all you get, and you cannot tell retention from allocator growth: say so rather than guessing.
- Ownership lookups: `oc_browser({action:'sessions'})` (the warm host browsers: the managed profile's running browser and any tracked chrome-mcp session, each saying whether it is `stoppable`), `process` (background exec sessions), `worker_list` + `job_list`/`job_status` (which job owns which worker), and `oc_subagents` (live subagent runs). A process parented to the runtime that none of these claim is unowned.
- Shedding levers: `oc_browser({action:'stop', target:'host', profile:'X'})` releases one warm browser (a managed profile keeps its logins and relaunches on the next browser call), `job_cancel` pauses a whole job and its workers, `worker_cancel` stops a single worker cooperatively, `oc_subagents` kills a subagent, and `process` or a targeted `exec` kill stops an unowned non-browser process.
- **`job_cancel` is reversible, so it is a genuine shedding lever.** It asks the workers to stop and marks the job cancelled, but destroys nothing, and it returns before they have stopped -- confirm with `job_status` before reporting the load shed: `job_resume(jobId, reason)` brings the runs, tasks and workers back with their sessions and workspace intact, and the coordinator continues in the run it was already using. Shed a job to reclaim memory and hand the operator the resume, rather than treating cancellation as a last resort. Revived tasks return as `pending`, so an approved plan is re-approved rather than silently resumed.

## First decide whether shedding can help at all

Before you cancel anything, read `gatewayMemory.diagnosis` in `oc_resource_status`. Shedding load only works when the memory belongs to work you can stop. When Player One itself holds it, cancelling jobs costs the user their work and frees nothing.

`shedableByAgent: false` means stop here and report. The `verdict` tells you why:

| Verdict | What it means | What to do |
|---|---|---|
| `healthy` | The runtime is a normal share of the instance. | Look at other processes; the runtime is not your problem. |
| `js-heap` | Most of the resident memory is live JS objects, so something is genuinely retained. | Report it and ask an operator for `debug.heapsnapshot`. Shedding will not release retained objects. |
| `native-arena` | The memory sits in the allocator's main arena, not the JS heap. | Report and escalate for a **full instance restart**. Nothing else reaches it. |
| `native-other` | Off-heap: native allocations, buffers or code. | Report the split and escalate. A heap snapshot will not show this. |
| `unknown` | No reading available. | Treat as unknown, never as healthy. |

Two traps this table exists to prevent:

- **A heap snapshot is not a default move.** When `heapUsedMiB` is small next to `rssMiB`, a snapshot shows a small tidy heap and reads as "no leak" while the instance is dying. Check the verdict first. Snapshots are also expensive: on an instance near its limit, writing one can trigger the very kill you are diagnosing.
- **A runtime restart does not reclaim memory on a container install.** It restarts in place, keeping the same process and the same allocated memory. Only a full instance stop/start replaces the process. Never tell a user a runtime restart will fix a memory problem. Worse, repeated restarts into the same workload are exactly what arms the safe-mode breaker and locks the instance out of background work.

## The way we do it

- **If safe mode is on, the hold is deliberate.** The instance probably ran out of memory on its last run, so background starts, job resumes and scheduled runs are being held on purpose. Diagnose and report; leave the held work held. A single bad restart releases itself in minutes. Repeated ones lock it until either the instance has run healthily for about an hour with a calm memory reading, or an admin presses **Clear safe mode** in the red band at the top of the web UI. Clearing is the admin's button, never yours -- if the operator wants it gone now, tell them where the button is and that admin rights are needed, and say plainly that clearing while memory is still tight invites the next kill.
- **Protected exec reservation without real memory pressure:** load `heal-exec-reservation`. It owns exact-session termination and accounting verification; do not shed unrelated jobs or processes to work around an admission block.
- **Never stop interactive chats.** People come first; only background work is shed.
- **Smallest loss first.** Release an inactive browser (`stoppable: true` in `sessions`) before pausing resumable jobs, pause/cancel jobs before cancelling workers, workers before killing subagents, and kill a raw non-browser process last -- that one loses its work outright.
- **Re-measure after every action** and stop shedding as soon as the state drops below high. Do not start new work or spawn subagents while pressure is high or critical.
- **Narrate as you act**: what you stopped, why it was chosen over the alternatives, what survives, and afterwards one summary with before/after numbers and what to restart later (staggered, not all at once).
- **If nothing reducible is running** (the top consumer is the runtime itself), kill nothing: report the numbers, the largest consumers and the `gatewayMemory.diagnosis` verdict -- the restart decision belongs to the operator, and per the table above it has to be a full instance restart. If memory keeps climbing despite shedding, say a restart may be coming rather than letting it surprise anyone.
- **Release browsers through the browser tool only.** Call `oc_browser({action:'sessions'})`, choose an entry with `stoppable: true` (owned, no active calls, nobody watching it), then call `oc_browser({action:'stop', target:'host', profile:'X'})` and immediately re-run `oc_resource_status`. The managed profile's browser is an ordinary entry here: stopping it closes its tabs, keeps its logins, and the next browser call relaunches it. Stop after one release if pressure has fallen below high. Never stop an entry that is `held` (a visible browser or a human login), one with active calls, or any browser whose ownership is unproved. Do not kill browser PIDs with `process` or `exec`; the browser tool owns the verified cleanup path.

## Disk pressure

Load `heal-diskspace` immediately. It owns the disk-specific health surface, the hard-safeguard operator gate, safe cleanup boundaries, and fresh measurement after every action.

Do not begin disk inspection or apply this memory-shedding sequence first. When the low-disk safeguard is active, stop ordinary work and wait for the operator to choose the recovery chat exactly as `heal-diskspace` directs.

## Where this sits

| Neighbour | When it owns the problem instead |
| --- | --- |
| `heal-exec-reservation` | Exec admission is blocked but `execReservations` is non-zero: that is reservation cleanup, not pressure. Zero reservations with real pressure comes back here. |
| `heal-diskspace` | The pressure is disk, not memory, AND the low-disk safeguard is active or capacity is critical. It has its own operator gate; route immediately. |
| `storage-cleanup` | The operator asked for a routine tidy-up and no safeguard is active. Reclaims only what its published allowlist names, and asks about everything else. Do not use the emergency skill's stop-work framing for this. |
| `heal-troubleshooting` | The symptom is not yet known to be memory. Come here once restarts or memory refusals are in evidence. |
| `bug-report` | The verdict is `js-heap`, `native-arena` or `native-other` and nothing on this instance is reducible. Capture the full `gatewayMemory` block, the pressure state and what was ruled out. |

An unreducible verdict is a finished diagnosis, not a dead end. Report the numbers and hand over rather than shedding work to look busy.
