import { Type } from "@sinclair/typebox";
import { GatewayClientIdSchema, GatewayClientModeSchema, NonEmptyString } from "./primitives.js";
import { SnapshotSchema, StateVersionSchema } from "./snapshot.js";

export const TickEventSchema = Type.Object(
  {
    ts: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const ShutdownEventSchema = Type.Object(
  {
    reason: NonEmptyString,
    restartExpectedMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export const ConnectParamsSchema = Type.Object(
  {
    minProtocol: Type.Integer({ minimum: 1 }),
    maxProtocol: Type.Integer({ minimum: 1 }),
    client: Type.Object(
      {
        id: GatewayClientIdSchema,
        displayName: Type.Optional(NonEmptyString),
        version: NonEmptyString,
        platform: NonEmptyString,
        deviceFamily: Type.Optional(NonEmptyString),
        modelIdentifier: Type.Optional(NonEmptyString),
        // The machine in one phrase, `MacBook Air (Mac15,12), Apple M3, 16 GB`
        // (operator ruling 2026-09-11). A plain string rather than
        // `NonEmptyString`, deliberately: a blank or over-long phrase must cost
        // a companion the phrase and not its whole connect frame, so the value
        // is admitted here and dropped by `normalizeDeviceHardware`
        // (`gateway/device-metadata-normalization.ts`) instead.
        hardware: Type.Optional(Type.String()),
        // A hash of the machine's own hardware identifier, 64 lowercase hex
        // characters, so one physical computer that reinstalls and generates a
        // fresh keypair can still be recognized as itself. A plain string for
        // the same reason as `hardware`: the shape is checked by
        // `normalizeDeviceMachineId` (`gateway/device-metadata-normalization.ts`),
        // which drops anything else, so a companion that computes it wrongly
        // loses the hint and not its connection.
        machineId: Type.Optional(Type.String()),
        mode: GatewayClientModeSchema,
        instanceId: Type.Optional(NonEmptyString),
      },
      // Open, deliberately. The companion evolves faster than the instances it
      // connects to: Sidekick alpha.12 added `hardware`, and every instance
      // on 0.3.225 or earlier answered "invalid connect params", which the
      // Sidekick read as a bad device token and signed itself out (mai,
      // 2026-09-11 19:10 CEST). A field this gateway does not know is not a
      // reason to refuse the client that sent it; the fields it does know keep
      // their shapes. The frame's other objects stay closed.
      { additionalProperties: true },
    ),
    caps: Type.Optional(Type.Array(NonEmptyString, { default: [] })),
    commands: Type.Optional(Type.Array(NonEmptyString)),
    permissions: Type.Optional(Type.Record(NonEmptyString, Type.Boolean())),
    pathEnv: Type.Optional(Type.String()),
    role: Type.Optional(NonEmptyString),
    scopes: Type.Optional(Type.Array(NonEmptyString)),
    device: Type.Optional(
      Type.Object(
        {
          id: NonEmptyString,
          publicKey: NonEmptyString,
          signature: NonEmptyString,
          signedAt: Type.Integer({ minimum: 0 }),
          nonce: NonEmptyString,
        },
        { additionalProperties: false },
      ),
    ),
    auth: Type.Optional(
      Type.Object(
        {
          token: Type.Optional(Type.String()),
          bootstrapToken: Type.Optional(Type.String()),
          deviceToken: Type.Optional(Type.String()),
          password: Type.Optional(Type.String()),
          // An Arc app's credential (`apps/app-credential.ts`), minted for one open app by the operator's page. It
          // connects alone: no device, no other auth field, and the scopes are the credential's, not the frame's.
          appCredential: Type.Optional(Type.String()), // secret-scan-ok -- the wire field, not a value
          // An instance token from the Player One platform (`gateway/platform-token.ts`), for a device signed in
          // there. Taken only on a hosted gateway, alone, beside the device's own signature; a gateway that takes it
          // says `signIn.platformToken: true` on `/api/auth/gateway-status`.
          platformToken: Type.Optional(Type.String()), // secret-scan-ok -- the wire field, not a value
        },
        { additionalProperties: false },
      ),
    ),
    locale: Type.Optional(Type.String()),
    userAgent: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const HelloOkSchema = Type.Object(
  {
    type: Type.Literal("hello-ok"),
    protocol: Type.Integer({ minimum: 1 }),
    server: Type.Object(
      {
        version: NonEmptyString,
        connId: NonEmptyString,
        // The build behind `version`, so a client's stored profile for this
        // gateway knows which build it is talking to right now. Optional
        // because this same type is how a client reads the hello of a gateway
        // that may predate these fields.
        commit: Type.Optional(NonEmptyString),
        builtAt: Type.Optional(NonEmptyString),
      },
      { additionalProperties: false },
    ),
    features: Type.Object(
      {
        methods: Type.Array(NonEmptyString),
        events: Type.Array(NonEmptyString),
        capabilities: Type.Optional(Type.Array(NonEmptyString)),
      },
      { additionalProperties: false },
    ),
    snapshot: SnapshotSchema,
    canvasHostUrl: Type.Optional(NonEmptyString),
    auth: Type.Optional(
      Type.Object(
        {
          deviceToken: NonEmptyString,
          role: NonEmptyString,
          scopes: Type.Array(NonEmptyString),
          issuedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
    ),
    policy: Type.Object(
      {
        maxPayload: Type.Integer({ minimum: 1 }),
        maxBufferedBytes: Type.Integer({ minimum: 1 }),
        tickIntervalMs: Type.Integer({ minimum: 1 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ErrorShapeSchema = Type.Object(
  {
    code: NonEmptyString,
    message: NonEmptyString,
    details: Type.Optional(Type.Unknown()),
    retryable: Type.Optional(Type.Boolean()),
    retryAfterMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export const RequestFrameSchema = Type.Object(
  {
    type: Type.Literal("req"),
    id: NonEmptyString,
    method: NonEmptyString,
    params: Type.Optional(Type.Unknown()),
    /**
     * The project an app's host holds, stamped on each call it relays over the app's own connection (the host page
     * sets it, never the app): the gateway holds the call to it. Read for an app's connection only.
     */
    project: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const ResponseFrameSchema = Type.Object(
  {
    type: Type.Literal("res"),
    id: NonEmptyString,
    ok: Type.Boolean(),
    payload: Type.Optional(Type.Unknown()),
    error: Type.Optional(ErrorShapeSchema),
  },
  { additionalProperties: false },
);

export const EventFrameSchema = Type.Object(
  {
    type: Type.Literal("event"),
    event: NonEmptyString,
    payload: Type.Optional(Type.Unknown()),
    seq: Type.Optional(Type.Integer({ minimum: 0 })),
    stateVersion: Type.Optional(StateVersionSchema),
  },
  { additionalProperties: false },
);

// Discriminated union of all top-level frames. Using a discriminator makes
// downstream codegen (quicktype) produce tighter types instead of all-optional
// blobs.
export const GatewayFrameSchema = Type.Union([RequestFrameSchema, ResponseFrameSchema, EventFrameSchema], {
  discriminator: "type",
});
