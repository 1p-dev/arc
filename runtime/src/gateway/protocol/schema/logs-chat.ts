import { Type } from "@sinclair/typebox";
import { SessionOverridesSchema } from "./agent.js";
import { ChatSendSessionKeyString, InputProvenanceSchema, NonEmptyString, UiResponseSchema } from "./primitives.js";

export const LogsTailParamsSchema = Type.Object(
  {
    cursor: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
  },
  { additionalProperties: false },
);

export const LogsTailResultSchema = Type.Object(
  {
    file: NonEmptyString,
    cursor: Type.Integer({ minimum: 0 }),
    size: Type.Integer({ minimum: 0 }),
    lines: Type.Array(Type.String()),
    truncated: Type.Optional(Type.Boolean()),
    reset: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

// WebChat/WebSocket-native chat methods
export const ChatHistoryParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
  },
  { additionalProperties: false },
);

const ChatHistoryPageBaseProperties = {
  sessionKey: NonEmptyString,
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 6 * 1024 * 1024 })),
};

export const ChatHistoryPageParamsSchema = Type.Union([
  Type.Object(ChatHistoryPageBaseProperties, { additionalProperties: false }),
  Type.Object(
    {
      ...ChatHistoryPageBaseProperties,
      before: Type.Integer({ minimum: 1 }),
      beforeLineage: Type.Optional(NonEmptyString),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ChatHistoryPageBaseProperties,
      after: Type.Integer({ minimum: 0 }),
      afterSessionId: Type.Optional(NonEmptyString),
      afterLineage: Type.Optional(NonEmptyString),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ChatHistoryPageBaseProperties,
      aroundEntryId: NonEmptyString,
      aroundTs: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...ChatHistoryPageBaseProperties,
      turnRange: Type.Object(
        {
          from: Type.Integer({ minimum: 1 }),
          to: Type.Integer({ minimum: 1 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);

export const ChatActivityParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ChatDeliveryStatusParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    idempotencyKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ChatDeliveryStatusResultSchema = Type.Union([
  Type.Object(
    {
      status: Type.Union([Type.Literal("queued"), Type.Literal("processing")]),
      deliveryId: NonEmptyString,
      attempts: Type.Integer({ minimum: 0 }),
      lastError: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Union([Type.Literal("processed"), Type.Literal("dropped")]),
      deliveryId: NonEmptyString,
    },
    { additionalProperties: false },
  ),
  Type.Object({ status: Type.Literal("missing") }, { additionalProperties: false }),
]);

export const ChatSendParamsSchema = Type.Object(
  {
    sessionKey: ChatSendSessionKeyString,
    message: Type.String(),
    thinking: Type.Optional(Type.String()),
    deliver: Type.Optional(Type.Boolean()),
    attachments: Type.Optional(Type.Array(Type.Unknown())),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
    systemInputProvenance: Type.Optional(InputProvenanceSchema),
    systemProvenanceReceipt: Type.Optional(Type.String()),
    idempotencyKey: NonEmptyString,
    /** A card press (private-repo/1p/plans/ui-cards/, seam S5): the normal parameters plus this. */
    uiResponse: Type.Optional(UiResponseSchema),
    /**
     * The page's own context for the message, as the `agent` request carries it (the chat page's panels note, voice
     * repair's instruction). Model-only: it rides the message's hidden context, in its own turn or steered in.
     */
    extraSystemPrompt: Type.Optional(Type.String()),
    /** Start-time-only harness selection for a new chat (`arc`, `claude`, `codex`, `antigravity`, ... or `"auto"`). */
    runOn: Type.Optional(NonEmptyString),
    /** The message's picks for its chat, as the `agent` request carries them, under the same checks. */
    sessionOverrides: Type.Optional(SessionOverridesSchema),
  },
  { additionalProperties: false },
);

export const ChatAbortParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    runId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const ChatInjectParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    message: NonEmptyString,
    label: Type.Optional(Type.String({ maxLength: 100 })),
  },
  { additionalProperties: false },
);

export const ChatEventSchema = Type.Object(
  {
    runId: NonEmptyString,
    sessionKey: NonEmptyString,
    seq: Type.Integer({ minimum: 0 }),
    state: Type.Union([Type.Literal("delta"), Type.Literal("final"), Type.Literal("aborted"), Type.Literal("error")]),
    message: Type.Optional(Type.Unknown()),
    errorMessage: Type.Optional(Type.String()),
    usage: Type.Optional(Type.Unknown()),
    stopReason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const ChatQueueListParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ChatQueueHeldParamsSchema = Type.Object(
  {
    projectId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const ChatQueueEnqueueParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    idempotencyKey: NonEmptyString,
    kind: Type.Union([Type.Literal("message"), Type.Literal("session-settings")]),
    text: Type.Optional(Type.String()),
    displayText: Type.Optional(Type.String()),
    attachments: Type.Optional(Type.Array(Type.Unknown())),
    extraSystemPrompt: Type.Optional(Type.String()),
    sessionOverrides: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    uiResponse: Type.Optional(UiResponseSchema),
    patch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    unsetFields: Type.Optional(Type.Array(NonEmptyString)),
    steer: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const ChatQueueEditParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    idempotencyKey: NonEmptyString,
    text: Type.String(),
    displayText: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const ChatQueueRemoveParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    idempotencyKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ChatQueueClearParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ChatQueuePauseParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ChatQueueResumeParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    idempotencyKey: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const ChatQueueReorderParamsSchema = Type.Object(
  {
    sessionKey: NonEmptyString,
    orderedIds: Type.Array(NonEmptyString),
  },
  { additionalProperties: false },
);
