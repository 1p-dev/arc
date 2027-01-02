import { describe, expect, it, vi } from "vitest";
import { createInstanceTokenSourceFromEnv } from "../gateway/player-one-instance-token.js";
import {
  createOidcPushRelayTokenFetcher,
  createPushRelayTokenSource,
  createPushRelayTokenSourceFromEnv,
  PUSH_RELAY_AUDIENCE,
  resolvePushRelayClient,
} from "./relay-token.js";

const ISSUER = "https://auth.example.com/";
const CLIENT = { issuer: ISSUER, clientId: "app-0001", clientSecret: "instance-client-secret" }; // secret-scan-ok: a made-up value for the test
const OIDC_ENV = {
  PLAYER_ONE_OIDC_ISSUER: ISSUER,
  PLAYER_ONE_OIDC_CLIENT_ID: CLIENT.clientId,
  PLAYER_ONE_OIDC_CLIENT_SECRET: CLIENT.clientSecret, // secret-scan-ok: a made-up value for the test
} as NodeJS.ProcessEnv;

type TokenRequest = Record<string, string>;

/** The platform's auth server, as far as a client-credentials grant reaches it. */
function fakeAuthServer(answer: { status?: number; body?: Record<string, unknown> } = {}) {
  const tokenRequests: TokenRequest[] = [];
  let discoveries = 0;
  let issued = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ISSUER}.well-known/openid-configuration`) {
      discoveries += 1;
      return Response.json({
        issuer: ISSUER,
        token_endpoint: `${ISSUER}connect/token`,
        jwks_uri: `${ISSUER}.well-known/jwks`,
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        grant_types_supported: ["client_credentials"],
      });
    }
    if (url === `${ISSUER}connect/token`) {
      const body = init?.body;
      tokenRequests.push(
        Object.fromEntries(
          new URLSearchParams(body instanceof URLSearchParams ? body : typeof body === "string" ? body : ""),
        ),
      );
      issued += 1;
      return Response.json(
        answer.body ?? { access_token: `push-token-${issued}`, token_type: "Bearer", expires_in: 300 }, // secret-scan-ok: a made-up value for the test
        {
          status: answer.status ?? 200,
        },
      );
    }
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;
  return { fetchImpl, tokenRequests, discoveries: () => discoveries };
}

describe("the instance's client", () => {
  it("is its sign-in OIDC client: issuer, id and secret from the environment", () => {
    expect(resolvePushRelayClient(OIDC_ENV)).toEqual(CLIENT);
  });

  it("is none when any of the three is missing, or the issuer is no URL", () => {
    expect(resolvePushRelayClient({} as NodeJS.ProcessEnv)).toBeNull();
    expect(resolvePushRelayClient({ ...OIDC_ENV, PLAYER_ONE_OIDC_CLIENT_SECRET: " " })).toBeNull();
    expect(resolvePushRelayClient({ ...OIDC_ENV, PLAYER_ONE_OIDC_ISSUER: "not a url" })).toBeNull();
  });
});

describe("the client-credentials grant", () => {
  it("asks the auth server for the audience push alone, as the instance's own client", async () => {
    const server = fakeAuthServer();
    const requestGrant = createOidcPushRelayTokenFetcher(CLIENT, { fetchImpl: server.fetchImpl });

    // The client turns expires_in into an absolute expiry and back, so a clock
    // tick between the two reads under load gives 299: hold the clock still.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T10:00:00.000Z") });
    const grant = await requestGrant().finally(() => vi.useRealTimers());
    expect(grant).toEqual({ accessToken: "push-token-1", expiresInSec: 300 }); // secret-scan-ok: a made-up value for the test
    expect(server.tokenRequests).toEqual([
      {
        grant_type: "client_credentials",
        audience: PUSH_RELAY_AUDIENCE,
        client_id: CLIENT.clientId,
        client_secret: CLIENT.clientSecret, // secret-scan-ok: a made-up value for the test
      },
    ]);
    expect(PUSH_RELAY_AUDIENCE).toBe("push");
  });

  it("discovers once, and grants again on each call", async () => {
    const server = fakeAuthServer();
    const requestGrant = createOidcPushRelayTokenFetcher(CLIENT, { fetchImpl: server.fetchImpl });
    await requestGrant();
    await requestGrant();
    expect(server.discoveries()).toBe(1);
    expect(server.tokenRequests).toHaveLength(2);
  });

  it("a refusal rejects with the auth server's code and nothing secret", async () => {
    const server = fakeAuthServer({ status: 400, body: { error: "invalid_target" } });
    const requestGrant = createOidcPushRelayTokenFetcher(CLIENT, { fetchImpl: server.fetchImpl });
    const error = await requestGrant().then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toContain("push relay token not issued");
    expect(error?.message).toContain("invalid_target");
    expect(error?.message).not.toContain(CLIENT.clientSecret);
  });
});

describe("the token a relayed send carries", () => {
  it("is kept until a minute before it ends, then fetched again", async () => {
    let nowMs = 1_000_000;
    let issued = 0;
    const requestGrant = vi.fn(async () => ({ accessToken: `t${++issued}`, expiresInSec: 300 })); // secret-scan-ok: a made-up value for the test
    const bearer = createPushRelayTokenSource({ requestGrant, now: () => nowMs });

    expect(await bearer()).toBe("t1");
    nowMs += 239_000;
    expect(await bearer()).toBe("t1");
    nowMs += 1_000;
    expect(await bearer()).toBe("t2");
    expect(requestGrant).toHaveBeenCalledTimes(2);
  });

  it("a short-lived token is fetched again at half its life", async () => {
    let nowMs = 0;
    const requestGrant = vi.fn(async () => ({ accessToken: "t", expiresInSec: 60 }));
    const bearer = createPushRelayTokenSource({ requestGrant, now: () => nowMs });
    await bearer();
    nowMs = 29_000;
    await bearer();
    nowMs = 30_000;
    await bearer();
    expect(requestGrant).toHaveBeenCalledTimes(2);
  });

  it("two sends at once share one fetch", async () => {
    let release: (value: { accessToken: string; expiresInSec: number }) => void = () => {};
    const requestGrant = vi.fn(
      () =>
        new Promise<{ accessToken: string; expiresInSec: number }>((resolve) => {
          release = resolve;
        }),
    );
    const bearer = createPushRelayTokenSource({ requestGrant });
    const both = Promise.all([bearer(), bearer()]);
    release({ accessToken: "shared", expiresInSec: 300 });
    expect(await both).toEqual(["shared", "shared"]);
    expect(requestGrant).toHaveBeenCalledTimes(1);
  });

  it("a failed fetch is not remembered: the next send tries again", async () => {
    const requestGrant = vi
      .fn()
      .mockRejectedValueOnce(new Error("push relay token not issued: issuer unreachable"))
      .mockResolvedValueOnce({ accessToken: "t", expiresInSec: 300 });
    const bearer = createPushRelayTokenSource({ requestGrant });
    await expect(bearer()).rejects.toThrow("issuer unreachable");
    expect(await bearer()).toBe("t");
  });

  it("is none on an instance with no OIDC client, and nothing is asked", async () => {
    const server = fakeAuthServer();
    const bearer = createPushRelayTokenSourceFromEnv({} as NodeJS.ProcessEnv, { fetchImpl: server.fetchImpl });
    expect(await bearer()).toBeUndefined();
    expect(server.tokenRequests).toEqual([]);
  });

  it("comes from the instance's OIDC client when it has one", async () => {
    const server = fakeAuthServer();
    const bearer = createPushRelayTokenSourceFromEnv(OIDC_ENV, { fetchImpl: server.fetchImpl });
    expect(await bearer()).toBe("push-token-1");
    expect(await bearer()).toBe("push-token-1");
    expect(server.tokenRequests).toHaveLength(1);
  });

  it("resolves the OIDC client secret from Vault custody when absent from the environment", async () => {
    const server = fakeAuthServer();
    const envWithoutSecret = {
      PLAYER_ONE_OIDC_ISSUER: ISSUER,
      PLAYER_ONE_OIDC_CLIENT_ID: CLIENT.clientId,
    };
    const bearer = createInstanceTokenSourceFromEnv(PUSH_RELAY_AUDIENCE, envWithoutSecret, {
      fetchImpl: server.fetchImpl,
      useVault: true,
      readClientSecret: async () => CLIENT.clientSecret,
    });
    expect(await bearer()).toBe("push-token-1");
    expect(server.tokenRequests).toEqual([
      {
        grant_type: "client_credentials",
        audience: PUSH_RELAY_AUDIENCE,
        client_id: CLIENT.clientId,
        client_secret: CLIENT.clientSecret, // secret-scan-ok: a made-up value for the test
      },
    ]);
  });
});
