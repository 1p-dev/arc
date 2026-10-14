/**
 * The resume no-progress cap: a flow run that is woken, does nothing, and goes
 * back to sleep cannot do it for ever.
 *
 * ---------------------------------------------------------------------------
 * The loop this closes
 * ---------------------------------------------------------------------------
 * The dispatcher's lifecycle is: an event matches an open `flow_run_waits` row
 * -> the wait is consumed -> the artifact is re-spawned -> it exits 0 ->
 * `settleArtifactExit0` sees a fresh open wait and puts the run back to
 * `suspended` -> the next event wakes it again. Every step of that is correct,
 * and together they are a perpetual motion machine whenever the artifact's
 * resume handler does nothing: a run that re-arms a timer it never acts on
 * spawns a process every sweep tick, for ever, with the run reading `suspended`
 * between spawns so nothing anywhere looks wrong.
 *
 * This is NOT the restart loop that boot rehydration bounds (`run-rehydration.ts`,
 * `MAX_REHYDRATION_ATTEMPTS`). That one needs a restart per iteration; this one
 * exists today inside one live runtime and turns over as fast as the 10s sweep.
 *
 * ---------------------------------------------------------------------------
 * What "progress" means here, and why it is SIX things
 * ---------------------------------------------------------------------------
 * The cap is only as good as its definition of progress, and the failure mode
 * of a bad one is catastrophic and silent: a legitimate flow terminated in the
 * middle of a multi-day campaign. So the bias is deliberate and one-directional
 * -- a wake counts as NO progress only when EVERY term below reads "nothing
 * happened". Any one of them resets the count to zero.
 *
 *   P1 `currentStep` changed.
 *   P2 the set of completed steps changed.
 *   P3 the run's durable K/V state changed (`flow_run_state`, what `rt.state.set`
 *      writes -- for a compiled state machine this IS the step cursor, because
 *      `setStep()` in the runtime helpers writes `__rt.step` there).
 *   P4 the run recorded WORK in its own event log since the last resume: a tool
 *      call, an agent call, a sub-flow, an injection, a saved result, a numeric
 *      progress update, a domain event. See PROGRESS_EVENT_KINDS.
 *   P5 the wake itself carried an answer. A wake is SELF-SCHEDULED when it is
 *      the run's own timer firing or its own await timing out; everything else
 *      -- an ask completed, an ask that timed out, an inbound message, a
 *      webhook, a sub-flow event -- came from outside the run and means the
 *      world moved.
 *   P6 the run is holding an outstanding ask. A run with a question standing
 *      is waiting, not spinning, and it is ALREADY bounded -- by that ask's own
 *      hard deadline, which the ask sweep enforces and an operator sets. This
 *      is the term that saves the commonest legitimate shape there is: "ask the
 *      customer, then remind them every two days until they answer", whose
 *      reminder wakes are timers that change nothing the platform can see.
 *      When the ask finally resolves, the resolution itself arrives as an
 *      external wake (P5) and this term stops applying, so a run that goes on
 *      spinning after its questions are closed is caught normally.
 *
 * P1 and P2 are the terms the operator's ruling names. On this platform they
 * are also, today, the two that never move for a spawned artifact: nothing
 * writes `flow_runs.currentStep` or `flow_runs.steps` after `createRun`, because
 * the artifact owns its own control loop and reports through events and state.
 * A cap built on those two alone would therefore read EVERY resume as
 * no-progress and quarantine every healthy conductor on its twentieth ask.
 * They stay in the definition because they are correct and cheap and other
 * shapes may fill them in; P3-P6 are what actually discriminate today.
 *
 * P5 is the ask-consumption term, and it is the one that keeps a legitimate
 * sequential-asks conductor alive: a conductor asking a human five questions in
 * a row re-suspends on the same step with the same completed set every time,
 * and every one of its wakes is an `ask.completed`. Note what P5 is NOT: "a
 * wait was consumed". EVERY dispatcher-driven resume consumes a wait -- the
 * dispatcher marks it `matched` before it resumes -- so a term keyed on that is
 * true by construction and the cap could never fire at all.
 *
 * Deliberately NOT progress: `runtime_log`, `runtime_status_updated`, and the
 * artifact's stdout/stderr. Those are the artifact TALKING, and a spinning
 * artifact talks -- usually the same sentence every cycle. Also not progress:
 * a refusal or an error, because retrying the identical refusal for ever is the
 * loop rather than an escape from it.
 *
 * ---------------------------------------------------------------------------
 * The counter
 * ---------------------------------------------------------------------------
 * DERIVED, never carried, on the rehydration cap's precedent: the count is the
 * number of consecutive most-recent `artifact_resumed` events whose recorded
 * verdict was "no progress". Nothing is held in memory, so a restart neither
 * loses it nor inflates it, and there is no column and no migration -- the
 * record rides the `artifact_resumed` event the resume path already writes.
 *
 * Cost per wake: four index-driven reads (the recent resume records, one
 * existence check for work events, one read of the run's state rows, one for an
 * outstanding ask), on a path whose next act is to spawn an operating-system
 * process. The run row itself is already in the caller's hand, so P1, P2 and P5
 * are free, and the reads stop at the first term that answers.
 *
 * A wake HELD because the artifact is still alive (`holdWakeForActiveRun`) is
 * not a resume and is not counted; it is counted when it is finally delivered.
 */

