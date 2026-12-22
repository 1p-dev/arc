# suppress-coordinator-yield-announce

- **Source**: `src/agents/subagent-announce.ts`
- **Status**: Active -- a gate in the gateway's own announce flow
- **Sibling of**: [suppress-autobump-announce.md](suppress-autobump-announce.md) (same failure family, different trigger)

## What

Suppresses the spurious "Internal task completion event" that
`runSubagentAnnounceFlow` posts to a parent agent when a **job
coordinator** subagent's run ends because it called `oc_sessions_yield`
to WAIT for a worker -- NOT because the coordinator's task is done.

The check calls `hasInFlightWorker` from
`runtime/src/agents/announce-suppression/worker-inflight.ts`. With no
mark for that session the announce fires normally.

## Why

A job coordinator dispatches a task with `task_spawn_worker`, then calls
`oc_sessions_yield` to wait for the worker's `task_complete` /
`task_fail` / `task_drop`. `oc_sessions_yield` ENDS the coordinator's
current run. From Player One's point of view the coordinator's `runId`
ended, so the subagent registry calls `runSubagentAnnounceFlow`, which
builds a `task_completion` event with `status: completed successfully`
and posts it to the parent (the operator's chat). The "result" block is
whatever the coordinator said just before yielding -- e.g. *"Worker is
active. I'll wait for the task completion event before closing the
run."*

So the operator sees a **"Task completed" bubble the instant the worker
goes active**, ~tens of seconds before any work is done. The
coordinator's LATER run -- woken by the plugin's `[[oc:task-event]]`
once the worker actually finishes -- fires the genuine completion
announce.

Live trigger: job `<tenant>` "Write Three
Haikus" (2026-06-08, tenant <tenant> / tenant.example.com). The operator's
`main` session received a false `[Internal task completion event …
status: completed successfully]` at 22:16:08 (worker just spawned),
carrying the coordinator's pre-yield "Worker is active…" line as the
result. The real completion arrived at 22:17:53.

This is the same false-announce family as
[suppress-autobump-announce.md](suppress-autobump-announce.md), but the
trigger is an explicit `oc_sessions_yield` (coordinator waiting on a
`task_spawn_worker` child) rather than a `tools_load` auto-bump, so the
auto-bump marker does not cover it. The worker spawned
via `task_spawn_worker` is also not registered as a counted descendant
run of the coordinator, so the registry's `countPendingDescendantRuns`
defer path does not fire either.

## Where it sits

`runtime/src/agents/subagent-announce.ts`, immediately after the auto-bump
check at the top of `runSubagentAnnounceFlow`, as
`hasInFlightWorker(params.childSessionKey)`. The order matters: the auto-bump
marker is consume-on-read, so suppressing on the worker gate first would leave
it standing and mute the follow-up's own genuine announce. When the
coordinator session has a worker in flight, the function returns `false`
without invoking the announce delivery path -- identical control flow to
the auto-bump guard (early return before the `try`, no cleanup side
effects in the announce flow itself; the caller's
`finalizeSubagentCleanup` handles the kept session).

## Signal contract

- **Publisher**: `runtime/src/agents/announce-suppression/worker-inflight.ts`,
  whose two maps live on one process-wide slot
  (`Symbol.for("player-one.announce-suppression.worker-in-flight")`) because the
  plugin loader evaluates the seam a second time. `task_spawn_worker` calls
  `markWorkerInFlight(coordinatorSessionKey, workerSessionKey)` on a
  successful spawn; `task_complete` / `task_fail` / `task_drop` call
  `clearWorkerInFlight(workerSessionKey)` when the worker reaches a terminal
  state. Those tools are still plugin code and reach the writers through
  `player-one/plugin-sdk/player-one-announce-suppression`; the reads are gateway-only.
- **Consumer**: the gate at the top of `runSubagentAnnounceFlow`, in
  `runtime/src/agents/subagent-announce.ts`, which imports it directly.
  `runtime/src/agents/subagent-announce.suppression.test.ts` pins both
  gates and their controls.
- **LIVE check, not consume-on-read**: the marker reflects current
  worker state. A coordinator with several parallel workers stays
  suppressed until ALL of them clear. This differs deliberately from the
  auto-bump marker (which is consume-on-read because its follow-up run
  supersedes the run record).
- **Fail-open by construction**: the tracker is IN-MEMORY only and is
  never persisted. A gateway restart clears it. Worst case after a
  restart, or for a leaked entry, is that one false announce slips
  through -- i.e. exactly the pre-patch behaviour. It can NEVER wedge a
  real completion. (Contrast the persisted subagent-registry descendant
  count, which fails closed: a stuck/orphaned descendant record defers
  the parent's announce up to `ANNOUNCE_COMPLETION_HARD_EXPIRY_MS` = 30
  min and then drops it via `give-up`.)
- **TTL safety net**: 60 minutes per worker entry, pruned on read. Only
  matters when a worker is force-killed/orphaned without a terminal call;
  expiry only ever RE-ENABLES announces.
- **No lost completions**: the operator's authoritative job-completion
  notice does not depend on this announce -- it rides the separate
  `run_complete` / `operator_notify` / job-status path.

## Removal trigger

If upstream OpenClaw gains a first-class "run ended via yield-to-wait;
defer announce" concept, or `task_spawn_worker` children are registered
as tracked descendant runs of the coordinator (so the registry's
`countPendingDescendantRuns` defer path covers them) AND that path is
made fail-open for jobs, this patch can be dropped.
