import { Type } from "@sinclair/typebox";
import { LEGACY_GATEWAY_CLIENT_IDS } from "../../../canon/legacy-names.js";
import { ENV_SECRET_REF_ID_RE } from "../../../config/types.secrets.js";
import {
  EXEC_SECRET_REF_ID_JSON_SCHEMA_PATTERN,
  FILE_SECRET_REF_ID_PATTERN,
  SECRET_PROVIDER_ALIAS_PATTERN,
} from "../../../secrets/ref-contract.js";
import { INPUT_PROVENANCE_KIND_VALUES } from "../../../sessions/input-provenance.js";
import { MESSAGE_ORIGINS } from "../../../sessions/message-origin.js";
import { SESSION_LABEL_MAX_LENGTH } from "../../../sessions/session-label.js";
import { TEAM_CHAT_DELIVERY_MODES, TEAM_CHAT_DIRECTIONS } from "../../../sessions/team-chat.js";
import { MAX_KEPT_TURN_SCHEDULED_JOBS } from "../../../sessions/turn-scheduled-jobs.js";
import { HEADLINE_MAX_CHARS } from "../../../shared/headline.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES, type GatewayClientId } from "../client-info.js";

export const NonEmptyString = Type.String({ minLength: 1 });
export const CHAT_SEND_SESSION_KEY_MAX_LENGTH = 512;
export const ChatSendSessionKeyString = Type.String({
  minLength: 1,
  maxLength: CHAT_SEND_SESSION_KEY_MAX_LENGTH,
});
export const SessionLabelString = Type.String({
  minLength: 1,
  maxLength: SESSION_LABEL_MAX_LENGTH,
});
/**
 * Who said it, when "who" is on another instance.
 *
 * The shape's owner is `sessions/remote-author.ts`; this is the wire statement
 * of it, the way `TeamChatRecordSchema` below states the team-chat record.
 *
 * IT IS IN THE SCHEMA AND STILL NOT A CLIENT'S TO SEND. The durable
 * session-input dispatch re-enters the `agent` method in process and is
 * validated against this same schema, so a field the runtime itself must carry
 * cannot be kept out by leaving it undeclared -- doing that refused every A2A
 * message that woke a local agent, with `unexpected property 'remoteAuthor'`,
 * while the ingress that built it was green. The caller check belongs where
 * the other internal-only permissions are checked, so `server-methods/agent.ts`
 * refuses an author from any connection that is not the runtime's own
 * dispatch.
 */
