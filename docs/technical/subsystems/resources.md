# Resource awareness

This page explains the machine health part of [Your installation](https://docs.1p.dev/parts/your-installation/).

Everything an installation runs shares one container with one memory limit, one CPU quota and one set of disks, so a single runaway build can take the whole thing down. Four pieces answer that: a sampler that measures the envelope, a governor and a turn budget that slow background work, a hard safeguard for disk, and a read-only page. The monitor never decides policy, and the page never acts.

## What is measured

The resource monitor (`runtime/src/infra/resource-monitor.ts`) runs one tick loop, with the disk work on its own asynchronous leg so a hung mount cannot stall the memory reading.

| Signal | Source |
|---|---|
| Memory | cgroup `memory.current` minus `file` and, on cgroup v2, `slab_reclaimable`, so page cache and reclaimable kernel caches (dentries and inodes) are excluded from the working set (#99) |
| Memory ceiling | the smaller of the cgroup limit and what the machine can still give (`/proc/meminfo` `MemAvailable`), never below current usage plus the reserve; reported everywhere, and what command admission is measured against |
| CPU | cgroup throttling percentage, not utilisation |
| Disk | `statfs` on the state directory, the workspaces root and any configured extra paths |
| Processes | the largest by RSS, attributed to the run, agent session and command that started them |
| Storage breakdown | a bounded walk of the known growers, cached for 30 minutes when healthy and 10 under pressure |

The tick is `resources.sampleSeconds`, default 10 seconds, between 2 and 300. The disk leg runs on every tick unless `resources.disk.sampleEveryTicks` says otherwise, and drops to every 2 seconds while disk state is critical or the safeguard is latched.

A missing reading is unknown, never healthy: every tracker fails open, and a sampler that stops reporting is itself treated as pressure.

## Pressure levels

There are four levels, `ok`, `elevated`, `high` and `critical`, and three independent trackers feed them.

| Tracker | elevated | high | critical | De-escalation |
|---|---|---|---|---|
| Memory (`resource-pressure.ts`) | 75% of the limit | 85% | 92% | one level per sample, 5 points below the entry threshold |
| CPU (`resource-cpu.ts`) | 25% mean throttling | 50% | not reachable | one level per sample, 10 points below |
| Disk (`resource-disk.ts`) | 80% used | 90% | 95% | one level per sample, 3 points below |

Beside the percentage sits the **effective ceiling** (`runtime/src/infra/resource-memory-ceiling.ts`). A limit is a promise the machine has to keep, and where it cannot, a container limit larger than the machine's own allocatable memory, no threshold is reachable, because the host evicts the instance long before the fraction moves. The ceiling is the smaller of the limit and what the machine can still hand out, never below current usage plus the reserve, and never above the limit. On an installation whose machine can honour the limit the ceiling *is* the limit.

Command admission works to the ceiling. The pressure percentage does not: it stays on the container limit, so the state, the trend escalation and the governor's posture are decided on exactly the number they were before the ceiling existed. Pressure notices report the ceiling and what bound it alongside, together with how far usage sits above the memory guaranteed to the instance, which is what a host sheds on first.

Escalation is immediate and de-escalation is hysteretic, so a value near a boundary cannot flap the state. Memory escalates one level early in two more cases: a two-minute slope projecting into the limit within five minutes while usage is above 70%, and a kernel-reported reclaim stall (cgroup `memory.pressure`, `some` avg10 above 10 or `full` above 5), which covers what excluding page cache hides. The stall counts only while the cgroup's whole charge, page cache included, is at 70% of the limit or more. Below that the container cannot be reclaiming against its own limit, so the stall belongs to the host (global reclaim or swap on a shared machine) and shedding the container's work would not relieve it.

CPU pressure is sustained throttling over a 60-second window, not utilisation: a busy but unthrottled box is healthy, and a box with no quota reads `ok`. It caps at `high` by design, because halting on starvation would turn slowness into an outage.

## What changes under pressure

The load governor (`runtime/src/infra/resource-governor.ts`) turns the worse of the memory and CPU states into a posture, applied at five choke points: `subagent-spawn`, `job-claim`, `job-resume`, `worker-pacing` and `cron`.

| Posture | From | What is restricted |
|---|---|---|
| `normal` | ok | nothing |
| `conserve` | elevated | background lanes halved (the subagent lane from the turn limit's background share, below), at least 15 seconds between worker spawns |
| `shed` | high | background lanes narrowed to 1, new background spawns paused, job claims and resumes held, recurring scheduled runs deferred |
| `halt` | critical | as `shed` |

Only the subagent, cron and Engram lanes are governed; interactive work is never touched. Under the one turn limit the subagent lane is opened up and never binds, so the governor narrows it from the most background turns the limit lets run (the limit less its reserved slots) instead of from its width. It enforces by default, `resources.governor.mode: "dark"` observes without enforcing, and `resources.governor.enabled: false` returns it to `normal`. A stale or missing snapshot decays the posture to `normal` inside every decision, so a dead sampler cannot leave an installation throttled. After a boot that probably died of memory, safe mode floors the posture at `halt` for ten minutes whatever that configuration says.

Three further levers act alongside the posture.

**The turn limit** (`runtime/src/process/turn-budget.ts`) bounds how many turn loops execute at once, whatever kind of agent holds them. By default (`agents.defaults.turnLimitMode: "global"`) it is the one limit on turns, `agents.defaults.maxConcurrentTurns`. The first start that finds none writes it once, from the memory the gateway may use (its cgroup `memory.max`, else the machine's) and its cores (the CPU quota, else the machine's): one turn per 256 MiB, at most eight per core, from 4 to 64 (`runtime/src/config/turn-limit-table.ts`, `runtime/src/gateway/turn-limit-seed.ts`). After that it is kept as set, and Admin > Runtime (`/admin/gateway`) or a config patch changes it without a restart. The `main` and `subagent` lanes are opened up so they never bind, and every turn waits in the limit's one queue, chat ahead of background work. The operator's own message goes first, in any chat: in the limit's queue and in its chat's own lane it waits ahead of every agent's and system message, behind only the operator's messages already waiting, and while it waits nothing is steered into that chat's running turn ahead of it (#224b). A message counts as the operator's only when two existing tests agree: who wrote it (`isOperatorMessage`, `runtime/src/sessions/message-speaker.ts`) and the inside rule on its turn's origin (`runtime/src/sessions/message-origin.ts`), and only for a turn a message starts (`runtime/src/agents/pi-embedded-runner/operator-run.ts`). Either test alone is too wide: a contact's plain message on a channel reads as "User" to the speaker test, and a teammate's message in a chain the operator started carries the operator's origin. Still open: a coding harness's own queue has no operator order (design question D), so a message the operator sends while a harness turn is still setting up waits, and a later message can be steered into that turn first. Session input hands over as many chats' messages at once as the limit lets turns run, rather than two. `turnLimitMode: "lanes"` is the off switch: the lane widths bind again, session input goes back to two at a time, and the budget is eight loops per CPU core with a floor of four, derived from the CPU quota and disabled when no quota is readable or when it would not narrow the lanes. In either mode two slots are reserved for interactive turns, and background dispatch can be held outright by `disk-critical`, `disk-safeguard` or an operator pause from the queue panel on Active agents (`/manage/active-agents/by-project`), which also shows the budget and each queued run's position. Held work queues rather than failing, and the stuck-task reaper stands down while a hold is up.

**Provider capacity** holds an automatic job resume while every configured account is rate limited, leaving the job armed rather than spending its attempts on turns that die at the first model call.

**Managed browsers** are swept every five minutes: orphans reaped, any owned idle browser released past the idle failsafe (default one hour, `browser.idleFailsafe.idleHours`), and, while the governor enforces `shed` or `halt`, one further release of the longest-idle browser past 30 minutes idle. Releases are recorded as events and marked on the page. See [Managed browser](browser.md).

Command memory is governed always, not only under pressure (`runtime/src/infra/resource-exec-budget.ts`). One command may reserve up to 40% of the same effective ceiling, all active commands share a pool of 50%, and the runtime keeps the greater of 25% or 1 GiB. The fractions are the same on every installation; what differs is the ceiling they apply to, so a machine with nothing left to give refuses a command rather than admitting one it cannot hold. The admission floor is 384 MiB, or 128 MiB for a lightweight command; a command given an explicit `memoryMiB` cap is admitted against that cap instead (at least 128 MiB, at most the per-command share), and a refusal with at least 128 MiB left says how large a capped command would still fit. Reservations are synchronous and worst-case, so a refusal reports remaining protected budget rather than free memory, and the supervisor kills the whole process tree with reason `memory-limit` if it crosses its grant.

## The disk safeguard

Disk exhaustion does not crash-loop, it silently breaks persistence, so it gets a hard latch rather than a posture.

It enters when any watched mount has 1% free or less. Non-main turns and all agent-owned background work stop at once: scheduled runs, heartbeats, team chat and job work. Interactive chats with the configured default agent stay open for recovery, blocked runs return a silent aborted result, blocked user messages stay in their sessions with no replay, and each affected session gets one typed `disk-safeguard` entry per episode. The `heal-diskspace` skill is force-loaded onto the recovery agent even where skill preloading is off. The latch clears only at 5% free or better on two consecutive fresh samples.

Before anyone is alerted, a self-help pass runs at disk `high` or above, at most every ten minutes, reclaiming only what a retention rule has already condemned: the history rollup, a cron run-log sweep, a sessions database WAL checkpoint, and npx install trees unused for a fortnight. The disk is re-measured after it, and the alert fires only if pressure survived.

## History

Every sample records the ceiling beside the limit, and the binding input is written to the event log once at boot and again whenever it changes, so a later reading of the history answers what bounded the instance at the time.

Samples and events go to SQLite at `resource-monitor/history.db` inside the state directory, `~/.1p` on a fresh install, with the runtime as the single writer. Raw samples last 2 hours, one-minute buckets 48 hours and ten-minute buckets 30 days, which keeps a month of history to a few thousand rows; events share the longest window. Retention is overridable under `resources.retention`, and the store fails open: with SQLite unavailable, writes are dropped and reads behave as empty.

## The Resources page

Admin > Resources (`/admin/resources`) is where the reading is seen. It watches and changes nothing: it starts no cleanup of its own, stops no process and closes no browser, and its one control hands the work to an agent.

Its sections are `#memory`, `#cpu`, `#disk`, `#browser-processes` and `#top-processes`, under header tiles, a workload protection band naming the posture and its restrictions (and saying when the governor is only observing), and history charts from 1 hour to 30 days marked with pressure changes, restarts and browser releases. The same reading drives the top-bar gauge and a site-wide banner at high or critical. It reads `system.resources.status`, `.history` and `.events` at `operator.read` scope, plus the `system.resources.pressure` and `.posture` broadcasts.

## Storage attribution and what is reclaimable

Categories on the storage bar are discovered per walk from the children of the state directory and the config home, never hand-listed, so a directory added in a later release is attributed the day it appears. The walk is bounded by 150,000 entries and 15 seconds shared round-robin between targets; `workspaces`, `tools` and `agents` split into their largest children.

The page subtracts the attributed entries from the used figure and shows the difference as the first segment, named System on the machine's root filesystem and Other storage on a separate data volume. It is a subtraction rather than a folder, so there is nothing in it to delete, and every byte the walk failed to measure lands there: an entry marked truncated is larger than shown, and part of the leftover belongs to it.

The agent sees the same remainder. `resource_status`, the disk pressure notices and the job alerts compute it with `diskMountAttribution` in `resource-disk.ts`, which a parity test pins to the page's `diskMountBreakdowns`: each mount reports `attributedMiB`, `unmeasuredMiB` and `scanComplete`, a truncated row carries `atLeast`, and an unreadable one says so. The rows are called the largest consumers only when every row finished and the remainder cannot outrank the top one; otherwise the text names the largest measured row, states the unmeasured share of used space and asks for a targeted `du` (#918).

What may be reclaimed without asking is the fixed allowlist in the `storage-cleanup` skill: package-manager caches under the tools directory (the npm cache including its `_npx` trees, the npm content cache, and the `cache` subdirectory of uv and yarn), cache directories inside a managed browser profile, `config-backups` older than 30 days keeping the newest three, condemned rotated logs, and platform-owned trash directories. Sessions, workspaces, Memory Spaces, databases, skills, credentials and the leftover `runtime-principals` homes of the retired per-agent users are never touched, and most of the tools directory is installed software rather than cache. Anything else is an item-by-item question to the operator.

## Cleaning up

**Clean up storage** in the Storage section calls `system.resources.cleanup.request`, a write-scope method rather than an admin one, because it is the operator asking their own agent to tidy their own disk. The runtime takes a fresh disk reading, then delivers a typed `storage-cleanup-requested` system entry, carrying the mount lines and any truncated category names, into the Site Assist side panel beside the numbers that prompted it. The runtime deletes nothing itself.

Asking the assistant directly reaches the same place. Agents read `resource_status`, advertised as `oc_resource_status`: the envelope, pressure state, CPU, top processes, per-mount disk with its breakdown, active command reservations, the turn budget with its holds and queue positions, browser diagnostics and a recommendation, with `refresh: true` for a fresh reading after a cleanup step. The `resource-guard` skill is the load-shedding procedure built on it, and it routes disk problems to `heal-diskspace` rather than applying memory tactics to a full disk.

## Related

- [Managed browser](browser.md)
- [Jobs and orchestration](jobs.md)
- [Sandboxed agents](sandbox.md)
- [Configuration](../runtime/configuration.md)
- [Health and troubleshooting](../operate/health.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- [Your installation](https://docs.1p.dev/parts/your-installation/)
