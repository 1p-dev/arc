/**
 * Who may give a coding harness work on a scheduled job's behalf: a scheduled
 * job's turn drives a harness only when the operator or one of this
 * installation's own trusted agents made the job, and a job that records no
 * maker drives none. Frank, 24 Nov 2026: "flows or scheduled tasks Frank or
 * his agents wrote" are inside, so a job an own agent made is inside whatever
 * that agent's own tool list (A-1125-28, which replaced the orchestrator's
 * "its maker could start that harness" of 21 Nov, review finding L10). Asked after the floor
 * every turn meets (`drive.ts`, `harnessTurnOutsideRefusal`, which already
 * refuses a job with no origin at all), at the two doors that deliver a
 * harness's prompt (`commands/agent.ts`, `auto-reply/reply/dispatch-acp.ts`).
 * Any other turn passes it untouched.
 *
 * A SCHEDULED JOB'S TURN is one that carries scheduled jobs
 * (`sessions/turn-scheduled-jobs.ts`), never one guessed from the shape of a
 * session key: a job bound to a chat runs under that chat's own key (the
 * review of lane G, N1). The turn's origin carries them, as the
 * door read it (`agents/turn-origin.ts`), and so does the message it takes:
 *
 * - a job's run carries its job, and every message it sends carries it on
 *   (a teammate send, a session send, a steer, a harness's first task);
 * - a timer's callback carries its timer;
 * - a heartbeat scheduled jobs woke carries their jobs; one whose jobs it
 *   cannot name is refused.
 *
 * Each job goes with its maker stamp, which the scheduler took from the job as
 * it fired (`cron/scheduled-lineage.ts`), so the job is judged by it and never
 * looked up: a one-shot timer is gone from the store once it fires, before the
 * turn it starts sends anything on (Frank, 23 Nov 2026, after a reminder that
 * handed tests to two harnesses was refused: "the timer ofc should carry the
 * owner mark right?"). Only a job an older build carried, with no stamp, is
 * looked up in the cron store, and refused when it is gone.
 *
 * Every job a turn carries is judged, and one that fails refuses the turn.
 *
 * ITS MAKER (`scheduledJobMaker`, this folder's alone: the review of lane G,
 * L6), as the runtime records it, never the `sessionKey` a model may name or
 * null, nor a timer's target, nor `createdBy` (the review's H1 and M2):
 *
 * - the operator, when their own connection made the job or saved its words
 *   and nobody else has edited it since (`writtenBy`, `cron/written-by.ts`);
 * - else the session the runtime stamped as making it or last reshaping it
 *   (`makerSessionKey`, kept honest by `job-maker.ts`). It may when it is one of
 *   this installation's own trusted agents' (`insideSessionPassesOn`: not a
 *   contact's, a shared or hosted chat's, or an agent that is not local), is
 *   not sandboxed or jailed, and the job's turn is from inside;
 * - else nobody, and the turn is refused. A job stored before the maker stamp
 *   is one of these unless the operator wrote it.
 *
 * A timer a harness set for itself (its stamp is the harness's own session) is
 * the one job whose maker is the harness it drives. A harness's tools never
 * start a harness, so by the start rule no such timer would reach one; it
 * carries on the turn that set it, which met these rules to drive it, so it
 * passes on that turn's standing (the origin the callback carries) when that
 * is the operator's (kept by the orchestrator, 21 Nov 2026).
 *
 * What it cannot see (accepted by the orchestrator, 21 Nov 2026): a helper
 * the run starts is given the run's origin but not its jobs, so what the helper
 * sends on meets the floor only.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { CronJob } from "../../cron/types.js";
import { CRON_JOB_WRITTEN_BY_OPERATOR } from "../../cron/written-by.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { type TurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import type { SystemEntryType } from "../../sessions/system-entry.js";
import {
  mergeScheduledJobsCarriers,
  type ScheduledJobMakers,
  scheduledJobMakerStampOf,
  scheduledJobsOverflowed,
  timerCallbackScheduledJobs,
} from "../../sessions/turn-scheduled-jobs.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { insideSessionPassesOn } from "../tools/policy/inside-session.js";

const log = createSubsystemLogger("acp");

const TIMER_CALLBACK: SystemEntryType = "timer-callback";

/** A turn a door is delivering to a harness session. */
export type ScheduledHarnessTurn = {
  /** The harness session the turn would drive. */
  sessionKey: string;
  /** The turn's origin, as the door read it for the floor. */
  origin: TurnOrigin;
  inputProvenance?: InputProvenance;
  systemEntries?: readonly { type: string; data?: Readonly<Record<string, unknown>> }[];
  cfg: PlayerOneConfig;
};

