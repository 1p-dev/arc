import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPlayerOneOidcClient } from "./player-one-oidc.js";

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
}));

/**
 * The real client checks an instance token against the keys its own discovery names (`jwks_uri`), for its own client
 * id and issuer: the gateway reads nothing about the keys from anywhere else.
 */

const CLIENT_ID = "app-7c1d0a3e-2b35-4a0b-9e35-4f6b3c2d1e00";

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";

let server: Server;
let issuer = "";
let jwksRequests = 0;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
/** What discovery lists in `grant_types_supported`; undefined leaves the field out. */
let grantTypes: string[] | undefined;

beforeAll(async () => {
  keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", issuer).pathname;
    res.setHeader("Content-Type", "application/json");
    if (path === "/.well-known/openid-configuration") {
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}connect/authorize`,
          token_endpoint: `${issuer}connect/token`,
          jwks_uri: `${issuer}keys`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          ...(grantTypes ? { grant_types_supported: grantTypes } : {}),
        }),
      );
      return;
    }
    if (path === "/keys") {
      jwksRequests += 1;
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function client() {
  return createPlayerOneOidcClient({
    issuer,
    clientId: CLIENT_ID,
    clientSecret: "fake-issuer-client-secret-for-tests", // secret-scan-ok: inert fixture
    redirectUris: ["https://instance.example.test/api/auth/oidc/callback"],
    scopes: "openid",
  });
}

async function instanceToken(claims: Record<string, unknown> = {}): Promise<string> {
  const nowS = Math.floor(Date.now() / 1000);
  return await new SignJWT({ sub: "person-1", device_id: "device-1", client_id: "sidekick", ...claims })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: "k1" })
    .setIssuer(issuer)
    .setAudience(CLIENT_ID)
    .setIssuedAt(nowS)
    .setExpirationTime(nowS + 300)
    .sign(keys.privateKey);
}

describe("the sign-in client checks an instance token", () => {
  it("against the keys its discovery names, once fetched", async () => {
    const oidc = client();
    const first = await oidc.verifyPlatformToken(await instanceToken());
    expect(first).toMatchObject({ ok: true, claims: { subject: "person-1", deviceId: "device-1" } });
    const before = jwksRequests;
    expect((await oidc.verifyPlatformToken(await instanceToken())).ok).toBe(true);
    expect(jwksRequests).toBe(before);
  });

  it("for this instance's own client id and nobody else's", async () => {
    const token = await new SignJWT({ sub: "person-1", device_id: "device-1" })
      .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: "k1" })
      .setIssuer(issuer)
      .setAudience("app-another-instance")
      .setExpirationTime("5m")
      .sign(keys.privateKey);
    expect(await client().verifyPlatformToken(token)).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("and says unavailable, without throwing, while the auth server cannot be reached", async () => {
    const offline = createPlayerOneOidcClient({
      issuer: "http://127.0.0.1:9/",
      clientId: CLIENT_ID,
      clientSecret: "fake-issuer-client-secret-for-tests", // secret-scan-ok: inert fixture
      redirectUris: ["https://instance.example.test/api/auth/oidc/callback"],
      scopes: "openid",
    });
    expect(await offline.verifyPlatformToken(await instanceToken())).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
  });
});

describe("the sign-in client says the platform mints instance tokens", () => {
  afterEach(() => {
    grantTypes = undefined;
  });

  it("only when its discovery lists the token-exchange grant", async () => {
    grantTypes = ["authorization_code", "refresh_token", TOKEN_EXCHANGE_GRANT];
    expect(await client().offersTokenExchange()).toBe(true);

    // A platform from before the exchange, as production on v1.0.385 is.
    grantTypes = ["authorization_code", "refresh_token"];
    expect(await client().offersTokenExchange()).toBe(false);

    grantTypes = undefined;
    expect(await client().offersTokenExchange()).toBe(false);
  });

  it("and says no, without throwing, while discovery is unavailable", async () => {
    const offline = createPlayerOneOidcClient({
      issuer: "http://127.0.0.1:9/",
      clientId: CLIENT_ID,
      clientSecret: "fake-issuer-client-secret-for-tests", // secret-scan-ok: inert fixture
      redirectUris: ["https://instance.example.test/api/auth/oidc/callback"],
      scopes: "openid",
    });
    expect(await offline.offersTokenExchange()).toBe(false);
  });
});
