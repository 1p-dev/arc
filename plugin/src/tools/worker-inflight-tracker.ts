// In-flight worker tracker.
//
// Background: a job coordinator dispatches a task with `task_spawn_worker`
// and then calls `oc_sessions_yield` to wait for the worker's
// task_complete / task_fail / task_drop. `oc_sessions_yield` ENDS the
// coordinator's current run. EasyClaw's subagent registry treats every
// run-end as "subagent task completed" and posts an announce to the
// coordinator's parent (the operator chat). The result: a false "Task
// completed" bubble in the operator's chat the moment the worker goes
// active -- ~tens of seconds before any work is actually done. The
// coordinator's LATER run (woken by the [[oc:task-event]] once the worker
// really finishes) fires the genuine completion announce.
//
// This module is the signal channel between the plugin's task-lifecycle
// tools and EasyClaw's `runSubagentAnnounceFlow` (G1 fork side). While a
// coordinator session has at least one worker in flight, the G1 patch
// reads `globalThis.__g1_hasInFlightWorker` and skips the announce for
// that session.
//
// Design notes (why this shape, deliberately):
//   - LIVE check, not a stored count and not consume-on-read. The set
//     reflects current worker state: entries are added on spawn and
//     removed when the worker reaches a terminal state. A coordinator can
//     have several workers in flight (parallel dispatch); the announce is
//     suppressed until ALL of them clear.
//   - IN-MEMORY only. The gateway runs in one process, so a module-level
//     map is visible from both sides. Crucially it is NOT persisted: a
//     gateway restart clears it. This is the whole point -- it FAILS OPEN.
//     Worst case after a restart (or a leaked entry) is that a false
//     announce slips through, i.e. exactly today's behaviour. It can never
//     wedge a real completion. Contrast the persisted subagent-registry
//     descendant count, which fails CLOSED: a stuck/orphaned descendant
//     record defers the parent's announce for up to 30 min and then drops
//     it (`give-up`). We explicitly do not want that for jobs.
//   - The operator's authoritative job-completion notice does NOT depend on
//     this announce anyway: it rides the separate run_complete /
//     operator_notify / job-status path. So suppressing the coordinator's
//     premature subagent announce loses nothing for the operator.
//
// Why globalThis: EasyClaw core cannot import from plugins (architectural
// boundary). Mirrors plugin/src/tools/auto-bump-pending.ts.

interface InFlightEntry {
  coordinatorSessionKey: string;
  markedAt: number;
}

// State MUST live on globalThis, not in module-local Maps. EasyClaw
// double-evaluates plugin exports, so this module is instantiated more than
// once: `markWorkerInFlight` (called from task_spawn_worker) and the
// `hasInFlightWorker` published to globalThis (called by the announce patch)
// can land in DIFFERENT module instances with DIFFERENT module-local Maps --
// the mark is written to one map and the check reads an empty other map, so
// the suppression never fires. Anchoring the maps on globalThis makes every
// instance share one set of maps. (Same lesson as the reminder-dedup fix:
// "dedup state must live on globalThis rather than module-local Maps".)
interface InFlightState {
  /** worker session key -> { coordinator, markedAt } */
  workerToCoordinator: Map<string, InFlightEntry>;
  /** coordinator session key -> set of worker session keys in flight */
  coordinatorWorkers: Map<string, Set<string>>;
}

const STATE_KEY = "__g1_workerInFlightState";

function getState(): InFlightState {
  const g = globalThis as Record<string, unknown>;
  let state = g[STATE_KEY] as InFlightState | undefined;
  if (!state) {
    state = { workerToCoordinator: new Map(), coordinatorWorkers: new Map() };
    g[STATE_KEY] = state;
  }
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
 * the G1 patch via globalThis to decide whether to skip a run-end announce.
 * Prunes TTL-expired entries on read so a leak can never permanently
 * suppress announces.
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

// Install on globalThis so the EasyClaw G1 patch can read without importing
// from plugins. Idempotent.
const g = globalThis as Record<string, unknown>;
if (typeof g.__g1_hasInFlightWorker !== "function") {
  g.__g1_hasInFlightWorker = hasInFlightWorker;
}
