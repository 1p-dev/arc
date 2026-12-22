---
created: 2026-08-21
updated: 2026-08-21
---
# Resource pressure and turn budget

Gateway pressure combines memory, disk and CPU evidence while the global turn budget bounds executing agent loops. Under the one turn limit (the default since 24 Nov 2026) the budget is the only binding limit and the `main` and `subagent` lanes are opened up; under `turnLimitMode` "lanes" it works alongside the lane widths.

## CPU signal and posture

CPU pressure is sustained cgroup `cpu_throttled_pct`, not utilization. High utilization with no throttling means the workload is receiving CPU; severe throttling can coexist with modest sampled utilization when bursts exceed quota inside individual scheduler periods. The tracker uses a trailing window, immediate escalation to the justified level and one-step hysteretic recovery, and caps CPU posture below a total halt.

The test override joins with the real reading through `max()` so it cannot hide genuine pressure. It feeds the same tracker, snapshot, history and status surfaces as live data. Long-term normal data establishes false-positive headroom but does not identify the lowest harmful threshold.

## Turn execution budget

`withTurnSlot` runs inside the global-lane task and counts actually executing chat, worker, subagent, teammate, cron and Engram loops. Nested operations are exempt because their parent already holds a slot. Under the one turn limit, capacity is `agents.defaults.maxConcurrentTurns`, written once at first start from memory and cores (`config/turn-limit-table.ts`: one turn per 256 MiB of cgroup memory or RAM, at most 8 per core, 4 to 64; `gateway/turn-limit-seed.ts`) and never switched off. Under "lanes" it derives from cgroup CPU with a configured override, a conservative floor, and fail-open behavior when no meaningful limit exists; it disables itself when its bound would not narrow static lane capacity.

Under the one turn limit the operator's own message goes first, in the budget's queue and in its chat's lane, behind only earlier operator messages, and nothing is steered into that chat's running turn while it waits (#224b, 24 Nov 2026). The runner marks it (`agents/pi-embedded-runner/operator-run.ts`, `isOperatorRun`) when the speaker test (`isOperatorMessage`) and the inside rule both say it is the operator's; neither alone is enough. A harness chat's own queue has no operator order yet (question D).

Interactive work has reserved slots and is never held. Background holds can come from disk critical/safeguard, operator pause or pressure posture; priority may move a background request ahead but never exceed the cap. Disk-derived holds update in the asynchronous disk leg so they do not lag one sampling interval behind the disk tracker.

## Verification and operations

A quota equal to the whole node cannot prove CPU throttling. A disposable or systemd-constrained one-CPU harness can: restart after changing quota because capacity is cached at boot, isolate the governor when measuring budget latency, bound load workers from inside the cgroup, then verify quota removal from both service properties and `cpu.max`.

`oc_resource_status` and `sessions.active.queue` expose CPU state, budget, reservations, executing/queued counts and holds. Active Agents provides queue position and operator Pause/Resume. See an internal note, [[active-agents-page]], an internal note, and an internal note.
