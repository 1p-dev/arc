import type { FailoverReason } from "../agents/pi-embedded-helpers.js";
import type { ChannelId } from "../channels/plugins/types.js";
import type { HookExternalContentSource } from "../security/external-content.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import type { CronTimesSchedule } from "./times.js";
import type { CronJobBase } from "./types-shared.js";

export type { CronJobCreatedBy } from "./types-shared.js";

export type CronSchedule =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number; anchorMs?: number }
  | {
      kind: "cron";
      expr: string;
      tz?: string;
      /** Optional deterministic stagger window in milliseconds (0 keeps exact schedule). */
      staggerMs?: number;
    }
  | CronTimesSchedule;

export type { CronTimesRule, CronTimesSchedule, CronWeekday } from "./times.js";

export type CronSessionTarget = "main" | "isolated" | "current" | `session:${string}`;
export type CronWakeMode = "next-sentry" | "now";

export type CronMessageChannel = ChannelId | "last";

/**
 * `chat` posts each run's final answer into the chat that created the task, as
 * the agent's message, without starting a turn there (`gateway/cron-chat-delivery.ts`).
 */
export type CronDeliveryMode = "none" | "announce" | "webhook" | "chat";

export type CronDelivery = {
  mode: CronDeliveryMode;
  channel?: CronMessageChannel;
  to?: string;
  /** Explicit channel account id for multi-account setups (e.g. multiple Telegram bots). */
  accountId?: string;
  bestEffort?: boolean;
  /**
   * Deliver even when the run resolves to "nothing notable" -- the agent
   * answered with the Sentry ack token only, or produced no output at all.
   *
   * Defaults to true for scheduled cron jobs: an operator who schedules a
   * recurring report reads a missing delivery as a broken schedule, and the
   * heartbeat itself is part of the report's value (#385). Hook-triggered
   * shared runs are not scheduled deliveries, so they default to false and keep
   * the quiet suppression. A failed run never gets a quiet notice either way.
   */
  deliverWhenQuiet?: boolean;
  /** Separate destination for failure notifications. */
  failureDestination?: CronFailureDestination;
  /**
   * The chat a `chat` delivery posts into: the canonical key of the chat that
   * created the task, recorded at creation (`delivery-preflight.ts`). Only that
   * chat, by this key; never the agent's last conversation (#532).
   */
  sessionKey?: string;
};

export type CronFailureDestination = {
  channel?: CronMessageChannel;
  to?: string;
  accountId?: string;
  mode?: "announce" | "webhook";
};

export type CronDeliveryPatch = Partial<CronDelivery>;

export type CronRunStatus = "ok" | "error" | "skipped";
export type CronDeliveryStatus = "delivered" | "not-delivered" | "unknown" | "not-requested";

export type CronUsageSummary = {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
};

export type CronRunTelemetry = {
  model?: string;
  provider?: string;
  usage?: CronUsageSummary;
  /** Why a model of the run's list was passed over, when the operator should change it. */
  modelNotice?: string;
};

/**
 * The runtime's own classification of why a run errored. It is the reason the
 * owner notice can name a timeout or a dead delivery path without reading the
 * agent's reply, which would only ever work in one language.
 */
export type CronRunErrorKind = "delivery-target" | "timeout" | "read-only-agent" | "agent-settings-unreadable";

/**
 * What became of this run's delivery, decided at the point each decision is
 * made rather than inferred afterwards.
 *
 * It exists because `delivered` and `deliveryAttempted` cannot answer the
 * question the owner notice asks. `deliveryAttempted` does not mean "a send was
 * tried": three sites set it purely to stop the timer firing a redundant
 * announce (`cron/sentry-policy.ts`), including the deliberate stale drop, so
 * reading `delivered === false && deliveryAttempted === true` as a miss told
 * every owner their working jobs had failed on the first boot after any outage
 * over three hours.
 */
