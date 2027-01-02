import { Type, type TSchema } from "@sinclair/typebox";
import { CRON_TIME_OF_DAY_PATTERN, CRON_TIMES_MAX, CRON_TIMES_RULES_MAX, CRON_WEEKDAYS } from "../../../cron/times.js";
import { MESSAGE_ORIGINS } from "../../../sessions/message-origin.js";
import { MAX_KEPT_TURN_SCHEDULED_JOBS } from "../../../sessions/turn-scheduled-jobs.js";
import { NonEmptyString, ScheduledJobMakersSchema } from "./primitives.js";

function cronAgentTurnPayloadSchema(params: { message: TSchema; clearable?: boolean }) {
  // On a patch, `null` is the explicit "clear this pin" sentinel for model and
  // thinking (a plain merge can only set/change a field, never unset it). On a
  // create there is nothing to clear, so only a string is accepted.
  const clearableString = params.clearable
    ? Type.Optional(Type.Union([Type.String(), Type.Null()]))
    : Type.Optional(Type.String());
  return Type.Object(
    {
      kind: Type.Literal("agentTurn"),
      message: params.message,
      model: clearableString,
      // Two values and no more: "inherit" resolves elevation from the job
      // owner's channel identity, "off" resolves none. A third value would be
      // a grant the operator never wrote, so an unknown one is refused here by
      // name rather than normalised away.
      elevated: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("off")])),
      fallbacks: Type.Optional(Type.Array(Type.String())),
      thinking: clearableString,
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 0 })),
      allowUnsafeExternalContent: Type.Optional(Type.Boolean()),
      lightContext: Type.Optional(Type.Boolean()),
      deliver: Type.Optional(Type.Boolean()),
      channel: Type.Optional(Type.String()),
      to: Type.Optional(Type.String()),
      bestEffortDeliver: Type.Optional(Type.Boolean()),
      // On a create only: the origin of the turn that set the job, which its
      // runs carry; only the runtime's own connection may state it
      // (`server-methods/cron.ts`). An update never changes it.
      ...(params.clearable
        ? {}
        : {
            origin: Type.Optional(Type.String({ enum: [...MESSAGE_ORIGINS] })),
            ownerAuthorityWithheld: Type.Optional(Type.Boolean()),
          }),
    },
    { additionalProperties: false },
  );
}

const CronSessionTargetSchema = Type.Union([
  Type.Literal("main"),
  Type.Literal("isolated"),
  Type.Literal("current"),
  Type.String({ pattern: "^session:.+" }),
]);
const CronWakeModeSchema = Type.Union([Type.Literal("next-sentry"), Type.Literal("now")]);
const CronRunStatusSchema = Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("skipped")]);
const CronSortDirSchema = Type.Union([Type.Literal("asc"), Type.Literal("desc")]);
const CronJobsEnabledFilterSchema = Type.Union([
  Type.Literal("all"),
  Type.Literal("enabled"),
  Type.Literal("disabled"),
]);
const CronJobsSortBySchema = Type.Union([
  Type.Literal("nextRunAtMs"),
  Type.Literal("updatedAtMs"),
  Type.Literal("name"),
]);
const CronRunsStatusFilterSchema = Type.Union([
  Type.Literal("all"),
  Type.Literal("ok"),
  Type.Literal("error"),
  Type.Literal("skipped"),
]);
const CronRunsStatusValueSchema = Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("skipped")]);
const CronDeliveryStatusSchema = Type.Union([
  Type.Literal("delivered"),
  Type.Literal("not-delivered"),
  Type.Literal("unknown"),
  Type.Literal("not-requested"),
]);
const CronFailoverReasonSchema = Type.Union([
  Type.Literal("auth"),
  Type.Literal("format"),
  Type.Literal("rate_limit"),
  Type.Literal("billing"),
  Type.Literal("timeout"),
  Type.Literal("model_not_found"),
  Type.Literal("unknown"),
]);
/**
 * Creation provenance, and the only thing that tells elevation who owns a task
 * created in a dashboard chat (whose session key names no person). Accepted on
 * `cron.add` only: it is stamped once by the turn that creates the job and is
 * deliberately absent from the patch schema, so `cron.update` cannot re-point
 * a stored job's ownership.
 */