const RemoteAuthorSchema = Type.Object(
  {
    // `visitor` is a stranger on an open publication's public link, where
    // nobody authenticated and the display name is this instance's own
    // constant. Its owner is `sessions/remote-author.ts`; this is the wire copy.
    kind: Type.Union([Type.Literal("human"), Type.Literal("agent"), Type.Literal("visitor"), Type.Literal("notice")]),
    displayName: NonEmptyString,
    peerId: NonEmptyString,
    avatarRef: Type.Optional(NonEmptyString),
    // The contact that wrote the row, written by this instance at ingress; a
    // row from before it existed has none and is matched as it always was.
    contactId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

/**
 * The owner of this instance, writing privately in a chat another instance
 * opened. Its owner is `sessions/remote-author.ts`; this is the wire copy, on
 * the schema for the reason `remoteAuthor` is: the same schema validates the
 * runtime's own in-process dispatch. The `agent` method refuses it from any
 * connection that is not the durable queue's.
 */
const HostedChatLocalAuthorSchema = Type.Object({ kind: Type.Literal("owner") }, { additionalProperties: false });

/**
 * The flow that wrote a turn (#770). Its owner is `sessions/remote-author.ts`;
 * this is the wire copy, on the schema because a flow's message reaches the
 * `agent` method through the durable queue's in-process dispatch, which this
 * schema validates. Attribution only: it grants nothing.
 */
const FlowInputSourceSchema = Type.Object(
  { name: NonEmptyString, runId: NonEmptyString },
  { additionalProperties: false },
);

/**
 * The maker stamps scheduled jobs carry, by job id (`sessions/turn-scheduled-jobs.ts`,
 * `ScheduledJobMakerStamp`). On the wire because the runtime's own dispatch and backend connection are validated
 * by these schemas; every method that takes it refuses it from any other caller.
 */
export const ScheduledJobMakersSchema = Type.Record(
  NonEmptyString,
  Type.Object(
    {
      writtenBy: Type.Optional(Type.Literal("operator")),
      makerSessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: CHAT_SEND_SESSION_KEY_MAX_LENGTH })),
      timer: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  { maxProperties: MAX_KEPT_TURN_SCHEDULED_JOBS },
);

export const InputProvenanceSchema = Type.Object(
  {
    kind: Type.String({ enum: [...INPUT_PROVENANCE_KIND_VALUES] }),
    originSessionId: Type.Optional(Type.String()),
    sourceSessionKey: Type.Optional(Type.String()),
    sourceChannel: Type.Optional(Type.String()),
    sourceTool: Type.Optional(Type.String()),
    continuationId: Type.Optional(Type.String()),
    remoteAuthor: Type.Optional(RemoteAuthorSchema),
    localAuthor: Type.Optional(HostedChatLocalAuthorSchema),
    flow: Type.Optional(FlowInputSourceSchema),
    // Where the message came from, set once where it entered
    // (`sessions/message-origin.ts`); a hop copies its sender's.
    origin: Type.Optional(Type.String({ enum: [...MESSAGE_ORIGINS] })),
    // The scheduled jobs it was sent on behalf of, copied as the origin is (`sessions/turn-scheduled-jobs.ts`).
    scheduledJobs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_KEPT_TURN_SCHEDULED_JOBS })),
    // And their maker stamps, which only the runtime's own connection states.
    scheduledJobMakers: Type.Optional(ScheduledJobMakersSchema),
    // The session the runtime vouches sent it to a coding harness, which only the runtime's own connection states.
    driverSessionKey: Type.Optional(Type.String({ minLength: 1 })),
    // Owner authority withheld on the sending turn; only the runtime's own connection states it.
    ownerAuthorityWithheld: Type.Optional(Type.Literal(true)),
    // The team-chat chain a harness session's report continues, so the turn it starts counts toward the loop limit
    // (`sessions/team-chat-turn-chain.ts`).
    chain: Type.Optional(
      Type.Object({ id: NonEmptyString, hop: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

const TeamChatContactSchema = Type.Object(
  { id: NonEmptyString, name: NonEmptyString },
  { additionalProperties: false },
);

export const TeamChatRecordSchema = Type.Object(
  {
    threadId: NonEmptyString,
    replyGuidance: Type.Optional(
      Type.Boolean({
        description: "Persisted policy decision for hidden reply guidance on this delivery.",
      }),
    ),
    replyId: Type.Optional(NonEmptyString),
    replyTo: Type.Optional(Type.Array(NonEmptyString, { maxItems: 50 })),
    fromAgentId: NonEmptyString,
    fromSessionKey: NonEmptyString,
    toAgentId: NonEmptyString,
    toSessionKey: Type.Optional(NonEmptyString),
    deliveryMode: Type.String({ enum: [...TEAM_CHAT_DELIVERY_MODES] }),
    direction: Type.String({ enum: [...TEAM_CHAT_DIRECTIONS] }),
    runId: Type.Optional(NonEmptyString),
    jobId: Type.Optional(NonEmptyString),
    taskId: Type.Optional(NonEmptyString),
    // The message's short human line, normalized to `HEADLINE_MAX_CHARS` by its sender's runtime (`shared/headline.ts`,
    // the one owner of the limit). The wire bound is twice it: a record is refused only when plainly unnormalized.
    headline: Type.Optional(Type.String({ minLength: 1, maxLength: HEADLINE_MAX_CHARS * 2 })),
    chain: Type.Optional(
      Type.Object(
        {
          id: NonEmptyString,
          hop: Type.Integer({ minimum: 1 }),
          // Accepted, and no longer read: a mark an older build put on a
          // chain, which a queued row may still carry when its dispatch is
          // validated against this schema. Where a message came from now
          // rides its provenance (`origin`).
          deviceDenial: Type.Optional(NonEmptyString),
        },
        { additionalProperties: false },
      ),
    ),
    // The team `teammate` start puts the new chat in, on its first message
    // (`sessions/team-chat.ts`, `TeamChatTeamPlace`). Declared for the reason
    // `remoteAuthor` is: the durable queue's in-process dispatch is validated
    // against this schema.
    team: Type.Optional(
      Type.Object(
        {
          id: NonEmptyString,
          name: NonEmptyString,
          role: Type.Optional(NonEmptyString),
        },
        { additionalProperties: false },
      ),
    ),
    // Where the sender sits, read by the runtime from the sender's own row
    // (`sessions/team-chat.ts`, `TeamChatSenderPlace`). Declared for the same
    // reason: an arc sender's every message carries it through the durable
    // queue's dispatch, which refuses a field this schema lacks.
    fromPlace: Type.Optional(
      Type.Object(
        {
          label: Type.Optional(NonEmptyString),
          role: Type.Optional(NonEmptyString),
          division: Type.Optional(NonEmptyString),
        },
        { additionalProperties: false },
      ),
    ),
    // Optional paired reply target set on `teammate(action="start", pairWith=...)`
    // (T-7425d2168ca9): routes the started worker's replies to its partner instead
    // of back up to the lead.
    replyTargetSessionKey: Type.Optional(NonEmptyString),
    replyTargetLabel: Type.Optional(NonEmptyString),
    // The trusted contact who wrote the message, or whom it is for (`sessions/team-chat.ts`, `TeamChatContact`).
    fromContact: Type.Optional(TeamChatContactSchema),
    toContact: Type.Optional(TeamChatContactSchema),
  },
  { additionalProperties: false },
);

export const TeamChatRunContextSchema = Type.Object(
  {
    record: TeamChatRecordSchema,
    captureReply: Type.Optional(Type.Boolean()),
    runId: Type.Optional(NonEmptyString),
    sessionKey: Type.Optional(NonEmptyString),
    replyRoute: Type.Optional(
      Type.Object(
        {
          deliver: Type.Boolean(),
          channel: Type.Optional(NonEmptyString),
          accountId: Type.Optional(NonEmptyString),
          to: Type.Optional(NonEmptyString),
          threadId: Type.Optional(NonEmptyString),
          groupId: Type.Optional(NonEmptyString),
          groupChannel: Type.Optional(NonEmptyString),
          groupSpace: Type.Optional(NonEmptyString),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const GatewayClientIdSchema = Type.Union([
  ...Object.values(GATEWAY_CLIENT_IDS).map((value) => Type.Literal(value)),
  // An older client connects under the id it was built with. The id stays as
  // sent (the device signature covers it); `normalizeGatewayClientId` reads
  // it as ours wherever it is compared (operator ruling 45).
  ...Object.keys(LEGACY_GATEWAY_CLIENT_IDS).map((value) => Type.Literal(value as GatewayClientId)),
]);

export const GatewayClientModeSchema = Type.Union(
  Object.values(GATEWAY_CLIENT_MODES).map((value) => Type.Literal(value)),
);

export const SecretRefSourceSchema = Type.Union([
  Type.Literal("env"),
  Type.Literal("file"),
  Type.Literal("exec"),
  Type.Literal("vault"),
]);

const SecretProviderAliasString = Type.String({
  pattern: SECRET_PROVIDER_ALIAS_PATTERN.source,
});

const EnvSecretRefSchema = Type.Object(
  {
    source: Type.Literal("env"),
    provider: SecretProviderAliasString,
    id: Type.String({ pattern: ENV_SECRET_REF_ID_RE.source }),
  },
  { additionalProperties: false },
);

const FileSecretRefSchema = Type.Object(
  {
    source: Type.Literal("file"),
    provider: SecretProviderAliasString,
    id: Type.String({ pattern: FILE_SECRET_REF_ID_PATTERN.source }),
  },
  { additionalProperties: false },
);

const ExecSecretRefSchema = Type.Object(
  {
    source: Type.Literal("exec"),
    provider: SecretProviderAliasString,
    id: Type.String({ pattern: EXEC_SECRET_REF_ID_JSON_SCHEMA_PATTERN }),
  },
  { additionalProperties: false },
);

const VaultSecretRefSchema = Type.Object(
  {
    source: Type.Literal("vault"),
    provider: Type.Literal("player-one"),
    id: Type.String({ minLength: 1, maxLength: 128 }),
  },
  { additionalProperties: false },
);

export const SecretRefSchema = Type.Union([
  EnvSecretRefSchema,
  FileSecretRefSchema,
  ExecSecretRefSchema,
  VaultSecretRefSchema,
]);

export const SecretInputSchema = Type.Union([Type.String(), SecretRefSchema]);

/**
 * A card press beside the normal text parameters of `agent` and `chat.send`
 * (private-repo/1p/plans/ui-cards/, seam S5). The runtime overrides `idempotencyKey` with
 * the request's own, so it is optional on the wire; the acceptor in
 * `ui-cards/accept.ts` does the precise checks (card, session, action, values,
 * and the pressed control's context: which row's button it was).
 */
export const UiResponseSchema = Type.Object(
  {
    uiId: NonEmptyString,
    round: Type.Integer({ minimum: 1 }),
    revision: Type.Integer({ minimum: 1 }),
    action: NonEmptyString,
    values: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    context: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    idempotencyKey: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);