export type CronRunDeliveryOutcome =
  /** Nothing was asked for. */
  | "not-requested"
  /** It reached the channel. */
  | "delivered"
  /** Deliberately dropped: the run started too long after its scheduled time. */
  | "suppressed-stale"
  /** Deliberately not sent: a quiet run that opted out, a partial, nothing to say. */
  | "suppressed-other"
  /** The send failed and the job said not to care (`delivery.bestEffort`). */
  | "best-effort-missed"
  /** The send was tried, nobody said not to care, and it did not land. */
  | "missed";

export type CronRunOutcome = {
  status: CronRunStatus;
  error?: string;
  /** Optional classifier for execution errors to guide fallback behavior. */
  errorKind?: CronRunErrorKind;
  /** Structured failover reason when a run ended in a terminal model failure. */
  errorReason?: FailoverReason;
  /** True when the run ended in a model/account failure whose error text is owner-only detail. */
  ownerFailure?: boolean;
  /**
   * The wall-clock ceiling that actually stopped this run, in ms. Only set
   * alongside `errorKind: "timeout"`, and only by the race that armed it, so a
   * notice states the ceiling that fired rather than re-deriving one that may
   * not have been involved.
   */
  timeoutMs?: number;
  /** What became of the delivery, said by the step that decided it. */
  deliveryOutcome?: CronRunDeliveryOutcome;
  /** Why the delivery was not made, when the step that decided it knows (a chat in the Trash, say). */
  deliveryError?: string;
  /** Safe delivery channel id when a run could not deliver because that channel isn't set up on this Arc. */
  missingDeliveryChannel?: string;
  /** Runtime-recorded agent and coding app when a read-only harness agent cannot run on Arc. */
  readOnlyAgent?: { agentId: string; codingApp: string };
  summary?: string;
  sessionId?: string;
  sessionKey?: string;
};

export type CronFailureAlert = {
  after?: number;
  channel?: CronMessageChannel;
  to?: string;
  cooldownMs?: number;
  /** Delivery mode: announce (via messaging channels) or webhook (HTTP POST). */
  mode?: "announce" | "webhook";
  /** Account ID for multi-account channel configurations. */
  accountId?: string;
};

/**
 * The channel route a chat callback was set from. A person who asks for a
 * report from Telegram gets the callback's reply on Telegram as well as in the
 * chat; without the route the reply lands in the web chat alone (#725).
 */
export type CronSessionInputRoute = {
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string | number;
};

/**
 * Who asked for a current-chat timer: `"person"` when the person asked for a
 * reminder in their message, `"agent"` for the agent's own check-back or
 * polling timer. Older jobs and callbacks without it read as `"agent"`.
 */
export const CRON_SESSION_INPUT_SET_BY = ["agent", "person"] as const;
export type CronSessionInputSetBy = (typeof CRON_SESSION_INPUT_SET_BY)[number];

export function resolveTimerSetBy(value: unknown): CronSessionInputSetBy {
  return value === "person" ? "person" : "agent";
}

export type CronSessionInputPayload = {
  kind: "sessionInput";
  systemMessage: string;
  uiMessage: string;
  /** Total number of callbacks this job may inject, including the first. */
  maxRuns: number;
  route?: CronSessionInputRoute;
  /**
   * Who asked for the timer: `"person"` when the person asked for the reminder,
   * `"agent"` otherwise. Absent on older jobs, which read as `"agent"`.
   */
  setBy?: CronSessionInputSetBy;
  /**
   * The origin of the turn that set the callback (`sessions/message-origin.ts`),
   * stamped by the runtime's own tools and never changed by an update. Each
   * callback's turn carries it; a callback with none is outside.
   */
  origin?: MessageOrigin;
  /**
   * Set by the runtime when the creating turn ran with owner authority withheld;
   * preserved across updates so fired callbacks keep the same authority.
   */
  ownerAuthorityWithheld?: boolean;
};

