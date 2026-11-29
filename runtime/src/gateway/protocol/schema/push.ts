import { Type } from "@sinclair/typebox";
import { PUSH_APP_IDS, PUSH_KINDS } from "../../../infra/push-apps.js";
import { NonEmptyString } from "./primitives.js";

const ApnsEnvironmentSchema = Type.String({ enum: ["sandbox", "production"] });

export const PushTestParamsSchema = Type.Object(
  {
    nodeId: NonEmptyString,
    title: Type.Optional(Type.String()),
    body: Type.Optional(Type.String()),
    environment: Type.Optional(ApnsEnvironmentSchema),
  },
  { additionalProperties: false },
);

export const PushTestResultSchema = Type.Object(
  {
    ok: Type.Boolean(),
    status: Type.Integer(),
    apnsId: Type.Optional(Type.String()),
    reason: Type.Optional(Type.String()),
    tokenSuffix: Type.String(),
    topic: Type.String(),
    environment: ApnsEnvironmentSchema,
    transport: Type.String({ enum: ["direct", "relay"] }),
  },
  { additionalProperties: false },
);

/**
 * `push.register`: a Sidekick phone app hands this instance its notification
 * token. The contract is read by apps that are not deployed with the runtime,
 * so it changes only by adding optional fields.
 */
export const PushRegisterParamsSchema = Type.Object(
  {
    token: Type.String({ minLength: 1, maxLength: 4096 }), // secret-scan-ok: a schema field, no value
    kind: Type.String({ enum: [...PUSH_KINDS] }),
    appId: Type.String({ enum: [...PUSH_APP_IDS] }),
    deviceName: Type.Optional(Type.String({ maxLength: 256 })),
    locale: Type.Optional(Type.String({ maxLength: 64 })),
    preview: Type.Optional(Type.Boolean()),
    /**
     * The token is the iPhone's PushKit VoIP token (APNs only), for incoming
     * calls (`push/incoming-call.ts`), not the phone's own: kept apart, so a
     * reply is never sent to it, and taken back by the same `push.unregister`.
     */
    voip: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const PushRegisterResultSchema = Type.Object(
  { registered: Type.Literal(true) },
  { additionalProperties: false },
);

export const PushUnregisterParamsSchema = Type.Object(
  { token: Type.String({ minLength: 1, maxLength: 4096 }) }, // secret-scan-ok: a schema field, no value
  { additionalProperties: false },
);

export const PushUnregisterResultSchema = Type.Object(
  { unregistered: Type.Boolean() },
  { additionalProperties: false },
);

/**
 * `push.declineCall`: the phone the instance rang (`push/incoming-call.ts`)
 * says the person declined, or let it ring out (`missed`). Written into the
 * chat so the agent knows; `recorded` is false for a call this instance does
 * not remember ringing.
 */
export const PushDeclineCallParamsSchema = Type.Object(
  {
    chatId: Type.String({ minLength: 1, maxLength: 512 }),
    callId: Type.String({ minLength: 1, maxLength: 128 }),
    missed: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const PushDeclineCallResultSchema = Type.Object({ recorded: Type.Boolean() }, { additionalProperties: false });

/**
 * `push.ringUser`: an operator rings the person's phones like a phone call,
 * for an agent's chat (a test ring, or a caller that is not an agent). The
 * agent's own way is the `call_user` tool; both go through `ringUser`.
 */
export const PushRingUserParamsSchema = Type.Object(
  {
    chatId: Type.String({ minLength: 1, maxLength: 512 }),
    reason: Type.String({ minLength: 1, maxLength: 500 }),
    agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false },
);

export const PushRingUserResultSchema = Type.Object(
  {
    callId: Type.String(),
    rung: Type.Integer({ minimum: 0 }),
    phones: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

/** `push.selfTest` takes nothing: the phone it tests is the calling connection's own. */
export const PushSelfTestParamsSchema = Type.Object({}, { additionalProperties: false });

export const PushSelfTestResultSchema = Type.Object(
  {
    results: Type.Array(
      Type.Object(
        {
          kind: Type.String({ enum: [...PUSH_KINDS] }),
          appId: Type.String({ enum: [...PUSH_APP_IDS] }),
          ok: Type.Boolean(),
          transport: Type.Optional(Type.String({ enum: ["direct", "relay"] })),
          status: Type.Optional(Type.Integer()),
          reason: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