/** What the rule reads beyond the turn, given so a test can state it. */
export type ScheduledMakerDeps = {
  readJob: (jobId: string, cfg: PlayerOneConfig) => Promise<CronJob | undefined>;
  /** Whether the session that made a job is one of this installation's own trusted agents' (`insideSessionPassesOn`). */
  makerIsOwnAgent: (sessionKey: string) => boolean;
  isSessionSandboxed: (sessionKey: string, cfg: PlayerOneConfig) => Promise<boolean>;
};

/** Who made a scheduled job, as the runtime recorded it: the operator, a session, or nobody known. */
export type ScheduledJobMaker = { kind: "operator" } | { kind: "session"; sessionKey: string };

/**
 * Pure. The maker the runtime recorded for a job (above), or undefined when it records none. Read the same from a
 * stored job and from the stamp its id carries, which holds the same two fields.
 */
export function scheduledJobMaker(job: Pick<CronJob, "writtenBy" | "makerSessionKey">): ScheduledJobMaker | undefined {
  if (job.writtenBy === CRON_JOB_WRITTEN_BY_OPERATOR) {
    return { kind: "operator" };
  }
  const sessionKey = job.makerSessionKey?.trim();
  return sessionKey ? { kind: "session", sessionKey } : undefined;
}

/** The jobs a turn carries with their maker stamps, and the timers whose callbacks are in it. */
function scheduledJobsOf(turn: ScheduledHarnessTurn): {
  jobs: string[];
  makers: ScheduledJobMakers | undefined;
  timers: Set<string>;
} {
  const timerEntries = (turn.systemEntries ?? [])
    .filter((entry) => entry.type === TIMER_CALLBACK)
    .map((entry) => timerCallbackScheduledJobs(entry.data));
  // Each entry lists its timer's own id first, then the jobs the turn that set it descends from.
  const timers = new Set(timerEntries.flatMap((entry) => entry.scheduledJobs?.slice(0, 1) ?? []));
  const carried = mergeScheduledJobsCarriers(turn.origin, turn.inputProvenance, ...timerEntries);
  return { jobs: carried.scheduledJobs ?? [], makers: carried.scheduledJobMakers, timers };
}

/** A scheduled entry that names none of its jobs: a heartbeat jobs woke, or a callback with no timer. */
async function namesNoJob(turn: ScheduledHarnessTurn): Promise<boolean> {
  const provenance = turn.inputProvenance;
  if (provenance?.kind !== "internal_system") {
    return false;
  }
  if (provenance.sourceTool === TIMER_CALLBACK) {
    return true;
  }
  const { SCHEDULED_EVENT_SOURCE_TOOL } = await import("../turn-origin.js");
  return provenance.sourceTool === SCHEDULED_EVENT_SOURCE_TOOL;
}

const RULE =
  "A coding harness runs on this machine with full access to its folder, so a scheduled job may give it work only " +
  "when the operator or one of this installation's own trusted agents made the job.";

const WHY = {
  "no-maker": "This job records no maker",
  gone: "The job this came from could not be found to say who made it",
  unnamed: "This turn was woken by scheduled jobs it does not name, so their makers are unknown",
  "too-many": "This turn carries more scheduled jobs than can be judged",
  outside: "This job's turn is not from inside this installation",
  sandboxed: "The session that made this job is sandboxed, and a harness runs outside the sandbox",
  "outside-maker":
    "The session that made this job is not one of this installation's own trusted agents (a contact's, a shared or " +
    "hosted chat's, or an agent that is not local)",
} as const;

const TOO_MANY_NEXT_STEP =
  " Start a fresh turn from the operator (or ask a teammate inside this installation that was not woken by this " +
  "chain) to carry on.";

function refuse(why: keyof typeof WHY, turn: ScheduledHarnessTurn, jobId: string | undefined): string {
  log.info(`evt=harness-turn-refused reason=scheduled-${why} job=${jobId ?? "none"} session=${turn.sessionKey}`);
  const nextStep = why === "too-many" ? TOO_MANY_NEXT_STEP : "";
  return `${RULE} ${WHY[why]}, so the harness was not given it.${nextStep}`;
}

const sameSession = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The refusal for a scheduled job's turn whose maker could not start this
 * harness, or undefined when it may drive it, or when the turn is no
 * scheduled job's. Logged once here, where the turn is refused.
 */
