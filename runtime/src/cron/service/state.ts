import type { PlayerOneConfig } from "../../config/config.js";
import type { CronConfig } from "../../config/types.cron.js";
import type { SentryRunResult } from "../../infra/sentry-wake.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { ScheduledJobMakers } from "../../sessions/turn-scheduled-jobs.js";
import type { CronChatPost, CronChatPostOutcome } from "../chat-delivery.js";
import type { CronOwnerNotice } from "../owner-notice.js";
import type {
  CronDeliveryStatus,
  CronJob,
  CronJobCreate,
  CronJobPatch,
  CronMessageChannel,
  CronRunOutcome,
  CronRunStatus,
  CronRunTelemetry,
  CronStoreFile,
  CronSessionInputRoute,
} from "../types.js";

export type CronEvent = {
  jobId: string;
  action: "added" | "updated" | "removed" | "started" | "finished" | "deferred";
  runAtMs?: number;
  durationMs?: number;
  status?: CronRunStatus;
  error?: string;
  summary?: string;
  delivered?: boolean;
  deliveryStatus?: CronDeliveryStatus;
  deliveryError?: string;
  sessionId?: string;
  sessionKey?: string;
  nextRunAtMs?: number;
  /** action="deferred" (#138 load governor): when the job will re-check. */
  deferredUntilMs?: number;
  /** action="deferred": why the run was pushed back. */
  deferredReason?: string;
} & CronRunTelemetry;

