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
