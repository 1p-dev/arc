// In-flight worker tracker.
//
// Background: a job coordinator dispatches a task with `task_spawn_worker`
// and then ends its current turn while the worker runs. Player One's legacy
// subagent registry treats every
// run-end as "subagent task completed" and posts an announce to the
// coordinator's parent (the operator chat). The result: a false "Task
// completed" bubble in the operator's chat the moment the worker goes
// active -- ~tens of seconds before any work is actually done. The
// coordinator's later run is delivered through the durable session-input
// queue when task_complete / task_fail / task_drop records the real outcome.
//
// This module is the signal channel between the task-lifecycle tools and
// `runSubagentAnnounceFlow`. While a coordinator session has at least one
// worker in flight, the announce flow skips the announce for that session.
//
// Design notes (why this shape, deliberately):
//   - LIVE check, not a stored count and not consume-on-read. The set
//     reflects current worker state: entries are added on spawn and
//     removed when the worker reaches a terminal state. A coordinator can
//     have several workers in flight (parallel dispatch); the announce is
//     suppressed until ALL of them clear.
//   - IN-MEMORY only. The runtime runs in one process, so one process-wide
//     map is visible from both sides. Crucially it is NOT persisted: a
//     runtime restart clears it. This is the whole point -- it FAILS OPEN.
//     Worst case after a restart (or a leaked entry) is that a false
//     announce slips through, i.e. exactly the behaviour without it. It can
//     never wedge a real completion. Contrast the persisted subagent-registry
//     descendant count, which fails CLOSED: a stuck/orphaned descendant
//     record defers the parent's announce for up to 30 min and then drops
//     it (`give-up`). We explicitly do not want that for jobs.
//   - The operator's authoritative job-completion notice does NOT depend on
//     this announce anyway: it rides the separate run_complete /
//     operator_notify / job-status path. So suppressing the coordinator's
//     premature subagent announce loses nothing for the operator.
//
// The tools that write it are still plugin code and reach it through
// `player-one/plugin-sdk/player-one-jobs-orchestration`; the announce flow imports it
// directly. It used to publish `hasInFlightWorker` on globalThis instead,
// because the runtime could not import from a plugin -- the last bridge in
// that direction, and it went with the move. Mirrors auto-bump.ts beside it.

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

interface InFlightEntry {
  coordinatorSessionKey: string;
  markedAt: number;
}

// State MUST be process-wide, not module-local Maps. The plugin loader
// evaluates this module a second time behind the seam, so `markWorkerInFlight`
// (called from task_spawn_worker, still plugin code) and `hasInFlightWorker`
// (called by the announce flow, runtime code) land in DIFFERENT module
// instances with DIFFERENT module-local Maps -- the mark is written to one map
// and the check reads an empty other map, so the suppression never fires.
// One slot makes every instance share one set of maps. (Same lesson as the
// reminder-dedup fix: dedup state must not live in module-local Maps.)
interface InFlightState {
  /** worker session key -> { coordinator, markedAt } */
  workerToCoordinator: Map<string, InFlightEntry>;
  /** coordinator session key -> set of worker session keys in flight */
  coordinatorWorkers: Map<string, Set<string>>;
}

const state: InFlightState = resolveGlobalSingleton(
  Symbol.for("player-one.announce-suppression.worker-in-flight"),
  () => ({
    workerToCoordinator: new Map<string, InFlightEntry>(),
    coordinatorWorkers: new Map<string, Set<string>>(),
  }),
);

function getState(): InFlightState {
  return state;
}

/**
 * Leak guard. Normal cleanup is the terminal-state clear
 * (task_complete/fail/drop). A worker that is force-killed or orphaned
 * without a terminal call would otherwise keep its coordinator muted for
 * the life of the process. 60 minutes comfortably outlasts a normal task
 * (and the orchestrator's own 15-min stuck-task scan) while still being a
 * fail-open backstop -- expiry only ever RE-ENABLES announces.
 */
const INFLIGHT_TTL_MS = 60 * 60_000;

/** Record that `coordinatorSessionKey` dispatched `workerSessionKey`. */
export function markWorkerInFlight(
  coordinatorSessionKey: string | undefined,
  workerSessionKey: string | undefined,
): void {
  const coord = coordinatorSessionKey?.trim();
  const worker = workerSessionKey?.trim();
  if (!coord || !worker) {
    return;
  }
  const { workerToCoordinator, coordinatorWorkers } = getState();
  workerToCoordinator.set(worker, { coordinatorSessionKey: coord, markedAt: Date.now() });
  let set = coordinatorWorkers.get(coord);
  if (!set) {
    set = new Set();
    coordinatorWorkers.set(coord, set);
  }
  set.add(worker);
}

/**
 * Clear a worker once it reaches a terminal state. Called from
 * task_complete / task_fail / task_drop with the worker's own session key.
 * No-op if the key was never tracked (e.g. an ad-hoc, non-delegated task).
 */
export function clearWorkerInFlight(workerSessionKey: string | undefined): void {
  const worker = workerSessionKey?.trim();
  if (!worker) {
    return;
  }
  const { workerToCoordinator, coordinatorWorkers } = getState();
  const entry = workerToCoordinator.get(worker);
  workerToCoordinator.delete(worker);
  if (!entry) {
    return;
  }
  const set = coordinatorWorkers.get(entry.coordinatorSessionKey);
  if (!set) {
    return;
  }
  set.delete(worker);
  if (set.size === 0) {
    coordinatorWorkers.delete(entry.coordinatorSessionKey);
  }
}

/**
 * Does this coordinator session currently have a worker in flight? Read by
 * the announce flow to decide whether to skip a run-end announce. Prunes
 * TTL-expired entries on read so a leak can never permanently suppress
 * announces.
 */
export function hasInFlightWorker(coordinatorSessionKey: string | undefined): boolean {
  const coord = coordinatorSessionKey?.trim();
  if (!coord) {
    return false;
  }
  const { workerToCoordinator, coordinatorWorkers } = getState();
  const set = coordinatorWorkers.get(coord);
  if (!set || set.size === 0) {
    return false;
  }
  const now = Date.now();
  let alive = false;
  // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: the loop deletes from the set it is walking.
  for (const worker of [...set]) {
    const entry = workerToCoordinator.get(worker);
    if (!entry || now - entry.markedAt > INFLIGHT_TTL_MS) {
      set.delete(worker);
      workerToCoordinator.delete(worker);
      continue;
    }
    alive = true;
  }
  if (set.size === 0) {
    coordinatorWorkers.delete(coord);
  }
  return alive;
}
