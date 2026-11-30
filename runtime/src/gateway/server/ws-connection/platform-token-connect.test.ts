import { describe, expect, it, vi } from "vitest";
import type { PlatformTokenClaims, PlatformTokenVerdict } from "../../platform-token.js";
import type { GatewayRole } from "../../role-policy.js";
import { resolvePlatformTokenConnect } from "./platform-token-connect.js";

/**
 * What the handshake makes of `auth.platformToken` (contract v1, section 3): only a hosted gateway takes one, alone,
 * from a signed device, inside its role's profile, and only for a platform device this instance has not revoked.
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

function resolve(overrides: {
  auth?: Record<string, string>;
  hasDevice?: boolean;
  role?: GatewayRole;
  scopes?: string[];
  hosted?: boolean;
  verdict?: PlatformTokenVerdict;
  revoked?: boolean;
  signedIn?: boolean;
}) {
  const verify = vi.fn(async () => overrides.verdict ?? ({ ok: true, claims: CLAIMS } as const));
  const signIn = vi.fn(() => overrides.signedIn ?? true);
  const isRevoked = vi.fn(async () => overrides.revoked ?? false);
  const result = resolvePlatformTokenConnect({
    auth: overrides.auth ?? { platformToken: "instance-token" }, // secret-scan-ok: inert fixture
    hasDevice: overrides.hasDevice ?? true,
    role: overrides.role ?? "operator",
    scopes: overrides.scopes ?? OPERATOR_SCOPES,
    verifier: overrides.hosted === false ? undefined : { verifyPlatformToken: verify },
    isPlatformDeviceRevoked: isRevoked,
    signIn,
  });
  return { result, verify, signIn, isRevoked };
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
    const { result, signIn } = resolve({ verdict: { ok: false, reason: "expired", detail: "ERR_JWT_EXPIRED" } });
    expect(await result).toEqual({ kind: "refused", reason: "expired", detail: "ERR_JWT_EXPIRED" });
    expect(signIn).not.toHaveBeenCalled();
  });

  it("is refused for a platform device this instance revoked", async () => {
    const { result, isRevoked, signIn } = resolve({ revoked: true });
    expect(await result).toEqual({ kind: "refused", reason: "device-revoked" });
    expect(isRevoked).toHaveBeenCalledWith("device-1");
    expect(signIn).not.toHaveBeenCalled();
  });

  it("is refused when the instance refuses the person (a password account holds the subject)", async () => {
    expect(await resolve({ signedIn: false }).result).toEqual({ kind: "refused", reason: "account-refused" });
  });

  it.each<[GatewayRole, string[]]>([
    ["operator", OPERATOR_SCOPES],
    ["node", []],
  ])("signs the person in and authenticates a %s, with no pairing to approve", async (role, scopes) => {
    const { result, signIn } = resolve({ role, scopes });
    expect(await result).toEqual({ kind: "authenticated", claims: CLAIMS });
    expect(signIn).toHaveBeenCalledWith(CLAIMS);
  });
});
