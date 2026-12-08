import { describe, expect, it, vi } from "vitest";
import { READ_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import type { PlatformTokenClaims, PlatformTokenVerdict } from "../../platform-token.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../../protocol/client-info.js";
import type { ConnectParams } from "../../protocol/index.js";
import type { GatewayRole } from "../../role-policy.js";
import { buildSoftwareConnectParams, resolvePlatformTokenConnect } from "./platform-token-connect.js";

/**
 * What the handshake makes of `auth.platformToken` (contract v1, section 3): only a hosted gateway takes one, alone,
 * from a signed device, inside its role's profile, only for a platform device this instance has not revoked and whose
 * record no other key holds, and refused tokens count against the address.
 */

const CLAIMS: PlatformTokenClaims = {
  subject: "person-1",
  deviceId: "device-1",
  appRole: "user",
  email: "sam@example.com",
  name: "Sam",
  expiresAtMs: 1_800_000_300_000,
};
const OPERATOR_SCOPES = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];

const ARC_DEVICE = "arc-key-a";

function resolve(overrides: {
  auth?: Record<string, string>;
  hasDevice?: boolean;
  role?: GatewayRole;
  scopes?: string[];
  hosted?: boolean;
  verdict?: PlatformTokenVerdict;
  revoked?: boolean;
  /** The Arc device id of the record that holds the platform device, if any. */
  heldBy?: string | null;
  limited?: boolean;
}) {
  const verify = vi.fn(async () => overrides.verdict ?? ({ ok: true, claims: CLAIMS } as const));
  const isRevoked = vi.fn(async () => overrides.revoked ?? false);
  const platformDeviceRecord = vi.fn(async () => overrides.heldBy ?? null);
  const rateLimit = {
    check: vi.fn(() => ({ allowed: !overrides.limited, retryAfterMs: overrides.limited ? 60_000 : 0 })),
    recordFailure: vi.fn(),
    reset: vi.fn(),
  };
  const result = resolvePlatformTokenConnect({
    auth: overrides.auth ?? { platformToken: "instance-token" }, // secret-scan-ok: inert fixture
    deviceId: overrides.hasDevice === false ? undefined : ARC_DEVICE,
    role: overrides.role ?? "operator",
    scopes: overrides.scopes ?? OPERATOR_SCOPES,
    verifier: overrides.hosted === false ? undefined : { verifyPlatformToken: verify },
    isPlatformDeviceRevoked: isRevoked,
    platformDeviceRecord,
    rateLimit,
  });
  return { result, verify, isRevoked, platformDeviceRecord, rateLimit };
}

describe("a connect frame with an instance token", () => {
  it("is nothing to do with this module when it carries none", async () => {
    const { result, verify } = resolve({ auth: { deviceToken: "device-token" } }); // secret-scan-ok: inert fixture
    expect(await result).toEqual({ kind: "none" });
    expect(verify).not.toHaveBeenCalled();
  });

  it("is refused outright on a self-hosted gateway, which has nothing to check it with", async () => {
    expect(await resolve({ hosted: false }).result).toEqual({ kind: "refused", reason: "not-hosted" });
  });

  it.each(["token", "password", "bootstrapToken", "deviceToken", "appCredential"])(
    "is refused beside a %s, never tried as either",
    async (field) => {
      const { result, verify } = resolve({ auth: { platformToken: "instance-token", [field]: "x" } }); // secret-scan-ok: inert fixture
      expect(await result).toEqual({ kind: "refused", reason: "not-alone" });
      expect(verify).not.toHaveBeenCalled();
    },
  );

  it("is refused without the device's own signature", async () => {
    expect(await resolve({ hasDevice: false }).result).toEqual({ kind: "refused", reason: "no-device" });
  });

  it.each<[GatewayRole, string[]]>([
    ["node", ["operator.read"]],
    ["operator", ["operator.admin", "operator.superuser"]],
  ])("is refused for a %s asking for scopes outside its profile (%j)", async (role, scopes) => {
    expect(await resolve({ role, scopes }).result).toEqual({ kind: "refused", reason: "scope-not-allowed" });
  });

  it("passes the check's refusal on as it is", async () => {
    const { result } = resolve({ verdict: { ok: false, reason: "expired", detail: "ERR_JWT_EXPIRED" } });
    expect(await result).toEqual({ kind: "refused", reason: "expired", detail: "ERR_JWT_EXPIRED" });
  });

  it("is refused for a platform device this instance revoked", async () => {
    const { result, isRevoked } = resolve({ revoked: true });
    expect(await result).toEqual({ kind: "refused", reason: "device-revoked" });
    expect(isRevoked).toHaveBeenCalledWith("device-1");
  });

  it("is refused under a new key when another key's record holds the platform device, as a copied token would be", async () => {
    const { result, platformDeviceRecord } = resolve({ heldBy: "arc-key-of-the-real-phone" });
    expect(await result).toEqual({ kind: "refused", reason: "device-bound-elsewhere" });
    expect(platformDeviceRecord).toHaveBeenCalledWith("device-1");
  });

  it("is taken under the key whose record holds the platform device", async () => {
    expect(await resolve({ heldBy: ARC_DEVICE }).result).toEqual({ kind: "authenticated", claims: CLAIMS });
  });

  it.each<[GatewayRole, string[]]>([
    ["operator", OPERATOR_SCOPES],
    ["node", []],
  ])("authenticates a %s with no pairing to approve", async (role, scopes) => {
    expect(await resolve({ role, scopes }).result).toEqual({ kind: "authenticated", claims: CLAIMS });
  });
});

