import { Type } from "@sinclair/typebox";
import {
  COMPACTION_IDLE_PERCENT_RANGE,
  COMPACTION_SUMMARY_PERCENT_RANGE,
  COMPACTION_SUMMARY_TOKENS_RANGE,
  COMPACTION_TRIGGER_PERCENT_RANGE,
} from "../../../config/compaction-settings.js";
import { TEAM_CHAT_DISPLAY_MODES } from "../../../infra/team-chat-display.js";
import { MESSAGE_ORIGINS } from "../../../sessions/message-origin.js";
import { MAX_KEPT_TURN_SCHEDULED_JOBS } from "../../../sessions/turn-scheduled-jobs.js";
import { SESSIONS_LIST_MAX_KEYS } from "../../sessions-list-paging.js";
import { NonEmptyString, ScheduledJobMakersSchema, SessionLabelString } from "./primitives.js";

export const SessionsListParamsSchema = Type.Object(
  {
    /**
     * Rows in this page. Absent means `SESSIONS_LIST_DEFAULT_LIMIT` (100), and a
     * larger value is clamped to `SESSIONS_LIST_MAX_LIMIT` (500): no call returns
     * the whole store. Follow `nextCursor` for the rest.
     */
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Skip the first N matching sessions (for pagination with `limit`). */
    skip: Type.Optional(Type.Integer({ minimum: 0 })),
    /**
     * The previous page's `nextCursor`, opaque. Resumes after that page's last
     * row in the listing's own order (most recently updated first), so sessions
     * created while a caller pages are neither repeated nor shift a page. A
     * session updated while a caller pages moves to the front and is not
     * revisited by that walk. Ignored by a `key` point query.
     */
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
    activeMinutes: Type.Optional(Type.Integer({ minimum: 1 })),
    includeGlobal: Type.Optional(Type.Boolean()),
    includeUnknown: Type.Optional(Type.Boolean()),
    /**
     * Read first 8KB of each session transcript to derive title from first user message.
     * Performs a file read per session - use `limit` to bound result set on large stores.
     */
    includeDerivedTitles: Type.Optional(Type.Boolean()),
    /**
     * Read last 16KB of each session transcript to extract most recent message preview.
     * Performs a file read per session - use `limit` to bound result set on large stores.
     */
    includeLastMessage: Type.Optional(Type.Boolean()),
    /**
     * Exactly one session, by its canonical key. A point query, not a filter:
     * it is served by a keyed lookup rather than a scan, so a caller that wants
     * one row asks for it this way instead of searching for its key (#727).
     */
    key: Type.Optional(NonEmptyString),
    /**
     * Only these sessions, by canonical key: a filter AND-ed with the others,
     * then counted and paged like them, so unlike `key` it is not a point
     * query. An empty list matches nothing. The agent tool's own-tree scope
     * names the caller's tree this way.
     */
    keys: Type.Optional(Type.Array(NonEmptyString, { maxItems: SESSIONS_LIST_MAX_KEYS })),
    label: Type.Optional(SessionLabelString),
    spawnedBy: Type.Optional(NonEmptyString),
    agentId: Type.Optional(NonEmptyString),
    search: Type.Optional(Type.String()),
    /** Treat `search` as a case-insensitive JS regular expression instead of a substring. */
    regex: Type.Optional(Type.Boolean()),
    /** Keep only sessions whose updatedAt is >= this epoch-ms timestamp. */
    updatedAfter: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Keep only sessions whose updatedAt is <= this epoch-ms timestamp. */
    updatedBefore: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export const SessionsActiveParamsSchema = Type.Object({}, { additionalProperties: false });

/** Pause/resume background turn dispatch (#223). Interactive always runs. */
export const QueuePauseParamsSchema = Type.Object(
  {
    paused: Type.Boolean(),
    reason: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: false },
);

export const SessionsPreviewParamsSchema = Type.Object(
  {
    keys: Type.Array(NonEmptyString, { minItems: 1 }),
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
    maxChars: Type.Optional(Type.Integer({ minimum: 20 })),
  },
  { additionalProperties: false },
);

export const SessionsResolveParamsSchema = Type.Object(
  {
    key: Type.Optional(NonEmptyString),
    sessionId: Type.Optional(NonEmptyString),
    label: Type.Optional(SessionLabelString),
    agentId: Type.Optional(NonEmptyString),
    spawnedBy: Type.Optional(NonEmptyString),
    includeGlobal: Type.Optional(Type.Boolean()),
    includeUnknown: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const SessionsCreateParamsSchema = Type.Object(
  {
    key: Type.Optional(NonEmptyString),
    agentId: Type.Optional(NonEmptyString),
    label: Type.Optional(SessionLabelString),
    model: Type.Optional(NonEmptyString),
    parentSessionKey: Type.Optional(NonEmptyString),
    failIfExists: Type.Optional(Type.Boolean()),
    task: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
    /** Files the new chat under this project before its first message. */
    projectId: Type.Optional(NonEmptyString),
    /**
     * The new chat runs on Arc itself, recorded on its row as its `sessionTarget`: how a harness agent's chat on Arc is
     * made. Only the runtime's own connection states it, and only for a new chat.
     */
    nativeTarget: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

export const SessionsSendParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    message: Type.String(),
    thinking: Type.Optional(Type.String()),
    attachments: Type.Optional(Type.Array(Type.Unknown())),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
    idempotencyKey: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const SessionsMessagesSubscribeParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    /**
     * The caller is a window that shows one item of the chat, a card or a to-do list, and not the chat. It gets the
     * chat's messages like any subscriber and does not count as someone looking at the chat, so a reply still alerts.
     */
    itemWindow: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const SessionsMessagesOpenParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  },
  { additionalProperties: false },
);

export const SessionsMessagesUnsubscribeParamsSchema = Type.Object(
  {
    key: NonEmptyString,
  },
  { additionalProperties: false },
);

export const SessionsAbortParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    runId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

const integerIn = (range: { min: number; max: number }) => Type.Integer({ minimum: range.min, maximum: range.max });

/**
 * A change to a session's compaction settings, in their one shape
 * (config/compaction-settings.ts, whose ranges these are). A field it names is
 * set, a field set to null goes back to the default, and the rest are left.
 * Only type and range are checked: a combination that cannot work is clamped
 * where it is used, never refused.
 */
export const CompactionSettingsPatchSchema = Type.Object(
  {
    trigger: Type.Optional(
      Type.Union([
        Type.Literal("full"),
        Type.Object({ percent: integerIn(COMPACTION_TRIGGER_PERCENT_RANGE) }, { additionalProperties: false }),
        Type.Null(),
      ]),
    ),
    summary: Type.Optional(
      Type.Union([
        Type.Object({ tokens: integerIn(COMPACTION_SUMMARY_TOKENS_RANGE) }, { additionalProperties: false }), // secret-scan-ok -- token count
        Type.Object({ percent: integerIn(COMPACTION_SUMMARY_PERCENT_RANGE) }, { additionalProperties: false }),
        Type.Null(),
      ]),
    ),
    idle: Type.Optional(
      Type.Union([
        Type.Object(
          {
            enabled: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
            percent: Type.Optional(Type.Union([integerIn(COMPACTION_IDLE_PERCENT_RANGE), Type.Null()])),
          },
          { additionalProperties: false },
        ),
        Type.Null(),
      ]),
    ),
  },
  { additionalProperties: false },
);

export const SessionsPatchParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    /**
     * Create only: the patch is refused when the key already has a row,
     * checked by the applier under the store lock. A spawn sends it on the
     * patch that makes its child, so a key that names an existing session
     * never patches, adopts or later deletes that session.
     */
    failIfExists: Type.Optional(Type.Boolean()),
    label: Type.Optional(Type.Union([SessionLabelString, Type.Null()])),
    /**
     * One sentence saying what this chat is for, from the agent that spawned
     * it. Trimmed to a sentence by the applier rather than refused there; the
     * ceiling here only keeps a runaway payload off the store.
     */
    description: Type.Optional(Type.Union([Type.String({ maxLength: 4000 }), Type.Null()])),
    thinkingLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    rejectUnsupportedThinkingLevel: Type.Optional(Type.Boolean()),
    fastMode: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    /** The sender showed what fast mode costs. `fastMode: true` counts only with it. */
    fastModeCostShown: Type.Optional(Type.Literal(true)),
    verboseLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    reasoningLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    responseUsage: Type.Optional(
      Type.Union([
        Type.Literal("off"),
        Type.Literal("tokens"),
        Type.Literal("full"),
        // Backward compat with older clients/stores.
        Type.Literal("on"),
        Type.Null(),
      ]),
    ),
    elevatedLevel: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    execHost: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    execSecurity: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    execAsk: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    execNode: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    model: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    /**
     * Set by a caller patching a session on the agent's behalf rather than the
     * operator's, so the announced change can say who asked. Only the agent's
     * own `models` tool sends it; every operator surface omits it and reads as
     * before (old tracker #331).
     */
    initiatedBy: Type.Optional(Type.Literal("agent")),
    /**
     * Beside a `model@account` on a spawned helper chat: the account was inherited from the spawn, so the row
     * stores it as a user pin labeled `authProfileOverrideSpawned` (`config/sessions/account-pin-source.ts`). A
     * label only. Only the runtime's own connection states it, and only a row with `spawnedBy` takes it.
     */
    accountPinSource: Type.Optional(Type.Literal("spawn")),
    /**
     * Start the chat on Auto: its next turn asks the decision model for its
     * model and effort before it runs, and pins the answer (agents/auto-model).
     * Not beside a `model` or `thinkingLevel`, not on a pinned chat, and
     * refused while no decision model can answer. The spawns start their chats
     * on Auto through this.
     */
    autoModel: Type.Optional(Type.Literal(true)),
    /** Explicit or inherited account pool binding for this session/task (D-1203). */
    poolId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    poolAssignedBy: Type.Optional(
      Type.Union([Type.Literal("operator"), Type.Literal("agent"), Type.Literal("inherited"), Type.Null()]),
    ),
    poolCoversChildren: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    spawnedBy: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    /** Append a child session key to this session's forward children index. */
    appendChildSessionKey: Type.Optional(NonEmptyString),
    spawnedWorkspaceDir: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    /**
     * A helper chat's origin: where the turn that started it came from
     * (`sessions/message-origin.ts`). Set with its parentage; immutable.
     */
    messageOrigin: Type.Optional(Type.Union([Type.String({ enum: [...MESSAGE_ORIGINS] }), Type.Null()])),
    /**
     * The scheduled jobs the turn that started a helper chat descends from
     * (`sessions/turn-scheduled-jobs.ts`). Set with its parentage; immutable.
     */
    scheduledJobs: Type.Optional(Type.Array(NonEmptyString, { maxItems: MAX_KEPT_TURN_SCHEDULED_JOBS })),
    /** And their maker stamps, set with them; only the runtime's own connection states them. */
    scheduledJobMakers: Type.Optional(ScheduledJobMakersSchema),
    spawnDepth: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
    rootSessionKey: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    subagentRole: Type.Optional(Type.Union([Type.Literal("orchestrator"), Type.Literal("leaf"), Type.Null()])),
    subagentControlScope: Type.Optional(Type.Union([Type.Literal("children"), Type.Literal("none"), Type.Null()])),
    subagentRoutingScope: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    sendPolicy: Type.Optional(Type.Union([Type.Literal("allow"), Type.Literal("deny"), Type.Null()])),
    groupActivation: Type.Optional(Type.Union([Type.Literal("mention"), Type.Literal("always"), Type.Null()])),
    /**
     * Switch the provider-copy capture on or off for this one session. `null`
     * clears it. The capture writes every model request's message array under
     * the agent's state directory, read back through `sessions.modelCopy.*`.
     */
    captureModelCopy: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    /**
     * This session's compaction settings: when it compacts, how large the
     * summary is, and whether it compacts while idle. `null` clears them all,
     * so every field takes the configuration's default again.
     */
    compaction: Type.Optional(Type.Union([CompactionSettingsPatchSchema, Type.Null()])),
    /**
     * How this chat alone draws its messages between agents (show, compact or
     * hide), over the operator's value for every chat. `null` clears it, so the
     * chat follows that value again.
     */
    teamChatDisplay: Type.Optional(Type.Union([Type.String({ enum: [...TEAM_CHAT_DISPLAY_MODES] }), Type.Null()])),
  },
  { additionalProperties: false },
);

export const SessionsResetParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    reason: Type.Optional(Type.Union([Type.Literal("new"), Type.Literal("reset")])),
    /** The operator has read that the chat's settings can't be read and go back to their defaults. */
    replaceDamagedSettings: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

// old tracker #66 -- atomic recovery primitive. Repoints an
// existing sessionKey at a different sessionId (typically restoring an archived
// JSONL after a botched reset or reconnecting a session whose transcript was
// moved). Also clears `sessionFile` so the derived path takes over, and
// invalidates the in-process binding cache so the next read picks up the new
// pointer without a runtime restart.
export const SessionsRepointParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    /** Target JSONL filename UUID (without the .jsonl extension). */
    sessionId: NonEmptyString,
    /**
     * Skip the on-disk existence check for the target JSONL. Use when you've
     * just renamed an archive into place and the FS may race the call.
     */
    skipExistenceCheck: Type.Optional(Type.Boolean()),
    /**
     * Create the sessions.json entry when no entry exists for this sessionKey
     * (orphan recovery, old tracker #66). Without this flag the call refuses;
     * with it, a fresh minimal entry is created pointing at the target
     * sessionId. Combine with skipExistenceCheck only when the JSONL is being
     * adopted from an immediate rename.
     */
    create: Type.Optional(Type.Boolean()),
    /** Restore the newest matching .deleted.* archive before repointing. */
    restoreDeletedArchive: Type.Optional(Type.Boolean()),
    /** Reapply the child-side subagent parent link when restoring a deleted entry. */
    spawnedBy: Type.Optional(NonEmptyString),
    /** Reapply the dashboard/thread parent link when restoring a deleted entry. */
    parentSessionKey: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

// old tracker #66 -- clear the in-process binding cache without
// restarting the runtime. SIGUSR1 doesn't do this; only a full process restart
// (which drops every WebSocket) does today. Companion to `sessions.repoint`
// but also useful standalone after manual sessions.json edits.
export const SessionsReloadParamsSchema = Type.Object({}, { additionalProperties: false });

// old tracker #66 -- inspect the binding cache so operators can
// see if it's filling up or under-performing without grepping logs. Returns
// size + maxSize, hits/misses/evictions, hit rate.
export const SessionsCacheStatusParamsSchema = Type.Object({}, { additionalProperties: false });

// The provider-copy capture (`sessions/model-copy-capture.ts`): what the model
// was actually handed for one session, switched on by
// `sessions.patch { captureModelCopy: true }` and read back here, so a reading
// lane never needs the filesystem and no restart is ever involved.
export const SessionsModelCopyListParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
);

export const SessionsModelCopyReadParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    /** A file name from `sessions.modelCopy.list`. Never a path. */
    file: NonEmptyString,
  },
  { additionalProperties: false },
);

