import { Type, type Static } from "@sinclair/typebox";
import { INBOUND_SYSTEM_ENTRY_TYPE_VALUES, SYSTEM_SEVERITY_VALUES } from "../../../sessions/system-entry.js";
import {
  InputProvenanceSchema,
  NonEmptyString,
  SessionLabelString,
  TeamChatRunContextSchema,
  UiResponseSchema,
} from "./primitives.js";

export const AgentInternalEventSchema = Type.Object(
  {
    type: Type.Literal("task_completion"),
    source: Type.String({ enum: ["subagent", "cron"] }),
    childSessionKey: Type.String(),
    childSessionId: Type.Optional(Type.String()),
    announceType: Type.String(),
    taskLabel: Type.String(),
    // `stopped`: the operator stopped the child (arc run 5). The relay that
    // says so was refused here when this list lacked it.
    status: Type.String({ enum: ["ok", "timeout", "stopped", "error", "unknown"] }),
    statusLabel: Type.String(),
    result: Type.String(),
    statsLine: Type.Optional(Type.String()),
    replyInstruction: Type.String(),
  },
  { additionalProperties: false },
);

export const AgentEventSchema = Type.Object(
  {
    runId: NonEmptyString,
    seq: Type.Integer({ minimum: 0 }),
    stream: NonEmptyString,
    ts: Type.Integer({ minimum: 0 }),
    data: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false },
);

export const SendParamsSchema = Type.Object(
  {
    to: NonEmptyString,
    message: Type.Optional(Type.String()),
    mediaUrl: Type.Optional(Type.String()),
    mediaUrls: Type.Optional(Type.Array(Type.String())),
    gifPlayback: Type.Optional(Type.Boolean()),
    channel: Type.Optional(Type.String()),
    accountId: Type.Optional(Type.String()),
    /** Optional agent id for per-agent media root resolution on runtime sends. */
    agentId: Type.Optional(Type.String()),
    /** Thread id (channel-specific meaning, e.g. Telegram forum topic id). */
    threadId: Type.Optional(Type.String()),
    /** Optional session key for mirroring delivered output back into the transcript. */
    sessionKey: Type.Optional(Type.String()),
    idempotencyKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const PollParamsSchema = Type.Object(
  {
    to: NonEmptyString,
    question: NonEmptyString,
    options: Type.Array(NonEmptyString, { minItems: 2, maxItems: 12 }),
    maxSelections: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
    /** Poll duration in seconds (channel-specific limits may apply). */
    durationSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 604_800 })),
    durationHours: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Send silently (no notification) where supported. */
    silent: Type.Optional(Type.Boolean()),
    /** Poll anonymity where supported (e.g. Telegram polls default to anonymous). */
    isAnonymous: Type.Optional(Type.Boolean()),
    /** Thread id (channel-specific meaning, e.g. Telegram forum topic id). */
    threadId: Type.Optional(Type.String()),
    channel: Type.Optional(Type.String()),
    accountId: Type.Optional(Type.String()),
    idempotencyKey: NonEmptyString,
  },
  { additionalProperties: false },
);

/**
 * Session-mode overrides carried on a chat-start `agent` call so a new session
 * is born in the chosen mode (model / effort / fast / ...) without a separate
 * `sessions.patch` round-trip or a `/model` command turn. An open-but-validated
 * key/value bag: each key is applied through the same normalizers `sessions.patch`
 * uses (see applySessionsPatchToStore). Keys are model-agnostic on purpose -- a
 * model that doesn't use one (e.g. `fastMode`) simply ignores it. Add a future
 * option by adding a key here and teaching the patch applier about it.
 *
 * `model` is owner/admin-gated in the handler (same gate as the `model`/`provider`
 * params), and so are `poolId` and `poolCoversChildren`; the other keys apply for any caller.
 */
export const SessionOverridesSchema = Type.Object(
  {
    model: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    thinkingLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    fastMode: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    /** As in `sessions.patch`: `fastMode: true` counts only with it. */
    fastModeCostShown: Type.Optional(Type.Literal(true)),
    verboseLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    reasoningLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    responseUsage: Type.Optional(
      Type.Union([Type.Literal("off"), Type.Literal("tokens"), Type.Literal("full"), Type.Literal("on"), Type.Null()]),
    ),
    elevatedLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    /**
     * Skills the new chat starts with, pinned into its `loadedSkills` before the
     * first turn (sessions/start-skills.ts). Start-time only: `sessions.patch`
     * has no such key, so a running chat's skills are the agent's to load.
     */
    skills: Type.Optional(Type.Array(NonEmptyString, { minItems: 1, maxItems: 8 })),
    /**
     * Start the chat on Auto: before its first turn the decision model picks
     * its model and effort, and the pin is marked as Auto's choice
     * (agents/auto-model). Gated as `model` is, refused beside `model`, and
     * start-time only, like `skills`.
     */
    autoModel: Type.Optional(Type.Literal(true)),
    /**
     * The account pool the new chat starts on, stored on the session before its first turn resolves its route,
     * as the operator's own choice (`poolAssignedBy: "operator"`). `null` leaves the chat on its agent's, its
     * project's or the Default Pool. Applied through `sessions.patch`'s own pool rules; owner/admin only.
     */
    poolId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    /** Whether helpers started from this chat inherit `poolId` (the default); `false` keeps it to this chat. */
    poolCoversChildren: Type.Optional(Type.Boolean()),
    /**
     * Start-time-only harness selection for a new chat (`arc`, `claude`, `codex`, `antigravity`, ... or `"auto"`).
     * Refused if the agent/pool cannot honor it or if the chat has already started (no mid-chat move).
     */
    runOn: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  },
  { additionalProperties: false },
);