export const CronJobCreatedBySchema = Type.Object(
  {
    provider: NonEmptyString,
    senderId: NonEmptyString,
    accountId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

const CronCommonOptionalFields = {
  agentId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  sessionKey: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  description: Type.Optional(Type.String()),
  enabled: Type.Optional(Type.Boolean()),
  deleteAfterRun: Type.Optional(Type.Boolean()),
};

function cronIdOrJobIdParams(extraFields: Record<string, TSchema>) {
  return Type.Union([
    Type.Object(
      {
        id: NonEmptyString,
        ...extraFields,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        jobId: NonEmptyString,
        ...extraFields,
      },
      { additionalProperties: false },
    ),
  ]);
}

const CronRunLogJobIdSchema = Type.String({
  minLength: 1,
  // Prevent path traversal via separators in cron.runs id/jobId.
  pattern: "^[^/\\\\]+$",
});

/** One rule of a `times` schedule: its weekdays (absent for every day) and its times. */
const CronTimesRuleSchema = Type.Object(
  {
    days: Type.Optional(
      Type.Array(Type.Union(CRON_WEEKDAYS.map((day) => Type.Literal(day))), {
        minItems: 1,
        maxItems: CRON_WEEKDAYS.length,
        uniqueItems: true,
      }),
    ),
    times: Type.Array(Type.String({ pattern: CRON_TIME_OF_DAY_PATTERN }), {
      minItems: 1,
      maxItems: CRON_TIMES_MAX,
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
);

export const CronScheduleSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("at"),
      at: NonEmptyString,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("every"),
      everyMs: Type.Integer({ minimum: 1 }),
      anchorMs: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("cron"),
      expr: NonEmptyString,
      tz: Type.Optional(Type.String()),
      staggerMs: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  // Fixed clock times by rules, each with its own weekdays and times. The
  // normalizer accepts "8:00", ISO weekday numbers and a flat {times, days}
  // (one rule) and sorts; this is the stored form (cron/times.ts owns both).
  // No stagger and no anchor: the times are exact.
  Type.Object(
    {
      kind: Type.Literal("times"),
      rules: Type.Array(CronTimesRuleSchema, { minItems: 1, maxItems: CRON_TIMES_RULES_MAX }),
      tz: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
]);

/** The channel route a chat callback was set from; its reply goes there too (#725). */
const CronSessionInputRouteSchema = Type.Object(
  {
    channel: NonEmptyString,
    to: NonEmptyString,
    accountId: Type.Optional(NonEmptyString),
    threadId: Type.Optional(Type.Union([NonEmptyString, Type.Number()])),
  },
  { additionalProperties: false },
);

export const CronPayloadSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("systemEvent"),
      text: NonEmptyString,
      // The origin of the turn that set the job; only the runtime's own
      // connection may state it (`server-methods/cron.ts`).
      origin: Type.Optional(Type.String({ enum: [...MESSAGE_ORIGINS] })),
      ownerAuthorityWithheld: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  cronAgentTurnPayloadSchema({ message: NonEmptyString }),
  Type.Object(
    {
      kind: Type.Literal("sessionInput"),
      systemMessage: NonEmptyString,
      uiMessage: NonEmptyString,
      maxRuns: Type.Integer({ minimum: 1, maximum: 10 }),
      route: Type.Optional(CronSessionInputRouteSchema),
      // Who asked for the timer: "person" for a person-requested reminder,
      // "agent" for the agent's own check-back or polling timer.
      setBy: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("person")])),
      // The origin of the turn that set the callback; only the runtime's own
      // connection may state it (`server-methods/cron.ts`).
      origin: Type.Optional(Type.String({ enum: [...MESSAGE_ORIGINS] })),
      ownerAuthorityWithheld: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
]);

export const CronPayloadPatchSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("systemEvent"),
      text: Type.Optional(NonEmptyString),
    },
    { additionalProperties: false },
  ),
  cronAgentTurnPayloadSchema({ message: Type.Optional(NonEmptyString), clearable: true }),
  Type.Object(
    {
      kind: Type.Literal("sessionInput"),
      systemMessage: Type.Optional(NonEmptyString),
      uiMessage: Type.Optional(NonEmptyString),
      maxRuns: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
      route: Type.Optional(CronSessionInputRouteSchema),
    },
    { additionalProperties: false },
  ),
]);

