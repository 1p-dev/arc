// Timings, thresholds and the dispatcher type the orchestration loop runs on.
//
// Split out of `orchestrator.ts` unchanged. Every one of these numbers is
// live-verified behaviour -- the 30 s cadence, the 15 minute stuck-task
// timeouts, the 90 s cooldown and the three-attempt resume budget -- so they
// live in one place where a change to any of them is visible as a change to
// this file.

import type { InputProvenance } from "../../sessions/input-provenance.js";

export const POLL_INTERVAL_MS = 30_000;
// 15 min was the operator-confirmed planner ceiling after job df80a3df:
// the coordinator gave up at 3m 53s but the planner session was still
// streaming three minutes later. The server-side detectors are the
// outer safety net and should never fire before the coordinator's own
// patience window expires.
export const CLAIMED_TIMEOUT_MS = 15 * 60 * 1000;
export const PLANNING_TIMEOUT_MS = 15 * 60 * 1000;

export const RECENT_ACTIVITY_MS = 5 * 60 * 1000;
// A worker whose transcript was written within this window is alive --
// don't reap it as "likely died" even if it hasn't emitted a task_log
// activity entry. Compile workers run long single turns (artifact
// generation, builds) without task-board activity but DO keep writing to
// the transcript via tool calls. Sized to cover the gap between tool
// calls in a long operation; the proof-of-life task_log prompt narrows
// real gaps further. Job cfc7d92a (2026-05-24): a live compile worker
// was reaped at exactly 15m and a duplicate spawned -- this gate stops
// that.
export const WORKER_LIVENESS_MS = 5 * 60 * 1000;
export const IDLE_THRESHOLD_MS = 2 * 60 * 1000;
export const RESUME_COOLDOWN_MS = 90_000;
export const MAX_RESUME_ATTEMPTS = 3;
export const AGENT = "orchestrator";

/**
 * Grace period before declaring a run "stale active" (all tasks terminal,
 * run still active). The coordinator legitimately needs time to react to
 * the latest task completion -- read the result, plan next batch, call
 * task_add. Firing a resume into that thinking window disrupts the
 * coordinator and was observed causing wrong-agent assignments (job
 * 2bcf587a). Wait at least this long after the latest task completion
 * before flagging the run as stuck.
 */
export const STALE_RUN_GRACE_MS = 90_000;
/**
 * Grace period before nudging a coordinator whose active run still has no
 * tasks at all (issue #315). Planning legitimately produces nothing on the
 * task board, so this has to clear the coordinator's own patience window --
 * same 15 minutes as the planner ceiling above -- or the watchdog interrupts
 * the very turn that was about to create the first task.
 */
export const TASKLESS_RUN_GRACE_MS = 15 * 60 * 1000;
/**
 * How long a coordinator the gateway still has in flight may stay silent
 * before the taskless-run watchdog stops trusting that record and judges from
 * the transcript again (#577): three graces. A turn hung inside the gateway
 * keeps its run marker, and without this it would hold the watchdog off for
 * as long as it hangs.
 */
export const TASKLESS_RUN_RUNNING_SILENCE_CEILING_MS = 3 * TASKLESS_RUN_GRACE_MS;
// A failed-task event wakes the coordinator immediately. Give that live turn
// time to inspect, retry or escalate the failure before the watchdog labels it
// unhandled and queues a second, already-obsolete recovery turn.
export const UNHANDLED_FAILURE_GRACE_MS = 90_000;
// A job parked on a dirty terminal board is re-read every tick until the
// operator acts, and every tick used to log the same warning (fifteen lines in
// six and a half minutes on the 0.3.230 shakedown). The parking is warned once,
// when it is first seen; after that the job reminds at info no more often than
// this, so a job left for a day is still visible in the log without owning it.
export const DIRTY_TERMINAL_REMINDER_MS = 60 * 60 * 1000;
/**
 * Server-side agent dispatcher injected at service construction. Mirrors
 * `api.runtime.subagent.run` so the orchestrator can wake a coordinator
 * without depending on a browser tab polling `job.healthCheck`.
 */
export type SubagentRun = (params: {
  sessionKey: string;
  message: string;
  agentId?: string;
  idempotencyKey?: string;
  deliver?: boolean;
  inputProvenance?: InputProvenance;
}) => Promise<{ runId: string }>;
