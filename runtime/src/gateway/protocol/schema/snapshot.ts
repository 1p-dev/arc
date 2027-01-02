import { Type } from "@sinclair/typebox";
import { NonEmptyString } from "./primitives.js";

export const PresenceEntrySchema = Type.Object(
  {
    host: Type.Optional(NonEmptyString),
    ip: Type.Optional(NonEmptyString),
    version: Type.Optional(NonEmptyString),
    platform: Type.Optional(NonEmptyString),
    deviceFamily: Type.Optional(NonEmptyString),
    modelIdentifier: Type.Optional(NonEmptyString),
    mode: Type.Optional(NonEmptyString),
    lastInputSeconds: Type.Optional(Type.Integer({ minimum: 0 })),
    reason: Type.Optional(NonEmptyString),
    tags: Type.Optional(Type.Array(NonEmptyString)),
    text: Type.Optional(Type.String()),
    ts: Type.Integer({ minimum: 0 }),
    deviceId: Type.Optional(NonEmptyString),
    roles: Type.Optional(Type.Array(NonEmptyString)),
    scopes: Type.Optional(Type.Array(NonEmptyString)),
    instanceId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const HealthSnapshotSchema = Type.Any();

export const SessionDefaultsSchema = Type.Object(
  {
    defaultAgentId: NonEmptyString,
    mainKey: NonEmptyString,
    mainSessionKey: NonEmptyString,
    scope: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const StateVersionSchema = Type.Object(
  {
    presence: Type.Integer({ minimum: 0 }),
    health: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const OnboardingSnapshotSchema = Type.Object(
  {
    hasCredentials: Type.Boolean(), // secret-scan-ok: boolean readiness flag
    onboarded: Type.Boolean(),
    canRestoreBeforeAccount: Type.Optional(Type.Boolean()),
    pendingRestoreImportId: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);

export const SnapshotSchema = Type.Object(
  {
    presence: Type.Array(PresenceEntrySchema),
    health: HealthSnapshotSchema,
    stateVersion: StateVersionSchema,
    uptimeMs: Type.Integer({ minimum: 0 }),
    // UTC ms the runtime process started. Constant across every hello from one
    // boot (unlike uptimeMs, which is recomputed per snapshot), so clients can
    // compare it across reconnects to tell a real runtime restart from a
    // transient socket drop. Optional for older peers that predate the field.
    bootedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
    configPath: Type.Optional(NonEmptyString),
    stateDir: Type.Optional(NonEmptyString),
    sessionDefaults: Type.Optional(SessionDefaultsSchema),
    authMode: Type.Optional(
      Type.Union([
        Type.Literal("none"),
        Type.Literal("token"),
        Type.Literal("password"),
        Type.Literal("trusted-proxy"),
      ]),
    ),
    updateAvailable: Type.Optional(
      Type.Object({
        currentVersion: NonEmptyString,
        latestVersion: NonEmptyString,
        channel: NonEmptyString,
      }),
    ),
    // Onboarding gate readiness for authorized operator connects (role=operator
    // with write scope; omitted for nodes, sandboxed apps and local-runtime
    // capability sockets). Lets the UI open OnboardingGate and BootstrapGate
    // directly from hello-ok without serializing onboard.status -> onboarding.status.
    onboarding: Type.Optional(OnboardingSnapshotSchema),
    starRequestEligible: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