import { createHash } from "node:crypto";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import type { FlowEventKind, FlowRun } from "../lib/types.js";
import { listRecentEvents } from "../store/runs.js";
import { listAsks } from "./pending-asks.js";

/**
 * The wake, read structurally rather than through `ResumeEvent`: the runner's
 * own `ResumeArtifactRunParams` carries a looser shape than the runtime type,
 * and this module needs exactly two fields off it.
 */
export type ResumeWake = {
  matchedAwait?: { kind?: string; id?: string } | null;
  event?: { type?: unknown } | null;
};

/**
 * How many consecutive no-progress resumes a run may spend before the next wake
 * quarantines it instead of resuming it.
 *
 * Twenty, and the number is borrowed rather than invented: the agent-side twin
 * of this loop -- a model calling one tool with identical arguments and
 * identical results -- has been capped at 20 since #632
 * (`agents/tool-loop-detection.ts`, CRITICAL_THRESHOLD), with a warning at 10
 * and a global breaker at 30. This is the same phenomenon one layer up, and one
 * platform should not hold two opinions about how many identical no-progress
 * repetitions constitute a stuck loop.
 *
 * Why not lower: a resume that legitimately does nothing is not rare. A flow
 * whose retry ladder re-arms a timer three or five times while a precondition
 * settles is doing exactly what it was written to do, and the cost of being
 * wrong here is a terminally quarantined campaign, not a retry.
 *
 * Why not higher: the wakes come as fast as the dispatcher's 10s sweep, so
 * twenty of them bounds a hot loop at roughly three minutes and twenty spawned
 * processes. Every multiple of that is another operator-invisible minute of a
 * run burning a process per tick.
 *
 * Note what the cap does NOT bound: elapsed time. A flow that wakes hourly and
 * genuinely works each time resets the count on every wake and is untouched;
 * one that wakes hourly and does nothing observable twenty times running has
 * given the platform no evidence it exists, and a human deciding what it was
 * for beats a process spawned for ever.
 */
export const MAX_NO_PROGRESS_RESUMES = 20;

/** The `terminalReason` a no-progress quarantine writes. */
export const NO_PROGRESS_TERMINAL_REASON = "no_progress_quarantined";

/**
 * Event kinds that mean the RUN MOVED, as opposed to the runtime moving it or
 * the artifact narrating. Kept as an explicit allow-list rather than a deny-list
 * because a new event kind must not silently become an escape hatch: an unknown
 * kind is not progress, and the five other terms still speak for the run.
 *
 * Only some of these are written by today's runtime -- the agent-call trio,
 * `session_inject`, `runtime_progress_updated`, `runtime_event` and
 * `result_saved`. The rest are the v3 engine's vocabulary, listed because they
 * are in the event union and mean progress if they ever appear again. Do not
 * read the list as a claim that every kind of work lands in the event log: a
 * runtime tool call records nothing today, which is one more reason the other
 * five terms exist.
 */
export const PROGRESS_EVENT_KINDS: FlowEventKind[] = [
  // The flow acted on the world.
  "tool_invoked",
  "skill_invoked",
  "job_spawned",
  "agent_call_started",
  "agent_call_completed",
  "agent_call_failed",
  "session_inject",
  "subflow_started",
  "subflow_returned",
  "subflow_failed",
  // The flow moved through its own definition.
  "step_dispatched",
  "step_completed",
  "step_failed",
  "step_retried",
  "step_skipped",
  "branch_taken",
  "goto_followed",
  "operator_prompted",
  "operator_responded",
  // The flow reported something with a value in it, rather than a sentence.
  "runtime_progress_updated",
  "progress_updated",
  "runtime_event",
  "domain_event",
  "result_saved",
];

/**
 * Wake event types the run scheduled for itself. Everything else came from
 * outside it. An unrecognized type is treated as external -- the safe direction,
 * because the consequence of being wrong is a run that keeps running.
 */
