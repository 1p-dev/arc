/**
 * The `shares.*` params, as TypeBox schemas checked once at the gateway
 * boundary (`rpc.ts`): a frame that does not match is an `INVALID_REQUEST`
 * error, never a refusal. Bounds are generous for a person and small for a
 * flood.
 */

import { Type } from "@sinclair/typebox";

const ShareId = Type.String({ minLength: 1, maxLength: 64 });
const SessionKeyParam = Type.String({ minLength: 1, maxLength: 512 });
const Tabs = Type.Array(Type.Object({ tabId: Type.String({ minLength: 1, maxLength: 64 }) }), { maxItems: 200 });
const OperatorLabel = Type.Union([Type.Literal("name"), Type.Literal("operator")]);
/** A read-only copy's link segment: 43 base64url characters. */
const CopyLinkSegment = Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" });
const ReadonlyAccess = Type.Union([Type.Literal("anyone"), Type.Literal("signed_in")]);
/** A read-only copy's picked files, or null for the chat's own file tabs. */
const ReadonlyFiles = Type.Union([
  Type.Array(
    Type.Object(
      {
        workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
        path: Type.String({ minLength: 1, maxLength: 1024 }),
      },
      { additionalProperties: false },
    ),
    { maxItems: 50 },
  ),
  Type.Null(),
]);
const ExpiresInDays = Type.Union([Type.Number({ exclusiveMinimum: 0, maximum: 3650 }), Type.Null()]);

export const SHARES_RPC_PARAMS = {
  list: Type.Object({ sessionKey: Type.Optional(SessionKeyParam) }),
  get: Type.Object({ shareId: ShareId }),
  create: Type.Object({
    // Required for `files` and `chat`, which are made in a chat; the `agent` kind names a publication instead.
    sessionKey: Type.Optional(SessionKeyParam),
    kind: Type.Optional(
      Type.Union([Type.Literal("files"), Type.Literal("agent"), Type.Literal("chat"), Type.Literal("readonly")]),
    ),
    name: Type.Optional(Type.String({ maxLength: 200 })),
    documents: Type.Optional(Tabs),
    expiresInDays: Type.Optional(ExpiresInDays),
    // The `chat` kind (fold): how many joins the invite admits, or null for no limit within its expiry.
    maxUses: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    // The `agent` kind (fold): the publication or its local agent, and the link's terms, read by its normaliser.
    publicationId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    terms: Type.Optional(Type.Unknown()),
    // The `readonly` kind: a read-only copy of the chat, with its tool steps' details or not, and how the operator is named.
    includeToolDetails: Type.Optional(Type.Boolean()),
    operatorLabel: Type.Optional(OperatorLabel),
    live: Type.Optional(Type.Boolean()),
    access: Type.Optional(ReadonlyAccess),
    includeFiles: Type.Optional(Type.Boolean()),
    files: Type.Optional(ReadonlyFiles),
  }),
  update: Type.Union([
    Type.Object(
      {
        shareId: ShareId,
        documents: Type.Optional(
          Type.Array(
            Type.Object({
              filename: Type.String({ minLength: 1 }),
              state: Type.Union([Type.Literal("on"), Type.Literal("off")]),
            }),
            { maxItems: 200 },
          ),
        ),
        addTabs: Type.Optional(Tabs),
        expiresInDays: Type.Optional(ExpiresInDays),
        name: Type.Optional(Type.String({ maxLength: 200 })),
        showPresence: Type.Optional(Type.Boolean()),
        agent: Type.Optional(Type.Unknown()),
        // A read-only copy's "Update copy": a new snapshot, with these settings when given.
        readonly: Type.Optional(
          Type.Object(
            {
              includeToolDetails: Type.Optional(Type.Boolean()),
              operatorLabel: Type.Optional(OperatorLabel),
              live: Type.Optional(Type.Boolean()),
              access: Type.Optional(ReadonlyAccess),
              includeFiles: Type.Optional(Type.Boolean()),
              files: Type.Optional(ReadonlyFiles),
            },
            { additionalProperties: false },
          ),
        ),
      },
      // Closed, both arms (code review AG-1): an open object let a frame
      // carrying shareId and a string dailyWakeLimit match this arm and reach
      // the chat arm's branch with no check on the limit.
      { additionalProperties: false },
    ),
    Type.Object(
      {
        sessionKey: SessionKeyParam,
        dailyWakeLimit: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
      },
      { additionalProperties: false },
    ),
  ]),
  shareOnly: Type.Object({ shareId: ShareId }),
  remove: Type.Object({ shareId: ShareId, participantId: Type.String({ minLength: 1, maxLength: 64 }) }),
  requestsList: Type.Object({ shareId: Type.Optional(ShareId), sessionKey: Type.Optional(SessionKeyParam) }),
  requestsAnswer: Type.Object({
    requestId: Type.String({ minLength: 1, maxLength: 64 }),
    answer: Type.Union([Type.Literal("approve"), Type.Literal("refuse")]),
  }),
  join: Type.Object({
    link: Type.String({ minLength: 1, maxLength: 2048 }),
    agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    sessionKey: Type.Optional(SessionKeyParam),
    claimedSender: Type.Optional(Type.String({ maxLength: 120 })),
  }),
  always: Type.Object({
    sessionKey: SessionKeyParam,
    shareId: ShareId,
    senderKey: Type.String({ minLength: 1, maxLength: 512 }),
    on: Type.Boolean(),
  }),
  send: Type.Object({
    sessionKey: SessionKeyParam,
    shareId: ShareId,
    filename: Type.String({ minLength: 1, maxLength: 1024 }),
    note: Type.Optional(Type.String()),
    to: Type.Union([Type.Literal("all"), Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 50 })]),
  }),
  wake: Type.Object({ sessionKey: SessionKeyParam }),
  sendsList: Type.Object({ sessionKey: SessionKeyParam, shareId: ShareId, filename: Type.Optional(Type.String()) }),
  readonlyFiles: Type.Object({ sessionKey: SessionKeyParam }),
  readonlySignin: Type.Object({ token: CopyLinkSegment }), // secret-scan-ok: a shape, not a value
} as const;