export type CronPayload =
  | {
      kind: "systemEvent";
      text: string;
      /** The origin of the turn that set the job: the heartbeat it wakes carries it (`sessions/message-origin.ts`). */
      origin?: MessageOrigin;
      /** Set by the runtime when the creating turn had owner authority withheld. */
      ownerAuthorityWithheld?: boolean;
    }
  | CronAgentTurnPayload
  | CronSessionInputPayload;

export type CronPayloadPatch =
  | { kind: "systemEvent"; text?: string }
  | CronAgentTurnPayloadPatch
  | ({ kind: "sessionInput" } & Partial<
      Omit<CronSessionInputPayload, "kind" | "origin" | "setBy" | "ownerAuthorityWithheld">
    >);

/**
 * Whether a scheduled run resolves elevation at all.
 *
 * `inherit` (the default when the field is absent) means the run resolves
 * elevation the way a chat turn does, keyed by the job owner's channel
 * identity. `off` means the run resolves none and reaches exec unresolved,
 * which is what every scheduled run did before elevation-by-owner. There is
 * no value that grants elevation a chat turn from the same owner would not
 * get: the grant is the operator's `tools.elevated.allowFrom` entry, never
 * the job.
 */
export type CronElevatedMode = "inherit" | "off";

export const CRON_ELEVATED_MODES = ["inherit", "off"] as const;

type CronAgentTurnPayloadFields = {
  message: string;
  /** Optional model override (provider/model or alias). */
  model?: string;
  /** Whether this task's runs resolve elevation from the job owner. Defaults to "inherit". */
  elevated?: CronElevatedMode;
  /** Optional per-job fallback models; overrides agent/global fallbacks when defined. */
  fallbacks?: string[];
  thinking?: string;
  timeoutSeconds?: number;
  allowUnsafeExternalContent?: boolean;
  /** Immutable external hook provenance for async dispatch. */
  externalContentSource?: HookExternalContentSource;
  /** If true, run with lightweight bootstrap context. */
  lightContext?: boolean;
  deliver?: boolean;
  channel?: CronMessageChannel;
  to?: string;
  bestEffortDeliver?: boolean;
};

type CronAgentTurnPayload = {
  kind: "agentTurn";
  /**
   * The origin of the turn that set the job (`sessions/message-origin.ts`),
   * stamped by the runtime and never changed by an update. Each run acts as
   * that turn; a job with none runs as a scheduled job's own, outside.
   */
  origin?: MessageOrigin;
  /**
   * Set by the runtime when the turn creating this job had owner authority
   * withheld (e.g. a waking harness-notice turn), so its runs never open
   * owner-only tools. Never changed by an update.
   */
  ownerAuthorityWithheld?: boolean;
} & CronAgentTurnPayloadFields;

type CronAgentTurnPayloadPatch = {
  kind: "agentTurn";
} & Partial<Omit<CronAgentTurnPayloadFields, "model" | "thinking">> & {
    /** On update, `null` clears the existing model pin (a merge cannot otherwise unset it). */
    model?: string | null;
    /** On update, `null` clears the existing thinking pin. */
    thinking?: string | null;
  };