const SELF_SCHEDULED_WAKE_TYPES = new Set(["timer.fired", "await.timeout"]);

/**
 * Ask statuses that mean a question is still standing. The terminal ones
 * (`completed`, `timed_out`, `cancelled`, `failed`) are not: an ask that has
 * been answered or given up on no longer bounds anything.
 */
const OUTSTANDING_ASK_STATUSES = ["open", "in_conversation", "thinking"] as const;

/** The comparable facts about a run at the moment it was resumed. */
export type ResumeProgressSignature = {
  /** ms; captured BEFORE the spawn, so work the new process does counts next time. */
  at: number;
  step: string | null;
  /** Completed-step set, order-independent. */
  done: string;
  /** Digest of the run's durable K/V state. */
  state: string;
  /** The event type that woke the run. */
  wake: string;
};

export type ResumeProgressAssessment = {
  /** Did anything move since the previous resume? */
  progressed: boolean;
  /** Which terms fired (or why not). For the trail, and for the pins. */
  reasons: string[];
  /** Consecutive no-progress resumes ALREADY spent before this wake. */
  priorNoProgressResumes: number;
  /** Including this wake. 0 when this wake made progress. */
  streak: number;
  /** True when this wake must be refused and the run given up on. */
  exhausted: boolean;
  signature: ResumeProgressSignature;
};

/**
 * Decide what this wake is worth. Pure over its reads, so every row of the
 * matrix is drivable from a fixture.
 */
export function assessResumeProgress(
  run: FlowRun,
  resumeEvent: ResumeWake | undefined,
  now: number = Date.now(),
): ResumeProgressAssessment {
  const signature: ResumeProgressSignature = {
    at: now,
    step: run.currentStep ?? null,
    done: completedStepKey(run),
    state: runStateDigest(run.id),
    wake: wakeType(resumeEvent),
  };

  let recent: Array<{ payload: unknown }>;
  try {
    recent = listRecentEvents({
      runId: run.id,
      kinds: ["artifact_resumed"],
      limit: MAX_NO_PROGRESS_RESUMES + 1,
    });
  } catch {
    // FAIL OPEN, and this is the most important line in the module. This guard
    // sits on the path every wake of every flow run takes, and the only thing
    // it is allowed to do when it cannot see is stand aside: a read that throws
    // must never strand a run whose wait the dispatcher has already consumed,
    // and it must certainly never be grounds for giving up on one.
    return {
      progressed: true,
      reasons: ["assessment_unavailable"],
      priorNoProgressResumes: 0,
      streak: 0,
      exhausted: false,
      signature,
    };
  }
  const previous = readSignature(recent[0]);

  const reasons: string[] = [];
  if (!previous) {
    // Nothing to compare against: this is the run's first resume, so it is not
    // evidence of anything. Recorded as progress so the next wake starts clean.
    reasons.push("first_resume");
  } else {
    if (signature.step !== previous.step) {
      reasons.push("current_step");
    }
    if (signature.done !== previous.done) {
      reasons.push("completed_steps");
    }
    if (signature.state !== previous.state) {
      reasons.push("run_state");
    }
    if (!SELF_SCHEDULED_WAKE_TYPES.has(signature.wake)) {
      reasons.push("external_wake");
    }
    // `previous.at` is the moment the PREVIOUS wake was assessed, not the moment
    // its event was written: the artifact it spawned may have done its work in
    // between, and dating the window from the later stamp would lose exactly
    // that work -- an error in the one direction this guard must not make.
    if (hasWorkSince(run.id, previous.at)) {
      reasons.push("work_event");
    }
    if (hasOutstandingAsk(run.id)) {
      reasons.push("open_ask");
    }
  }

  const progressed = reasons.length > 0;
  const priorNoProgressResumes = countTrailingNoProgress(recent);
  return {
    progressed,
    reasons,
    priorNoProgressResumes,
    streak: progressed ? 0 : priorNoProgressResumes + 1,
    exhausted: !progressed && priorNoProgressResumes >= MAX_NO_PROGRESS_RESUMES,
    signature,
  };
}

/**
 * What the resume path records on its `artifact_resumed` event. The next
 * assessment reads exactly this back; keep the two in step.
 */
export function resumeProgressRecord(assessment: ResumeProgressAssessment): Record<string, unknown> {
  return {
    ...assessment.signature,
    progressed: assessment.progressed,
    reasons: assessment.reasons,
    streak: assessment.streak,
  };
}

// ---------------------------------------------------------------------------
// The six terms
// ---------------------------------------------------------------------------