export type SessionOverrides = Static<typeof SessionOverridesSchema>;

export const InputSystemEntrySchema = Type.Object(
  {
    type: Type.Union(INBOUND_SYSTEM_ENTRY_TYPE_VALUES.map((value) => Type.Literal(value))),
    text: NonEmptyString,
    severity: Type.Optional(Type.Union(SYSTEM_SEVERITY_VALUES.map((value) => Type.Literal(value)))),
    rollupKey: Type.Optional(NonEmptyString),
    modelContextLimit: Type.Optional(Type.Integer({ minimum: 1 })),
    data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    idempotencyKey: NonEmptyString,
  },
  { additionalProperties: false },
);

export const AgentParamsSchema = Type.Object(
  {
    message: NonEmptyString,
    agentId: Type.Optional(NonEmptyString),
    provider: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    sessionOverrides: Type.Optional(SessionOverridesSchema),
    to: Type.Optional(Type.String()),
    replyTo: Type.Optional(Type.String()),
    sessionId: Type.Optional(Type.String()),
    sessionKey: Type.Optional(Type.String()),
    thinking: Type.Optional(Type.String()),
    deliver: Type.Optional(Type.Boolean()),
    attachments: Type.Optional(Type.Array(Type.Unknown())),
    channel: Type.Optional(Type.String()),
    replyChannel: Type.Optional(Type.String()),
    accountId: Type.Optional(Type.String()),
    replyAccountId: Type.Optional(Type.String()),
    threadId: Type.Optional(Type.String()),
    groupId: Type.Optional(Type.String()),
    groupChannel: Type.Optional(Type.String()),
    groupSpace: Type.Optional(Type.String()),
    timeout: Type.Optional(Type.Integer({ minimum: 0 })),
    bestEffortDeliver: Type.Optional(Type.Boolean()),
    lane: Type.Optional(Type.String()),
    extraSystemPrompt: Type.Optional(Type.String()),
    // Model Router "scope" for this run -- what KIND of run it is (e.g.
    // "auto-title" for the chat-title generator). Internal system callers set
    // it so routing rules can target them without overloading the agent id
    // (the passthrough agent serves many purposes). Falls back to the
    // session-key scope segment when absent.
    routingScope: Type.Optional(Type.String()),
    // The calling chat's account, for a run by need (a summarise_file chunk):
    // the need tier keeps its pick to that provider (agents/model-picks.ts).
    routingAccount: Type.Optional(
      Type.Object(
        {
          provider: NonEmptyString,
          profileId: Type.Optional(NonEmptyString),
          model: Type.Optional(NonEmptyString),
        },
        { additionalProperties: false },
      ),
    ),
    routing: Type.Optional(
      Type.Object(
        {
          surface: Type.Optional(NonEmptyString),
          voiceMode: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    internalEvents: Type.Optional(Type.Array(AgentInternalEventSchema)),
    inputSystemEntry: Type.Optional(InputSystemEntrySchema),
    inputSystemEntries: Type.Optional(Type.Array(InputSystemEntrySchema, { minItems: 1, maxItems: 64 })),
    suppressAssistantDisplay: Type.Optional(Type.Boolean()),
    // Trusted internal callers use this stable identity for crash-safe replay.
    clientMessageId: Type.Optional(NonEmptyString),
    // When the durable input queue took the message: a harness turn it starts cuts only an older turn.
    queuedAt: Type.Optional(Type.Integer({ minimum: 0 })),
    inputProvenance: Type.Optional(InputProvenanceSchema),
    teamChat: Type.Optional(TeamChatRunContextSchema),
    idempotencyKey: NonEmptyString,
    label: Type.Optional(SessionLabelString),
    /** A card press (private-repo/1p/plans/ui-cards/, seam S5): the normal parameters plus this. */
    uiResponse: Type.Optional(UiResponseSchema),
    // The page's word that the person sent this from the composer and pasted each share link in it there themselves:
    // not text the page sends for someone, nor a link something else put in the box. It proves nothing alone: the door
    // reads it only beside what it knows of the connection.
    typedInComposer: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const AgentIdentityParamsSchema = Type.Object(
  {
    agentId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const AgentIdentityResultSchema = Type.Object(
  {
    agentId: NonEmptyString,
    name: Type.Optional(NonEmptyString),
    avatar: Type.Optional(NonEmptyString),
    emoji: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const AgentWaitParamsSchema = Type.Object(
  {
    runId: NonEmptyString,
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export const WakeParamsSchema = Type.Object(
  {
    mode: Type.Union([Type.Literal("now"), Type.Literal("next-sentry")]),
    text: NonEmptyString,
  },
  { additionalProperties: false },
);