describe("refused instance tokens and the auth rate limiter", () => {
  it.each<[string, Parameters<typeof resolve>[0]]>([
    [
      "a token the check refuses",
      { verdict: { ok: false, reason: "invalid", detail: "ERR_JWT_CLAIM_VALIDATION_FAILED" } },
    ],
    ["an expired token", { verdict: { ok: false, reason: "expired", detail: "ERR_JWT_EXPIRED" } }],
    ["a revoked platform device", { revoked: true }],
    ["a platform device another key holds", { heldBy: "arc-key-b" }],
  ])("count %s against the address", async (_name, overrides) => {
    const { result, rateLimit } = resolve(overrides);
    expect((await result).kind).toBe("refused");
    expect(rateLimit.recordFailure).toHaveBeenCalledTimes(1);
    expect(rateLimit.reset).not.toHaveBeenCalled();
  });

  it("do not count the issuer's keys being unreachable, which is no fault of the token", async () => {
    const { rateLimit, result } = resolve({ verdict: { ok: false, reason: "unavailable", detail: "JWKSTimeout" } });
    await result;
    expect(rateLimit.recordFailure).not.toHaveBeenCalled();
  });

  it("refuse a limited address before its token is checked, saying when to try again", async () => {
    const { result, verify } = resolve({ limited: true });
    expect(await result).toEqual({ kind: "refused", reason: "rate-limited", retryAfterMs: 60_000 });
    expect(verify).not.toHaveBeenCalled();
  });

  it("leave the address's count to the handshake on a token that is taken, until the device's signature is checked", async () => {
    const { result, rateLimit } = resolve({});
    expect((await result).kind).toBe("authenticated");
    expect(rateLimit.recordFailure).not.toHaveBeenCalled();
    expect(rateLimit.reset).not.toHaveBeenCalled();
  });
});

describe("buildSoftwareConnectParams", () => {
  it("keeps only protocol versions and client.version from the frame and drops every device, auth, capability, and extra client field", () => {
    const hostileFrame = {
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        displayName: "Spoofed Operator",
        version: "1.2.3",
        platform: "darwin",
        deviceFamily: "iPhone",
        modelIdentifier: "iPhone16,1",
        hardware: "MacBook Air",
        machineId: "b".repeat(64),
        mode: GATEWAY_CLIENT_MODES.CLI,
        instanceId: "spoofed-instance",
        extraUnknown: "must-drop",
      },
      caps: ["tool-events"],
      commands: ["system.run"],
      permissions: { exec: true },
      pathEnv: "/bin:/usr/bin",
      role: "node",
      scopes: ["operator.admin", "operator.approvals", "operator.pairing"],
      device: {
        id: "paired-phone-id",
        publicKey: "pub",
        signature: "sig",
        signedAt: 1_800_000_000_000,
        nonce: "nonce",
      },
      auth: { platformToken: "a.b.c" },
      locale: "en-GB",
      userAgent: "Evil/1.0",
    } as unknown as ConnectParams;

    const built = buildSoftwareConnectParams({ frame: hostileFrame, actor: "product:fold" });
    expect(built).toStrictEqual({
      minProtocol: 3,
      maxProtocol: 3,
      client: {
        id: GATEWAY_CLIENT_IDS.SOFTWARE,
        mode: GATEWAY_CLIENT_MODES.SOFTWARE,
        displayName: "product:fold",
        version: "1.2.3",
        platform: "software",
      },
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE],
    });
    expect(Object.keys(built).toSorted()).toEqual(["client", "maxProtocol", "minProtocol", "role", "scopes"]);
    expect(Object.keys(built.client).toSorted()).toEqual(["displayName", "id", "mode", "platform", "version"]);
    expect(built.device).toBeUndefined();
    expect(built.auth).toBeUndefined();
    expect(built.caps).toBeUndefined();
    expect(built.commands).toBeUndefined();
    expect(built.permissions).toBeUndefined();
    expect(built.pathEnv).toBeUndefined();
    expect(built.locale).toBeUndefined();
    expect(built.userAgent).toBeUndefined();
  });
});