/** Order-independent key for the set of completed steps. */
function completedStepKey(run: FlowRun): string {
  const steps = run.steps ?? {};
  const names = Object.keys(steps)
    .filter((name) => steps[name]?.status === "completed")
    .toSorted();
  return names.join(" ");
}

/** Field separator for the digest: a byte no key and no JSON value can hold. */
const SEP = "\u0000";

/**
 * Digest of the run's durable K/V state.
 *
 * The table's writer is `gateway/player-one-registrations/runtime/runState.ts`, which
 * this layer must not import (the runtime is imported BY the registrations, not
 * the other way about), so the read is here. It is a read of three derived
 * columns and never of a whole value: `length` catches an edit that changes the
 * size, the first 256 bytes catch an edit to a cursor, a counter or an id --
 * the shapes real state actually has -- and neither pulls a large blob through
 * the hot path. `updatedAt` is deliberately NOT in the digest: rewriting the
 * same value is not progress, and that is the exact move a spinning state
 * machine makes when it re-saves its unchanged cursor every cycle.
 */
function runStateDigest(runId: string): string {
  try {
    const rows = getOrchestrationDb()
      .prepare(
        `SELECT key, length(value) AS len, substr(value, 1, 256) AS head
           FROM flow_run_state WHERE runId = ? ORDER BY key`,
      )
      .all(runId) as Array<{ key: string; len: number; head: string }>;
    if (rows.length === 0) {
      return "";
    }
    const hash = createHash("sha1");
    for (const row of rows) {
      hash.update(`${row.key}${SEP}${row.len}${SEP}${row.head}${SEP}`);
    }
    return hash.digest("hex");
  } catch {
    // A state read that fails must not decide a run's fate. An empty digest
    // equals the previous empty digest, so this term simply abstains.
    return "";
  }
}

/** Did the run record any WORK after the given instant? */
function hasWorkSince(runId: string, since: number): boolean {
  try {
    return (
      listRecentEvents({
        runId,
        kinds: PROGRESS_EVENT_KINDS,
        since,
        limit: 1,
      }).length > 0
    );
  } catch {
    // Unreadable history is not evidence of a spin.
    return true;
  }
}

/**
 * Is a question still standing on this run?
 *
 * Asked through `listAsks` rather than a purpose-built count, deliberately: a
 * new export on `pending-asks.ts` goes undefined inside every hand-listed
 * `vi.mock` factory of that module, and two suites have one -- so the new export
 * would break a resume in exactly the places nobody would think to look. Three
 * short reads at most, each on idx_pending_asks_owner, and the first hit wins;
 * a run with an open ask (the common case) costs one.
 */
function hasOutstandingAsk(runId: string): boolean {
  try {
    for (const status of OUTSTANDING_ASK_STATUSES) {
      if (listAsks({ ownerRunId: runId, status, limit: 1 }).length > 0) {
        return true;
      }
    }
    return false;
  } catch {
    // Unreadable asks are not evidence that none is outstanding.
    return true;
  }
}

function wakeType(resumeEvent: ResumeWake | undefined): string {
  const type = (resumeEvent?.event as { type?: unknown } | undefined)?.type;
  if (typeof type === "string" && type) {
    return type;
  }
  // No usable type: fall back to the matcher that won. A timer matcher is the
  // run's own alarm; anything else is treated as external.
  return resumeEvent?.matchedAwait?.kind === "timer" ? "timer.fired" : "unknown";
}

// ---------------------------------------------------------------------------
// The derived counter
// ---------------------------------------------------------------------------

function readSignature(event: { payload: unknown } | undefined): ResumeProgressSignature | null {
  const progress = (event?.payload as { progress?: unknown } | null | undefined)?.progress;
  if (!progress || typeof progress !== "object") {
    return null;
  }
  const p = progress as Record<string, unknown>;
  if (typeof p.at !== "number") {
    return null;
  }
  return {
    at: p.at,
    step: typeof p.step === "string" ? p.step : null,
    done: typeof p.done === "string" ? p.done : "",
    state: typeof p.state === "string" ? p.state : "",
    wake: typeof p.wake === "string" ? p.wake : "unknown",
  };
}

/**
 * How many of the most recent resumes, consecutively, made no progress.
 *
 * A record with no verdict on it stops the count: a run that was already in
 * flight when this guard shipped starts its streak from the next wake rather
 * than inheriting one it was never measured against.
 */
function countTrailingNoProgress(recent: Array<{ payload: unknown }>): number {
  let count = 0;
  for (const event of recent) {
    const progress = (event?.payload as { progress?: unknown } | null | undefined)?.progress;
    const progressed = (progress as { progressed?: unknown } | undefined)?.progressed;
    if (progressed === false) {
      count++;
    } else {
      break;
    }
  }
  return count;
}