export const CronFailureAlertSchema = Type.Object(
  {
    after: Type.Optional(Type.Integer({ minimum: 1 })),
    channel: Type.Optional(Type.Union([Type.Literal("last"), NonEmptyString])),
    to: Type.Optional(Type.String()),
    cooldownMs: Type.Optional(Type.Integer({ minimum: 0 })),
    mode: Type.Optional(Type.Union([Type.Literal("announce"), Type.Literal("webhook")])),
    accountId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const CronFailureDestinationSchema = Type.Object(
  {
    channel: Type.Optional(Type.Union([Type.Literal("last"), NonEmptyString])),
    to: Type.Optional(Type.String()),
    accountId: Type.Optional(NonEmptyString),
    mode: Type.Optional(Type.Union([Type.Literal("announce"), Type.Literal("webhook")])),
  },
  { additionalProperties: false },
);

const CronDeliverySharedProperties = {
  channel: Type.Optional(Type.Union([Type.Literal("last"), NonEmptyString])),
  accountId: Type.Optional(NonEmptyString),
  bestEffort: Type.Optional(Type.Boolean()),
  deliverWhenQuiet: Type.Optional(Type.Boolean()),
  failureDestination: Type.Optional(CronFailureDestinationSchema),
};

const CronDeliveryNoopSchema = Type.Object(
  {
    mode: Type.Literal("none"),
    ...CronDeliverySharedProperties,
    to: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const CronDeliveryAnnounceSchema = Type.Object(
  {
    mode: Type.Literal("announce"),
    ...CronDeliverySharedProperties,
    to: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const CronDeliveryWebhookSchema = Type.Object(
  {
    mode: Type.Literal("webhook"),
    ...CronDeliverySharedProperties,
    to: NonEmptyString,
  },
  { additionalProperties: false },
);

/**
 * Each run's answer posted into the chat that created the task. `sessionKey`
 * may be left out: the gateway records the task's own chat
 * (`cron/delivery-preflight.ts`), and refuses any other.
 */
const CronDeliveryChatSchema = Type.Object(
  {
    mode: Type.Literal("chat"),
    ...CronDeliverySharedProperties,
    to: Type.Optional(Type.String()),
    sessionKey: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const CronDeliverySchema = Type.Union([
  CronDeliveryNoopSchema,
  CronDeliveryAnnounceSchema,
  CronDeliveryWebhookSchema,
  CronDeliveryChatSchema,
]);

export const CronDeliveryPatchSchema = Type.Object(
  {
    mode: Type.Optional(
      Type.Union([Type.Literal("none"), Type.Literal("announce"), Type.Literal("webhook"), Type.Literal("chat")]),
    ),
    ...CronDeliverySharedProperties,
    to: Type.Optional(Type.String()),
    sessionKey: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const CronJobStateSchema = Type.Object(
  {
    nextRunAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    runningAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    lastRunAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    lastRunStatus: Type.Optional(CronRunStatusSchema),
    lastStatus: Type.Optional(CronRunStatusSchema),
    lastError: Type.Optional(Type.String()),
    lastErrorReason: Type.Optional(CronFailoverReasonSchema),
    lastDurationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    consecutiveErrors: Type.Optional(Type.Integer({ minimum: 0 })),
    attemptCount: Type.Optional(Type.Integer({ minimum: 0 })),
    completedRuns: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
    lastDelivered: Type.Optional(Type.Boolean()),
    lastDeliveryStatus: Type.Optional(CronDeliveryStatusSchema),
    lastDeliveryError: Type.Optional(Type.String()),
    lastFailureAlertAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    ownerIncidentFailures: Type.Optional(Type.Integer({ minimum: 0 })),
    ownerIncidentNotifiedAt: Type.Optional(Type.Integer({ minimum: 0 })),
    ownerIncidentSuccesses: Type.Optional(Type.Integer({ minimum: 0 })),
    // The scheduler's own marks for a one-time job that may have done part of its work (`cron/types.ts`).
    actedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    resumedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    stoppedAfterActing: Type.Optional(Type.Literal(true)),
    // The scheduler's own count of tries refused because the agent's settings could not be read, and since when.
    settingsUnreadableCount: Type.Optional(Type.Integer({ minimum: 0 })),
    settingsUnreadableSinceMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

/** The state a patch may carry: never the scheduler's marks that a one-time job may have acted, nor its record of refusals. */
const CronJobStatePatchSchema = Type.Partial(
  Type.Omit(CronJobStateSchema, [
    "actedAtMs",
    "resumedAtMs",
    "stoppedAfterActing",
    "settingsUnreadableCount",
    "settingsUnreadableSinceMs",
  ]),
  { additionalProperties: false },
);

export const CronJobSchema = Type.Object(
  {
    id: NonEmptyString,
    agentId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(NonEmptyString),
    createdBy: Type.Optional(CronJobCreatedBySchema),
    // The session that made or last reshaped it, by the runtime's stamp (`agents/harness-permissions/job-maker.ts`); a patch has no such field.
    makerSessionKey: Type.Optional(NonEmptyString),
    // The jobs the turn that made it descends from, by the runtime's stamp (`cron/scheduled-lineage.ts`).
    parentJobs: Type.Optional(Type.Array(NonEmptyString, { maxItems: MAX_KEPT_TURN_SCHEDULED_JOBS })),
    // And their maker stamps, as that turn carried them.
    parentJobMakers: Type.Optional(ScheduledJobMakersSchema),
    // The operator wrote the job's words. Answered, never taken: the gateway sets it from the caller
    // (`cron/written-by.ts`), so the add and patch params have no such field.
    writtenBy: Type.Optional(Type.Literal("operator")),
    name: NonEmptyString,
    description: Type.Optional(Type.String()),
    enabled: Type.Boolean(),
    deleteAfterRun: Type.Optional(Type.Boolean()),
    createdAtMs: Type.Integer({ minimum: 0 }),
    updatedAtMs: Type.Integer({ minimum: 0 }),
    schedule: CronScheduleSchema,
    sessionTarget: CronSessionTargetSchema,
    wakeMode: CronWakeModeSchema,
    payload: CronPayloadSchema,
    delivery: Type.Optional(CronDeliverySchema),
    failureAlert: Type.Optional(Type.Union([Type.Literal(false), CronFailureAlertSchema])),
    state: CronJobStateSchema,
  },
  { additionalProperties: false },
);

export const CronListParamsSchema = Type.Object(
  {
    projectId: Type.Optional(NonEmptyString),
    includeDisabled: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    query: Type.Optional(Type.String()),
    enabled: Type.Optional(CronJobsEnabledFilterSchema),
    sortBy: Type.Optional(CronJobsSortBySchema),
    sortDir: Type.Optional(CronSortDirSchema),
  },
  { additionalProperties: false },
);

export const CronStatusParamsSchema = Type.Object({}, { additionalProperties: false });

export const CronAddParamsSchema = Type.Object(
  {
    name: NonEmptyString,
    ...CronCommonOptionalFields,
    createdBy: Type.Optional(CronJobCreatedBySchema),
    // Only the runtime's own backend connection states it, as it vouches for `createdBy`.
    makerSessionKey: Type.Optional(NonEmptyString),
    parentJobs: Type.Optional(Type.Array(NonEmptyString, { maxItems: MAX_KEPT_TURN_SCHEDULED_JOBS })),
    parentJobMakers: Type.Optional(ScheduledJobMakersSchema),
    schedule: CronScheduleSchema,
    sessionTarget: CronSessionTargetSchema,
    wakeMode: CronWakeModeSchema,
    payload: CronPayloadSchema,
    delivery: Type.Optional(CronDeliverySchema),
    failureAlert: Type.Optional(Type.Union([Type.Literal(false), CronFailureAlertSchema])),
  },
  { additionalProperties: false },
);

export const CronJobPatchSchema = Type.Object(
  {
    name: Type.Optional(NonEmptyString),
    ...CronCommonOptionalFields,
    schedule: Type.Optional(CronScheduleSchema),
    sessionTarget: Type.Optional(CronSessionTargetSchema),
    wakeMode: Type.Optional(CronWakeModeSchema),
    payload: Type.Optional(CronPayloadPatchSchema),
    delivery: Type.Optional(CronDeliveryPatchSchema),
    failureAlert: Type.Optional(Type.Union([Type.Literal(false), CronFailureAlertSchema])),
    state: Type.Optional(CronJobStatePatchSchema),
  },
  { additionalProperties: false },
);

export const CronUpdateParamsSchema = cronIdOrJobIdParams({
  patch: CronJobPatchSchema,
  // The session making the change, which only the runtime's own backend connection states (`agents/harness-permissions/job-maker.ts`).
  makerSessionKey: Type.Optional(NonEmptyString),
  // The jobs the turn making the change descends from, which only the runtime's own backend connection states.
  parentJobs: Type.Optional(Type.Array(NonEmptyString, { maxItems: MAX_KEPT_TURN_SCHEDULED_JOBS })),
  // And their maker stamps, as that turn carries them.
  parentJobMakers: Type.Optional(ScheduledJobMakersSchema),
});

export const CronRemoveParamsSchema = cronIdOrJobIdParams({});

export const CronRunParamsSchema = cronIdOrJobIdParams({
  mode: Type.Optional(Type.Union([Type.Literal("due"), Type.Literal("force")])),
});

export const CronRunsParamsSchema = Type.Object(
  {
    projectId: Type.Optional(NonEmptyString),
    scope: Type.Optional(Type.Union([Type.Literal("job"), Type.Literal("all")])),
    id: Type.Optional(CronRunLogJobIdSchema),
    jobId: Type.Optional(CronRunLogJobIdSchema),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    statuses: Type.Optional(Type.Array(CronRunsStatusValueSchema, { minItems: 1, maxItems: 3 })),
    status: Type.Optional(CronRunsStatusFilterSchema),
    deliveryStatuses: Type.Optional(Type.Array(CronDeliveryStatusSchema, { minItems: 1, maxItems: 4 })),
    deliveryStatus: Type.Optional(CronDeliveryStatusSchema),
    query: Type.Optional(Type.String()),
    sortDir: Type.Optional(CronSortDirSchema),
  },
  { additionalProperties: false },
);

export const CronRunLogEntrySchema = Type.Object(
  {
    ts: Type.Integer({ minimum: 0 }),
    jobId: NonEmptyString,
    action: Type.Literal("finished"),
    status: Type.Optional(CronRunStatusSchema),
    error: Type.Optional(Type.String()),
    summary: Type.Optional(Type.String()),
    delivered: Type.Optional(Type.Boolean()),
    deliveryStatus: Type.Optional(CronDeliveryStatusSchema),
    deliveryError: Type.Optional(Type.String()),
    sessionId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(NonEmptyString),
    runAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    nextRunAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    model: Type.Optional(Type.String()),
    provider: Type.Optional(Type.String()),
    usage: Type.Optional(
      Type.Object(
        {
          input_tokens: Type.Optional(Type.Number()),
          output_tokens: Type.Optional(Type.Number()),
          total_tokens: Type.Optional(Type.Number()),
          cache_read_tokens: Type.Optional(Type.Number()),
          cache_write_tokens: Type.Optional(Type.Number()),
        },
        { additionalProperties: false },
      ),
    ),
    modelNotice: Type.Optional(Type.String()),
    jobName: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
