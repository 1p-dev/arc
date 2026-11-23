import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";

/**
 * The channel identity that asked for this task, stamped once at creation from
 * the turn that created it and never patched afterwards. It is provenance, and
 * elevation reads it as the job's owner: a task created in a dashboard chat has
 * a session key with no person in it, so without this there is nobody to ask
 * the elevated allow-list about.
 */
export type CronJobCreatedBy = {
  /** Channel id, the key `tools.elevated.allowFrom` is written under. */
  provider: string;
  /** The sender, as that channel spells it. For webchat, the client id. */
  senderId: string;
  /** Channel account id on a multi-account instance. */
  accountId?: string;
};

export type CronJobBase<TSchedule, TSessionTarget, TWakeMode, TPayload, TDelivery, TFailureAlert> = {
  id: string;
  agentId?: string;
  sessionKey?: string;
  createdBy?: CronJobCreatedBy;
  /**
   * The session that made this job: stamped by the runtime from the session
   * calling the `cron` or `timer` tool, never taken from params, never patched
   * (`agents/harness-permissions/job-maker.ts`). `sessionKey` names where the job runs and a model may
   * name it, so it never names the maker. Absent for a job made before the
   * stamp, or by a connection with no session (the dashboard, the CLI).
   */
  makerSessionKey?: string;
  /**
   * The scheduled jobs the turn that made this job descends from, by id: the
   * runtime's stamp from that turn, never taken from params, never cut
   * (`cron/scheduled-lineage.ts`). Its runs, callbacks and wakes carry them
   * after its own id, so a job a scheduled turn makes is judged by that turn's
   * jobs too (the review of lane G, eddd3a0a5b, G2).
   */
  parentJobs?: string[];
  /**
   * And by id, the maker stamp each carried in that turn
   * (`sessions/turn-scheduled-jobs.ts`), so a parent that has since fired its
   * last and gone is still judged by who made it. The runtime's stamp, as
   * `parentJobs` is; none on a job an older build made.
   */
  parentJobMakers?: ScheduledJobMakers;
  /**
   * The operator wrote this job's words: set by the gateway when the operator's
   * own connection makes the job or saves its message, cleared by anyone
   * else's edit, never taken from params (`cron/written-by.ts`).
   */
  writtenBy?: "operator";
  name: string;
  description?: string;
  enabled: boolean;
  deleteAfterRun?: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  schedule: TSchedule;
  sessionTarget: TSessionTarget;
  wakeMode: TWakeMode;
  payload: TPayload;
  delivery?: TDelivery;
  failureAlert?: TFailureAlert;
};
