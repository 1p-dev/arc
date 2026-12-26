import { Type } from "@sinclair/typebox";
import { PERMISSION_MODES } from "../../../canon/exec-permission-modes.js";
import { NonEmptyString } from "./primitives.js";

export const ExecApprovalsAllowlistEntrySchema = Type.Object(
  {
    id: Type.Optional(NonEmptyString),
    pattern: Type.String(),
    lastUsedAt: Type.Optional(Type.Integer({ minimum: 0 })),
    // Retired 2026-09-08: nothing writes `lastUsedCommand` any more, and the
    // store drops it from every entry on the next write. It stays accepted
    // here, and only here, because a client round-trips the file it read: an
    // `1p approvals allowlist add` against an instance whose file was
    // written by an older build posts that field straight back, and this
    // object refuses anything it does not name. The save is what cleans it.
    lastUsedCommand: Type.Optional(Type.String()),
    lastResolvedPath: Type.Optional(Type.String()),
    // Blocked on the agent's Permissions tab: the program never runs.
    blocked: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const ExecApprovalsPolicyFields = {
  security: Type.Optional(Type.String()),
  ask: Type.Optional(Type.String()),
  askFallback: Type.Optional(Type.String()),
  autoAllowSkills: Type.Optional(Type.Boolean()),
  // The permission mode: the site default under `defaults`, an agent's own
  // under `agents.<id>` (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md).
  mode: Type.Optional(Type.Union(PERMISSION_MODES.map((mode) => Type.Literal(mode)))),
};

export const ExecApprovalsDefaultsSchema = Type.Object(ExecApprovalsPolicyFields, {
  additionalProperties: false,
});

export const ExecApprovalsAgentSchema = Type.Object(
  {
    ...ExecApprovalsPolicyFields,
    allowlist: Type.Optional(Type.Array(ExecApprovalsAllowlistEntrySchema)),
  },
  { additionalProperties: false },
);

export const ExecApprovalsFileSchema = Type.Object(
  {
    version: Type.Literal(1),
    socket: Type.Optional(
      Type.Object(
        {
          path: Type.Optional(Type.String()),
          token: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
    defaults: Type.Optional(ExecApprovalsDefaultsSchema),
    agents: Type.Optional(Type.Record(Type.String(), ExecApprovalsAgentSchema)),
  },
  { additionalProperties: false },
);

export const ExecApprovalsSnapshotSchema = Type.Object(
  {
    path: NonEmptyString,
    exists: Type.Boolean(),
    hash: NonEmptyString,
    file: ExecApprovalsFileSchema,
  },
  { additionalProperties: false },
);

export const ExecApprovalsGetParamsSchema = Type.Object({}, { additionalProperties: false });

export const ExecApprovalsSetParamsSchema = Type.Object(
  {
    file: ExecApprovalsFileSchema,
    baseHash: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const ExecApprovalsNodeGetParamsSchema = Type.Object(
  {
    nodeId: NonEmptyString,
  },
  { additionalProperties: false },
);

export const ExecApprovalsNodeSetParamsSchema = Type.Object(
  {
    nodeId: NonEmptyString,
    file: ExecApprovalsFileSchema,
    baseHash: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const ExecApprovalRequestParamsSchema = Type.Object(
  {
    id: Type.Optional(NonEmptyString),
    command: Type.Optional(NonEmptyString),
    commandArgv: Type.Optional(Type.Array(Type.String())),
    systemRunPlan: Type.Optional(
      Type.Object(
        {
          argv: Type.Array(Type.String()),
          cwd: Type.Union([Type.String(), Type.Null()]),
          commandText: Type.String(),
          commandPreview: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          agentId: Type.Union([Type.String(), Type.Null()]),
          sessionKey: Type.Union([Type.String(), Type.Null()]),
          mutableFileOperand: Type.Optional(
            Type.Union([
              Type.Object(
                {
                  argvIndex: Type.Integer({ minimum: 0 }),
                  path: Type.String(),
                  sha256: Type.String(),
                },
                { additionalProperties: false },
              ),
              Type.Null(),
            ]),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    env: Type.Optional(Type.Record(NonEmptyString, Type.String())),
    cwd: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    nodeId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
    host: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    security: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    ask: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    agentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    resolvedPath: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    alwaysAllowPersists: Type.Optional(Type.Boolean()),
    sessionKey: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    turnSourceChannel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    turnSourceTo: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    turnSourceAccountId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    turnSourceThreadId: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Null()])),
    turnSourceOwner: Type.Optional(Type.Boolean()),
    // The chat the card is raised in when it is not the run's own: the
    // operator's chat that started a teammate (agents/exec-approval-lead.ts).
    askSessionKey: Type.Optional(NonEmptyString),
    // What the approval card asks (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md):
    // the programs not allowed yet, whether it is a recursive forced delete, and
    // the agent's permission mode, which the card's link draws.
    programs: Type.Optional(Type.Array(Type.String())),
    recursiveForceDelete: Type.Optional(Type.Boolean()),
    permissionMode: Type.Optional(Type.String()),
    // A take-on card (agents/tools/policy/take-on-card.ts): the card shows the
    // whole command open, and its approve stays off until it has been seen.
    openCommand: Type.Optional(Type.Boolean()),
    // A take-on card that only the operator may approve directly in Arc, never through an app.
    operatorOnly: Type.Optional(Type.Boolean()),
    // What a take-on card that asks to use a provider's limit reset draws beside its sentence.
    limitReset: Type.Optional(
      Type.Object(
        {
          provider: NonEmptyString,
          account: NonEmptyString,
          plan: Type.Optional(Type.String()),
          reset: Type.Optional(Type.String()),
          left: Type.Integer({ minimum: 1 }),
          count: Type.Integer({ minimum: 1 }),
          behindRouter: Type.Boolean(),
          windows: Type.Array(
            Type.Object(
              {
                label: Type.String(),
                usedPercent: Type.Number(),
                resetAt: Type.Optional(Type.Number()),
                accountWide: Type.Optional(Type.Literal(false)),
                blocked: Type.Optional(Type.Literal(true)),
              },
              { additionalProperties: false },
            ),
          ),
          expiresAt: Type.Optional(Type.Number()),
          reason: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
    // What a take-on card that asks to turn a provider or account back on draws in place of its sentence.
    turnOn: Type.Optional(
      Type.Object(
        {
          target: Type.Union([Type.Literal("provider"), Type.Literal("account"), Type.Literal("both")]),
          provider: NonEmptyString,
          providerName: NonEmptyString,
          account: NonEmptyString,
          saved: Type.Union([Type.Literal("key"), Type.Literal("sign_in")]),
          body: NonEmptyString,
          bills: Type.Array(
            Type.Object({ account: NonEmptyString, how: NonEmptyString }, { additionalProperties: false }),
          ),
        },
        { additionalProperties: false },
      ),
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
    twoPhase: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const ExecApprovalResolveParamsSchema = Type.Object(
  {
    id: NonEmptyString,
    decision: NonEmptyString,
    // The answer was typed in a chat by an app: it is held to what an app may answer. Only ever narrows.
    viaApp: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