export async function scheduledHarnessTurnRefusal(
  turn: ScheduledHarnessTurn,
  deps: ScheduledMakerDeps = defaultScheduledMakerDeps,
): Promise<string | undefined> {
  const { jobs, makers, timers } = scheduledJobsOf(turn);
  // More jobs than can be judged: some were never kept, so the turn is refused, never judged on a cut list (L1).
  if (scheduledJobsOverflowed(jobs)) {
    return refuse("too-many", turn, undefined);
  }
  if (jobs.length === 0) {
    return (await namesNoJob(turn)) ? refuse("unnamed", turn, undefined) : undefined;
  }
  for (const jobId of jobs) {
    const refusal = await jobRefusal(turn, deps, jobId, { makers, timers });
    if (refusal) {
      return refusal;
    }
  }
  return undefined;
}

/** The verdict on one job the turn carries: by the maker stamp its id carries, else by the job as stored. */
async function jobRefusal(
  turn: ScheduledHarnessTurn,
  deps: ScheduledMakerDeps,
  jobId: string,
  carried: { makers: ScheduledJobMakers | undefined; timers: ReadonlySet<string> },
): Promise<string | undefined> {
  const stamp = scheduledJobMakerStampOf(carried.makers, jobId);
  if (stamp) {
    const timer = stamp.timer === true || carried.timers.has(jobId);
    return await makerRefusal(turn, deps, scheduledJobMaker(stamp), jobId, timer);
  }
  // Only a job an older build carried has no stamp (every hop of this build carries the one taken as the job fired),
  // or one whose carriers disagree on it, so only those are looked up. Gone, nothing can say who made it, and it is
  // refused: kept for such provenance still in a queue, a transcript or a row, never reached by a job this build
  // fired and stamped.
  const job = await deps.readJob(jobId, turn.cfg);
  if (!job) {
    return refuse("gone", turn, jobId);
  }
  const timer = carried.timers.has(jobId) || job.payload.kind === "sessionInput";
  return await makerRefusal(turn, deps, scheduledJobMaker(job), job.id, timer);
}

/** The verdict on a job's maker: the operator, or one of this installation's own trusted agents, in a turn from inside. */
async function makerRefusal(
  turn: ScheduledHarnessTurn,
  deps: ScheduledMakerDeps,
  maker: ScheduledJobMaker | undefined,
  jobId: string | undefined,
  timer: boolean,
): Promise<string | undefined> {
  if (maker?.kind === "operator") {
    return undefined;
  }
  if (!turnIsInside(turn.origin)) {
    return refuse("outside", turn, jobId);
  }
  if (!maker) {
    return refuse("no-maker", turn, jobId);
  }
  // A timer the harness set for itself carries on the turn that set it (above).
  if (timer && sameSession(maker.sessionKey, turn.sessionKey)) {
    return undefined;
  }
  if (await deps.isSessionSandboxed(maker.sessionKey, turn.cfg)) {
    return refuse("sandboxed", turn, jobId);
  }
  // Frank, 24 Nov 2026: "flows or scheduled tasks Frank or his agents wrote" are inside. A job one of this
  // installation's own trusted agents made is inside, whatever that agent's own tool list (A-1125-28); the cap bites
  // only an outside maker.
  return deps.makerIsOwnAgent(maker.sessionKey) ? undefined : refuse("outside-maker", turn, jobId);
}

/** The job by id from the cron store; none when it is gone or the store will not read. */
async function readCronJob(jobId: string, cfg: PlayerOneConfig): Promise<CronJob | undefined> {
  const { loadCronStore, resolveCronStorePath } = await import("../../cron/store.js");
  try {
    const store = await loadCronStore(resolveCronStorePath(cfg.cron?.store));
    const wanted = jobId.toLowerCase();
    return store.jobs.find((job) => typeof job?.id === "string" && job.id.toLowerCase() === wanted);
  } catch {
    return undefined;
  }
}

const defaultScheduledMakerDeps: ScheduledMakerDeps = {
  readJob: readCronJob,
  makerIsOwnAgent: (sessionKey) => insideSessionPassesOn(sessionKey),
  // As a harness start and a harness agent's making read it: the session's sandbox, or its agent's jail.
  isSessionSandboxed: async (sessionKey, cfg) => {
    if (resolveSandboxRuntimeStatus({ cfg, sessionKey }).sandboxed) {
      return true;
    }
    const { isAgentJailed } = await import("../policy/local-resource-principal.js");
    return isAgentJailed(resolveAgentIdFromSessionKey(sessionKey), { sessionKey });
  },
};
