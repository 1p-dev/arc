/**
 * Who may give a coding harness work on a scheduled job's behalf (the
 * orchestrator's ruling on review finding L10, 21 Nov 2026): a scheduled job's
 * turn drives a harness only when the job's maker could start that harness
 * itself, and a job that records no maker drives none. Asked after the floor
 * every turn meets (`drive.ts`, `harnessTurnOutsideRefusal`, which already
 * refuses a job with no origin at all), at the two doors that deliver a
 * harness's prompt (`commands/agent.ts`, `auto-reply/reply/dispatch-acp.ts`).
 * Any other turn passes it untouched.
 *
 * A SCHEDULED JOB'S TURN, as those doors see it:
 *
 * - a timer's callback (`timer-callback`), whose entry carries its job's id and
 *   maker stamp (`cron/service/timer.ts`), since a timer that has fired its
 *   last is gone from the store by the time its turn starts;
 * - a message from the job's own run (`inter_session` from
 *   `agent:<id>:cron:<jobId>...`), whose job is read from the cron store;
 * - a heartbeat scheduled jobs woke (`scheduled-event`), which names none of
 *   its jobs, so none of their makers is known.
 *
 * ITS MAKER (`scheduledJobMaker`, this folder's alone: the review of lane G,
 * L6), as the runtime records it, never the `sessionKey` a model may name or
 * null, nor a timer's target, nor `createdBy` (the review's H1 and M2):
 *
 * - the operator, when their own connection made the job or saved its words
 *   and nobody else has edited it since (`writtenBy`, `cron/written-by.ts`);
 * - else the session the runtime stamped as making it or last reshaping it
 *   (`makerSessionKey`, `cron/maker-stamp.ts`). It could start the harness
 *   when the start rule says so (`start.ts`: not sandboxed or jailed, coding
 *   harnesses among its agent's tools, a spawning session) and the job's turn
 *   is from inside;
 * - else nobody, and the turn is refused, as it is when the job is gone. A job
 *   stored before the stamp is one of these unless the operator wrote it.
 *
 * A timer a harness set for itself (its stamp is the harness's own session) is
 * the one job whose maker is the harness it drives. A harness's tools never
 * start a harness, so by the start rule no such timer would reach one; it
 * carries on the turn that set it, which met these rules to drive it, so it
 * passes on that turn's standing (the origin the callback carries) when that
 * is the operator's (kept by the orchestrator, 21 Nov 2026).
 *
 * What it cannot see: a message the run passes on through another session (a
 * helper it started) names that session, not the job, and meets the floor only.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { CronJob } from "../../cron/types.js";
import { CRON_JOB_WRITTEN_BY_OPERATOR } from "../../cron/written-by.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isInsideOrigin, type TurnOrigin } from "../../sessions/message-origin.js";
import { extractCronJobIdFromSessionKey } from "../../sessions/session-key-utils.js";
import type { SystemEntryType } from "../../sessions/system-entry.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { sessionMayStartHarness } from "./start.js";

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
  mayStartHarness: (sessionKey: string, cfg: PlayerOneConfig) => Promise<boolean>;
  isSessionSandboxed: (sessionKey: string, cfg: PlayerOneConfig) => Promise<boolean>;
};

/** Who made a scheduled job, as the runtime recorded it: the operator, a session, or nobody known. */
export type ScheduledJobMaker = { kind: "operator" } | { kind: "session"; sessionKey: string };

/** Pure. The maker the runtime recorded for a job (above), or undefined when it records none. */
export function scheduledJobMaker(job: Pick<CronJob, "writtenBy" | "makerSessionKey">): ScheduledJobMaker | undefined {
  if (job.writtenBy === CRON_JOB_WRITTEN_BY_OPERATOR) {
    return { kind: "operator" };
  }
  const sessionKey = job.makerSessionKey?.trim();
  return sessionKey ? { kind: "session", sessionKey } : undefined;
}

type ScheduledTurn =
  | { kind: "timer"; jobId?: string; maker?: string }
  | { kind: "run"; jobId: string }
  | { kind: "unnamed" };

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Which scheduled job's turn this is, or undefined for any other turn. */
async function scheduledTurnOf(turn: ScheduledHarnessTurn): Promise<ScheduledTurn | undefined> {
  const provenance = turn.inputProvenance;
  const timerEntry = turn.systemEntries?.find((entry) => entry.type === TIMER_CALLBACK);
  if (timerEntry || (provenance?.kind === "internal_system" && provenance.sourceTool === TIMER_CALLBACK)) {
    return { kind: "timer", jobId: text(timerEntry?.data?.timerId), maker: text(timerEntry?.data?.makerSessionKey) };
  }
  if (provenance?.kind === "inter_session") {
    const jobId = extractCronJobIdFromSessionKey(provenance.sourceSessionKey);
    return jobId ? { kind: "run", jobId } : undefined;
  }
  if (provenance?.kind === "internal_system") {
    const { SCHEDULED_EVENT_SOURCE_TOOL } = await import("../turn-origin.js");
    return provenance.sourceTool === SCHEDULED_EVENT_SOURCE_TOOL ? { kind: "unnamed" } : undefined;
  }
  return undefined;
}

const RULE =
  "A coding harness runs on this machine with full access to its folder, so a scheduled job may give it work only " +
  "when the job's maker could start it.";

const WHY = {
  "no-maker": "This job records no maker",
  gone: "The job this came from could not be found to say who made it",
  unnamed: "This turn was woken by scheduled jobs it does not name, so their makers are unknown",
  outside: "This job's turn is not from inside this installation",
  sandboxed: "The session that made this job is sandboxed, and a harness runs outside the sandbox",
  tools: "The tools of the agent that made this job do not include coding harnesses",
} as const;

function refuse(why: keyof typeof WHY, turn: ScheduledHarnessTurn, jobId: string | undefined): string {
  log.info(`evt=harness-turn-refused reason=scheduled-${why} job=${jobId ?? "none"} session=${turn.sessionKey}`);
  return `${RULE} ${WHY[why]}, so the harness was not given it.`;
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
  const scheduled = await scheduledTurnOf(turn);
  if (!scheduled) {
    return undefined;
  }
  if (scheduled.kind === "unnamed") {
    return refuse("unnamed", turn, undefined);
  }
  const timer = scheduled.kind === "timer";
  if (timer && scheduled.maker) {
    // The stamp the callback carries: its job may be gone by now.
    return await makerRefusal(turn, deps, { kind: "session", sessionKey: scheduled.maker }, scheduled.jobId, timer);
  }
  const job = scheduled.jobId ? await deps.readJob(scheduled.jobId, turn.cfg) : undefined;
  if (!job) {
    return refuse("gone", turn, scheduled.jobId);
  }
  return await makerRefusal(turn, deps, scheduledJobMaker(job), job.id, timer);
}

/** The verdict on a job's maker: the operator, or a session that could start the harness, in a turn from inside. */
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
  if (!isInsideOrigin(turn.origin.origin)) {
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
  return (await deps.mayStartHarness(maker.sessionKey, turn.cfg)) ? undefined : refuse("tools", turn, jobId);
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
  mayStartHarness: sessionMayStartHarness,
  // As a harness start and a harness agent's making read it: the session's sandbox, or its agent's jail.
  isSessionSandboxed: async (sessionKey, cfg) => {
    if (resolveSandboxRuntimeStatus({ cfg, sessionKey }).sandboxed) {
      return true;
    }
    const { isAgentJailed } = await import("../policy/local-resource-principal.js");
    return isAgentJailed(resolveAgentIdFromSessionKey(sessionKey));
  },
};
