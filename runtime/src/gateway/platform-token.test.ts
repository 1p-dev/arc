import { createLocalJWKSet, exportJWK, exportSPKI, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { platformTokenDeadlineMs, verifyPlatformToken, type PlatformTokenVerdict } from "./platform-token.js";

/**
 * An instance token is refused unless the platform minted it for this instance (contract v1, section 3): the issuer's
 * keys, RS256, `iss`, `aud` this instance's client id as one string, `client_id` the Sidekick system application,
 * `typ` `at+jwt`, `exp` and `nbf` with 30 seconds of skew, and a person and a device named. Each row below is one way to get that wrong.
 */

const ISSUER = "https://auth.example.test/";
const AUDIENCE = "app-7c1d0a3e-2b35-4a0b-9e35-4f6b3c2d1e00";
const NOW_S = 1_800_000_000;
const now = () => NOW_S * 1000;

type Keys = Awaited<ReturnType<typeof generateKeyPair>>;
let issuerKeys: Keys;
let strangerKeys: Keys;
let keys: JWTVerifyGetKey;

beforeAll(async () => {
  issuerKeys = await generateKeyPair("RS256", { extractable: true });
  strangerKeys = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(issuerKeys.publicKey);
  keys = createLocalJWKSet({ keys: [{ ...jwk, kid: "issuer-key", alg: "RS256", use: "sig" }] });
});

const goodClaims = {
  iss: ISSUER,
  aud: AUDIENCE,
  sub: "person-guid-1",
  client_id: "sidekick",
  device_id: "device-guid-1",
  app_role: "admin",
  email: "sam@example.com",
  name: "Sam Example",
  iat: NOW_S - 10,
  exp: NOW_S + 290,
  jti: "jti-1",
};

async function sign(
  claims: Record<string, unknown> = goodClaims,
  header: Record<string, unknown> = { alg: "RS256", typ: "at+jwt", kid: "issuer-key" },
  key: Parameters<SignJWT["sign"]>[0] = issuerKeys.privateKey,
): Promise<string> {
  return await new SignJWT(claims).setProtectedHeader(header as { alg: string }).sign(key);
}

function unsigned(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none", typ: "at+jwt" })}.${part(claims)}.`;
}

async function check(token: string, keySet: JWTVerifyGetKey = keys): Promise<PlatformTokenVerdict> {
  return await verifyPlatformToken({ token, issuer: ISSUER, audience: AUDIENCE, keys: keySet, now });
}

describe("an instance token the platform minted for this instance", () => {
  it("names the person, the device and the role, with exp in milliseconds", async () => {
    expect(await check(await sign())).toEqual({
      ok: true,
      claims: {
        subject: "person-guid-1",
        deviceId: "device-guid-1",
        appRole: "admin",
        email: "sam@example.com",
        name: "Sam Example",
        expiresAtMs: (NOW_S + 290) * 1000,
      },
    });
  });

  it("is taken with the media-type spelling of its typ, and 29 seconds past exp", async () => {
    const verdict = await check(
      await sign({ ...goodClaims, exp: NOW_S - 29 }, { alg: "RS256", typ: "application/at+jwt", kid: "issuer-key" }),
    );
    expect(verdict.ok).toBe(true);
  });

  it("closes its connection 30 seconds after exp, the skew the check allows", () => {
    expect(platformTokenDeadlineMs(1_000_000)).toBe(1_030_000);
  });
});

describe("an instance token is refused", () => {
  const cases: Array<[string, () => Promise<string>, "invalid" | "expired"]> = [
    [
      "when it was minted for another instance (aud)",
      () => sign({ ...goodClaims, aud: "app-another-instance" }),
      "invalid",
    ],
    [
      "when its aud is a list, even one that holds this instance",
      () => sign({ ...goodClaims, aud: [AUDIENCE, "app-another-instance"] }),
      "invalid",
    ],
    ["when its aud is a list of this instance alone", () => sign({ ...goodClaims, aud: [AUDIENCE] }), "invalid"],
    [
      "when another client exchanged it (client_id)",
      () => sign({ ...goodClaims, client_id: "app-another-instance" }),
      "invalid",
    ],
    ["when it names no client (client_id)", () => sign({ ...goodClaims, client_id: undefined }), "invalid"],
    ["when another issuer minted it", () => sign({ ...goodClaims, iss: "https://auth.elsewhere.test/" }), "invalid"],
    [
      "when the issuer differs only by the trailing slash",
      () => sign({ ...goodClaims, iss: "https://auth.example.test" }),
      "invalid",
    ],
    ["when it expired more than 30 seconds ago", () => sign({ ...goodClaims, exp: NOW_S - 31 }), "expired"],
    [
      "when it is not yet valid by more than 30 seconds (nbf)",
      () => sign({ ...goodClaims, nbf: NOW_S + 31 }),
      "invalid",
    ],
    ["when it is unsigned (alg none)", async () => unsigned(goodClaims), "invalid"],
    [
      "when it is HMAC-signed with the issuer's public key as the secret (HS256)",
      async () => {
        const secret = new TextEncoder().encode(await exportSPKI(issuerKeys.publicKey));
        return await sign(goodClaims, { alg: "HS256", typ: "at+jwt", kid: "issuer-key" }, secret);
      },
      "invalid",
    ],
    ["when it carries no typ", () => sign(goodClaims, { alg: "RS256", kid: "issuer-key" }), "invalid"],
    [
      "when its typ is a plain JWT (an ID token)",
      () => sign(goodClaims, { alg: "RS256", typ: "JWT", kid: "issuer-key" }),
      "invalid",
    ],
    [
      "when another key signed it under the issuer's kid",
      () => sign(goodClaims, undefined, strangerKeys.privateKey),
      "invalid",
    ],
    ["when it names no device", () => sign({ ...goodClaims, device_id: undefined }), "invalid"],
    ["when its device is blank", () => sign({ ...goodClaims, device_id: "  " }), "invalid"],
    ["when it names no person", () => sign({ ...goodClaims, sub: undefined }), "invalid"],
    ["when it has no exp", () => sign({ ...goodClaims, exp: undefined }), "invalid"],
    [
      "when it is an exchanged software token (org subject + act, no device_id, no sidekick client_id)",
      () =>
        sign({
          iss: ISSUER,
          aud: INSTANCE_CLIENT_ID,
          sub: "organization:org-rose",
          organization_id: "org-rose",
          principal_type: "organization",
          act: { sub: "product:fold", principal_type: "product" },
          iat: Math.floor(NOW / 1000),
          exp: Math.floor(NOW / 1000) + 300,
        }),
      "invalid",
    ],
    ["when it is not a JWT at all", async () => "not-a-token", "invalid"],
  ];

  it.each(cases)("%s", async (_name, token, reason) => {
    const verdict = await check(await token());
    expect(verdict.ok).toBe(false);
    expect(verdict.ok ? undefined : verdict.reason).toBe(reason);
  });

  it("as unavailable, not invalid, when the issuer's keys cannot be read", async () => {
    const unreachable: JWTVerifyGetKey = async () => {
      throw new TypeError("fetch failed");
    };
    const verdict = await check(await sign(), unreachable);
    expect(verdict).toMatchObject({ ok: false, reason: "unavailable" });
  });

  it("without the token in what it says about it", async () => {
    const token = await sign({ ...goodClaims, aud: "app-another-instance" });
    const verdict = await check(token);
    expect(verdict.ok ? "" : verdict.detail).not.toContain(token.split(".")[1]);
  });
});