export type Logger = {
  debug: (obj: unknown, msg?: string) => void;
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

export type CronServiceDeps = {
  nowMs?: () => number;
  log: Logger;
  storePath: string;
  cronEnabled: boolean;
  /** CronConfig for session retention settings. */
  cronConfig?: CronConfig;
  /** Default agent id for jobs without an agent id. */
  defaultAgentId?: string;
  /**
   * Return whether an agent may own and execute cron jobs. Production wires
   * this to the composed registered-agent roster plus system-agent policy.
   */
  isAgentIdAllowed?: (agentId: string) => boolean;
  /** Resolve session store path for a given agent id. */
  resolveSessionStorePath?: (agentId?: string) => string;
  /** Path to the session store (sessions.json) for reaper use. */
  sessionStorePath?: string;
  /**
   * Delay in ms between missed job executions on startup.
   * Prevents overwhelming the runtime when many jobs are overdue.
   */
  missedJobStaggerMs?: number;
  /**
   * Maximum number of missed jobs to run immediately on startup.
   * Additional missed jobs will be rescheduled to fire gradually.
   */
  maxMissedJobsPerRestart?: number;
  /** Optional config loader for runtime channel-owner evaluation on timer/systemEvent fires (B2/S3). */
  loadConfig?: () => PlayerOneConfig;
  enqueueSystemEvent: (
    text: string,
    opts?: {
      agentId?: string;
      sessionKey?: string;
      contextKey?: string;
      origin?: MessageOrigin;
      /** The jobs the event's job carries (`cron/scheduled-lineage.ts`), for the heartbeat it wakes. */
      scheduledJobs?: string[];
      /** And their maker stamps, the job's own taken as it fires. */
      scheduledJobMakers?: ScheduledJobMakers;
    },
  ) => void;
  requestSentryNow: (opts?: { reason?: string; agentId?: string; sessionKey?: string }) => void;
  runSentryOnce?: (opts?: {
    reason?: string;
    agentId?: string;
    sessionKey?: string;
    /** Optional heartbeat config override (e.g. target: "last" for cron-triggered heartbeats). */
    sentry?: { target?: string };
    /** The wake's turn may have changed something (`infra/sentry-runner.ts`): mark the job (`state.actedAtMs`). */
    onActed?: () => void;
  }) => Promise<SentryRunResult>;
  /**
   * WakeMode=now: max time to wait for runSentryOnce to stop returning
   * { status:"skipped", reason:"requests-in-flight" } before falling back to
   * requestSentryNow.
   */
  wakeNowHeartbeatBusyMaxWaitMs?: number;
  /** WakeMode=now: delay between runSentryOnce retries while busy. */
  wakeNowHeartbeatBusyRetryDelayMs?: number;
  /** Inject a durable system callback into its originating chat. */
  deliverSessionInput?: (params: {
    sessionKey: string;
    idempotencyKey: string;
    systemMessage: string;
    uiMessage: string;
    data: Record<string, unknown>;
    /** The channel route the callback was set from; the reply goes there too. */
    route?: CronSessionInputRoute;
    /** The origin of the turn that set the callback, which the callback's turn carries. */
    origin?: MessageOrigin;
  }) => Promise<"accepted" | "dropped">;
  /**
   * Whether a main job runs as an isolated run of its agent, in its own
   * `:cron:<jobId>` session, instead of waking the chat it names: when anyone
   * but the operator made it and that chat is not its maker's own
   * (`agents/harness-permissions/job-maker.ts`, `mainJobRunsIsolated`; the
   * review of lane G, G4). Absent, a main job wakes its chat.
   */
  mainJobRunsIsolated?: (job: CronJob) => boolean;
  runIsolatedAgentJob: (params: {
    job: CronJob;
    message: string;
    abortSignal?: AbortSignal;
    /** The run may have changed something (`isolated-agent/run.ts`): mark the job (`state.actedAtMs`). */
    onActed?: () => void;
  }) => Promise<
    {
      summary?: string;
      /** Last non-empty agent text output (not truncated). */
      outputText?: string;
      /** The run assumed the operator for a job with no owner: stamp this createdBy onto the stored job. */
      ownerAssumed?: { provider: string; senderId: string };
      /**
       * `true` when the isolated run already delivered its output to the target
       * channel (including matching messaging-tool sends).
       */
      delivered?: boolean;
      /**
       * `true` when announce/direct delivery was attempted for this run, even
       * if the final per-message ack status is uncertain.
       */
      deliveryAttempted?: boolean;
    } & CronRunOutcome &
      CronRunTelemetry
  >;
  sendCronFailureAlert?: (params: {
    job: CronJob;
    /** Without the detail of a model failure, for any reader. */
    text: string;
    /** With the whole reason, for the owner's own chat alone. */
    ownerText: string;
    channel: CronMessageChannel;
    to?: string;
    mode?: "announce" | "webhook";
    accountId?: string;
  }) => Promise<void>;
  /**
   * Tell the job's owner, in the chat they read, that the schedule failed or
   * recovered. On by default and independent of `sendCronFailureAlert`, which
   * is the opt-in route to an ops destination; a job whose delivery target is
   * what broke still reaches its owner through this one.
   *
   * Answers whether the notice was accepted. `"dropped"` means nobody will ever
   * read it, and the scheduler keeps the cadence slot for the next attempt
   * rather than spending it on a notice that went nowhere.
   */
  notifyCronJobOwner?: (params: { job: CronJob; notice: CronOwnerNotice }) => Promise<"accepted" | "dropped">;
  /**
   * Post a finished run's answer into the chat its task posts into
   * (`delivery.mode: "chat"`), as the agent's message and without starting a
   * turn. Answers at once whether that chat could take it.
   */
  postCronResultToChat?: (params: { sessionKey: string; post: CronChatPost }) => CronChatPostOutcome;
  onEvent?: (evt: CronEvent) => void;
  /**
   * Load-governor gate (#138 Phase 3): partition due jobs into run/defer at
   * the due->executing transition. Deferred jobs get their nextRunAtMs pushed
   * to resumeAtMs (staggered by the planner) so they re-evaluate later instead
   * of hot-looping past-due. Fail-open: absent, throwing, or returning a plan
   * that does not account for every job means "run everything".
   */
  planGovernorDeferral?: (params: { jobs: CronJob[]; nowMs: number }) => {
    run: CronJob[];
    defer: Array<{ job: CronJob; reason: string; resumeAtMs: number }>;
  };
  /**
   * Safe-mode gate (#138 Phase 4): when true at start(), the missed-jobs
   * catch-up is skipped for this boot (past-due jobs re-evaluate on regular
   * ticks instead). Fail-open: absent or throwing means "run the catch-up".
   */
  skipStartupCatchup?: () => boolean;
  /**
   * Jobs to remove when the service starts, before the missed-job catch-up can
   * run any of them: a reason for a job to drop, or undefined to keep it. The
   * gateway wires the timers of sandboxed agents' chats here (operator ruling,
   * 2026-10-20; `agents/sandbox/jailed-timers.ts`). A throw keeps the job: a
   * predicate that fails must not cost an operator their schedules.
   */
  dropOnStart?: (job: CronJob) => string | undefined;
};

export type CronServiceDepsInternal = Omit<CronServiceDeps, "nowMs"> & {
  nowMs: () => number;
};

export type CronStoreFileMeta = {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  ino: number;
};

export type ActiveTimerRun = {
  jobId: string;
  usesConcurrencySlot: boolean;
};

export type CronServiceState = {
  deps: CronServiceDepsInternal;
  store: CronStoreFile | null;
  timer: NodeJS.Timeout | null;
  /**
   * Takes the session reaper's job off the gateway's maintenance scheduler. Its
   * cadence is separate from the job timer on purpose: the job timer exists
   * only while a job is armed, and retention must be swept on an instance that
   * has no job at all. Owned by ./timer.ts.
   */
  reaperUnregister: (() => void) | null;
  stopped: boolean;
  /** True only while a timer tick is scanning the store and claiming due jobs. */
  running: boolean;
  op: Promise<unknown>;
  warnedDisabled: boolean;
  storeLoadedAtMs: number | null;
  storeFileMtimeMs: number | null;
  /** Full stat signature paired with `storeFileMtimeMs` to skip unchanged reloads. */
  storeFileMeta?: CronStoreFileMeta | null;
  /**
   * In-flight executions by job id, so removing or disabling a schedule can
   * abort the run it is cancelling instead of only stopping the next one
   * (#195). Owned by ./active-runs.ts.
   */
  activeRuns: Map<string, AbortController>;
  /**
   * Live timer-launched runs keyed by a unique per-run token (from claim until
   * post-run persistence finishes). Prevents the same job from overlapping
   * while running past `STUCK_RUN_MS` or while a cancelled run unwinds, and
   * counts `cron.maxConcurrentRuns` slots per run rather than per job id.
   * Owned by ./timer.ts.
   */
  activeTimerRuns?: Map<symbol, ActiveTimerRun>;
};

export function hasActiveTimerRun(state: CronServiceState, jobId: string): boolean {
  const runs = state.activeTimerRuns;
  if (!runs || runs.size === 0) {
    return false;
  }
  for (const run of runs.values()) {
    if (run.jobId === jobId) {
      return true;
    }
  }
  return false;
}

export function hasLiveRunForJob(state: CronServiceState, jobId: string): boolean {
  return Boolean(state.activeRuns?.has(jobId)) || hasActiveTimerRun(state, jobId);
}

export function createCronServiceState(deps: CronServiceDeps): CronServiceState {
  return {
    deps: { ...deps, nowMs: deps.nowMs ?? (() => Date.now()) },
    store: null,
    timer: null,
    reaperUnregister: null,
    stopped: false,
    running: false,
    op: Promise.resolve(),
    warnedDisabled: false,
    storeLoadedAtMs: null,
    storeFileMtimeMs: null,
    storeFileMeta: null,
    activeRuns: new Map(),
    activeTimerRuns: new Map(),
  };
}

export type CronRunMode = "due" | "force";
export type CronWakeMode = "now" | "next-sentry";

export type CronStatusSummary = {
  enabled: boolean;
  storePath: string;
  jobs: number;
  nextWakeAtMs: number | null;
};

export type CronRunResult =
  | { ok: true; ran: true }
  | { ok: true; enqueued: true; runId: string }
  | { ok: true; ran: false; reason: "not-due" }
  | { ok: true; ran: false; reason: "already-running" }
  | { ok: false };

export type CronRemoveResult = { ok: true; removed: boolean } | { ok: false; removed: false };

export type CronAddResult = CronJob;
export type CronUpdateResult = CronJob;

export type CronListResult = CronJob[];
export type CronAddInput = CronJobCreate;
export type CronUpdateInput = CronJobPatch;