// The scriptable fixture's own recording (`agents/test-harness/captures.ts`):
// every provider request `player-one-test-harness` served for one session, projected
// and redacted exactly as the model copy above is. Same shape, same admin gate,
// same bound -- the difference is that the harness records what it RECEIVED,
// with no capture flag to switch on first.
export const SessionsHarnessRequestsListParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
);

export const SessionsHarnessRequestsReadParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    /** A request id from `sessions.harnessRequests.list`. */
    id: NonEmptyString,
  },
  { additionalProperties: false },
);

export const SessionGroupGetParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    /** Keep the linked chats in the Trash, which the live tree leaves out. */
    includeTrashed: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const SessionsDeleteParamsSchema = Type.Object(
  {
    key: NonEmptyString,
    deleteTranscript: Type.Optional(Type.Boolean()),
    purgeTranscript: Type.Optional(Type.Boolean()),
    sessionId: Type.Optional(NonEmptyString),
    /** Require an immutable typed Trash snapshot for this permanent deletion. */
    trashEntityType: Type.Optional(Type.Literal("chat")),
    /** Purge only the captured Trash generation while preserving a different current generation. */
    forceTrashGeneration: Type.Optional(Type.Boolean()),
    /**
     * Explicit bypass for server-authorised ephemeral cleanup or a caller that
     * has already proved the transcript absent. Ordinary chat deletion uses Trash.
     */
    internalDeleteKind: Type.Optional(Type.Union([Type.Literal("ephemeral"), Type.Literal("stale_absent")])),
    /** Parent key retained by typed Trash, used to remove stale child backlinks on purge retry. */
    parentKey: Type.Optional(NonEmptyString),
    // Internal control: when false, still unbind thread bindings but skip hook emission.
    emitLifecycleHooks: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const SessionsUsageParamsSchema = Type.Object(
  {
    /** Specific session key to analyze; if omitted returns all sessions. */
    key: Type.Optional(NonEmptyString),
    /** Start date for range filter (YYYY-MM-DD). */
    startDate: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
    /** End date for range filter (YYYY-MM-DD). */
    endDate: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" })),
    /** How start/end dates should be interpreted. Defaults to UTC when omitted. */
    mode: Type.Optional(Type.Union([Type.Literal("utc"), Type.Literal("gateway"), Type.Literal("specific")])),
    /** UTC offset to use when mode is `specific` (for example, UTC-4 or UTC+5:30). */
    utcOffset: Type.Optional(Type.String({ pattern: "^UTC[+-]\\d{1,2}(?::[0-5]\\d)?$" })),
    /** Maximum sessions to return (default 50). */
    limit: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Include context weight breakdown (systemPromptReport). */
    includeContextWeight: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