export type CronJobState = {
  nextRunAtMs?: number;
  runningAtMs?: number;
  /**
   * When the running run first made a tool call that may change something (`canon/tool-call-only-reads.ts`). Kept on
   * the stored job so a restart does not lose it; cleared when the run's result is applied. A one-time job that ends
   * in an error with it set is not run again.
   */
  actedAtMs?: number;
  /** When boot skipped catch-up because chat recovery resumed this job's cut-off turn. */
  resumedAtMs?: number;
  /** A one-time job stopped after a failed run that may already have done part of its work: not run again by itself. */
  stoppedAfterActing?: true;
  lastRunAtMs?: number;
  /** Preferred execution outcome field. */
  lastRunStatus?: CronRunStatus;
  /** Back-compat alias for lastRunStatus. */
  lastStatus?: "ok" | "error" | "skipped";
  lastError?: string;
  /** Classified reason for the last error (when available). */
  lastErrorReason?: FailoverReason;
  lastDurationMs?: number;
  /** Number of consecutive execution errors (reset on success). Used for backoff. */
  consecutiveErrors?: number;
  /**
   * Runs in a row refused, before anything started, because the agent's settings could not be read. Sets the wait
   * before the next try (`service/settings-retry.ts`); cleared by any other result.
   */
  settingsUnreadableCount?: number;
  /** When the first of those refusals started: one stretch of them is one notice to the owner. */
  settingsUnreadableSinceMs?: number;
  /**
   * Durable per-job attempt counter, persisted across runs. Bumped via the
   * `oc_cron` `attempt` self-action (cron.attempt RPC) for agent-driven bounded
   * retries; cleared via `reset-attempts`. NOT derived from the LLM transcript
   * (an isolated run starts with an empty transcript each fire, so it cannot
   * self-count) -- it is real job state, incremented server-side under the lock.
   */
  attemptCount?: number;
  /** Successful or permanently skipped bounded session callbacks. */
  completedRuns?: number;
  /** Last failure alert timestamp (ms since epoch) for cooldown gating. */
  lastFailureAlertAtMs?: number;
  /**
   * Failures in the owner-notice incident that is currently open. Zero or
   * absent means the schedule is not known to be broken. Counted however the
   * failures are spaced, because a task that fails every other run is broken
   * too; a skipped run does not touch it.
   */
  ownerIncidentFailures?: number;
  /**
   * The incident failure count at which the owner was last told. The next
   * notice waits for twice that, so a schedule that stays broken reports at
   * 1, 2, 4, 8 ... Set only once a notice has actually been accepted for
   * delivery, so a notice the queue dropped does not spend its slot.
   */
  ownerIncidentNotifiedAt?: number;
  /**
   * Successful runs since the last failure in the open incident. The incident
   * closes, and the one recovery notice is said, at three in a row.
   */
  ownerIncidentSuccesses?: number;
  /** Number of consecutive schedule computation errors. Auto-disables job after threshold. */
  scheduleErrorCount?: number;
  /** Explicit delivery outcome, separate from execution outcome. */
  lastDeliveryStatus?: CronDeliveryStatus;
  /** Delivery-specific error text when available. */
  lastDeliveryError?: string;
  /** Whether the last run's output was delivered to the target channel. */
  lastDelivered?: boolean;
  /**
   * Load-governor deferral marker (#138 Phase 3): set when a due run was
   * pushed back because of resource pressure (nextRunAtMs was advanced
   * WITHOUT execution — this marker is what distinguishes a deliberate
   * deferral from the silently-skipped-slot bug class, #13992). Cleared when
   * the job actually runs.
   */
  governorDeferredAtMs?: number;
  /** Why the governor deferred the run (human text). */
  governorDeferredReason?: string;
  /** Consecutive governor deferrals since the job last ran. */
  governorDeferredCount?: number;
};

export type CronJob = CronJobBase<
  CronSchedule,
  CronSessionTarget,
  CronWakeMode,
  CronPayload,
  CronDelivery,
  CronFailureAlert | false
> & {
  state: CronJobState;
};

export type CronStoreFile = {
  version: 1;
  jobs: CronJob[];
};

export type CronJobCreate = Omit<CronJob, "id" | "createdAtMs" | "updatedAtMs" | "state"> & {
  state?: Partial<CronJobState>;
};

export type CronJobPatch = Partial<Omit<CronJob, "id" | "createdAtMs" | "state" | "payload">> & {
  payload?: CronPayloadPatch;
  delivery?: CronDeliveryPatch;
  state?: Partial<CronJobState>;
  /**
   * The origin a payload that changes kind takes, stated by the gateway for
   * the operator's own edit and never on the wire (the patch schema has no
   * such field). Left out, a job that changes kind carries no origin: the
   * origin of the turn that set the old kind does not vouch for the new one.
   */
  kindChangeOrigin?: MessageOrigin;
};
