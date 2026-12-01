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
 * `liveActivity` on `push.register`: the token is not the phone's own but a
 * Live Activity's (APNs only). With `chatId` it is the token of the activity
 * that shows the run in that chat; without, the phone's push-to-start token.
 * `accountId` is the app's own name for the account, handed back in the
 * attributes of an activity the instance starts.
 */
export const PushLiveActivitySchema = Type.Object(
  {
    chatId: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    accountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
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
    liveActivity: Type.Optional(PushLiveActivitySchema),
    /**
     * The phone's device on the platform (the `device_id` of its platform
     * token), for a phone signed in through the platform. A relayed send names
     * it so the platform's relay refuses a device it ended.
     */
    platformDeviceId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: "^[\\x21-\\x7e]+$" })),
  },
  { additionalProperties: false },
);

/**
 * `refKey` is the key a notification's `chatRef` is a digest under: 32 bytes,
 * base64url. A notification never carries the chat's session key; the phone
 * matches `chatRef` against HMAC-SHA256(refKey, sessionKey), base64url, first
 * 22 characters, for the chats it knows. Optional in the schema only because
 * an older instance answers without it.
 */
export const PushRegisterResultSchema = Type.Object(
  { registered: Type.Literal(true), refKey: Type.Optional(Type.String({ minLength: 43, maxLength: 43 })) },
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
