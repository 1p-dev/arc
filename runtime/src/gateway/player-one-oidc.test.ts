import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PLAYER_ONE_OIDC_SCOPES,
  resolvePlayerOneOidcConfig,
  type PlayerOneOidcConfig,
} from "./player-one-auth-service.js";
import {
  PLAYER_ONE_OIDC_UNAVAILABLE_REASONS,
  PlayerOneOidcError,
  createPlayerOneOidcClient,
  createPlayerOneOidcClientFromEnv,
  describePlayerOneOidcError,
  stripControlCharacters,
  unavailableReasonFor,
} from "./player-one-oidc.js";

const logWarnSpy = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: logWarnSpy,
  logInfo: vi.fn(),
}));

const CLIENT_ID = "app-7c1d0a3e-2b35-4a0b-9e35-4f6b3c2d1e00";
const CLIENT_SECRET = "fake-issuer-client-secret-for-tests"; // secret-scan-ok: inert fixture
const REDIRECT_URI = "https://instance.example.test/api/auth/oidc/callback";

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

type TokenRequest = Record<string, string>;

/**
 * The platform auth server, as far as the gateway can see it: discovery, the
 * token endpoint, the keys, revocation. The authorize step is the browser's,
 * so a test "signs in" by asking the issuer for a code directly.
 */
class FakeIssuer {
  readonly server: Server;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  issuer = "";
  /** Discovery answers 500 this many more times. */
  discoveryFailuresLeft = 0;
  /** Discovery names this issuer instead of its own, as a misconfigured or impersonated server would. */
  announceIssuer: string | null = null;
  discoveryRequests = 0;
  tokenRequests: TokenRequest[] = [];
  revokedTokens: string[] = [];
  /** A refresh answered with this error code instead of new tokens. */
  refreshError: { error: string; status?: number } | null = null;
  /** Omit the refresh token from the next refresh answer. */
  omitRefreshTokenOnce = false;
  private readonly codes = new Map<string, { nonce: string; challenge: string; claims: Record<string, unknown> }>();
  private readonly refreshTokens = new Map<string, Record<string, unknown>>();

  constructor() {
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = pair.privateKey; // secret-scan-ok: generated test key
    this.publicKey = pair.publicKey;
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.issuer = `http://127.0.0.1:${port}/`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  issueCode(params: { nonce: string; challenge: string; claims?: Record<string, unknown> }): string {
    const code = randomBytes(16).toString("base64url");
    this.codes.set(code, {
      nonce: params.nonce,
      challenge: params.challenge,
      claims: params.claims ?? { sub: "user-guid-1", email: "ann@example.com", name: "Ann Example" },
    });
    return code;
  }

  signIdToken(claims: Record<string, unknown>): string {
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "test-key" }));
    const payload = base64url(JSON.stringify(claims));
    const signature = sign("sha256", Buffer.from(`${header}.${payload}`), this.privateKey);
    return `${header}.${payload}.${base64url(signature)}`;
  }

  private answer(res: import("node:http").ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      this.discoveryRequests += 1;
      if (this.discoveryFailuresLeft > 0) {
        this.discoveryFailuresLeft -= 1;
        this.answer(res, 500, { error: "server_error" });
        return;
      }
      this.answer(res, 200, {
        issuer: this.announceIssuer ?? this.issuer,
        authorization_endpoint: `${this.issuer}connect/authorize`,
        token_endpoint: `${this.issuer}connect/token`,
        jwks_uri: `${this.issuer}.well-known/jwks`,
        end_session_endpoint: `${this.issuer}connect/logout`,
        revocation_endpoint: `${this.issuer}connect/revoke`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        scopes_supported: ["openid", "email", "profile", "offline_access"],
      });
      return;
    }
    if (url.pathname === "/.well-known/jwks") {
      const jwk = this.publicKey.export({ format: "jwk" });
      this.answer(res, 200, { keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }] });
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
    if (url.pathname === "/connect/revoke") {
      this.revokedTokens.push(form.token);
      res.statusCode = 200;
      res.end();
      return;
    }
    if (url.pathname !== "/connect/token") {
      this.answer(res, 404, { error: "not_found" });
      return;
    }
    this.tokenRequests.push(form);
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) {
      this.answer(res, 401, { error: "invalid_client", error_description: "wrong client credentials" });
      return;
    }
    if (form.grant_type === "authorization_code") {
      const issued = this.codes.get(form.code);
      this.codes.delete(form.code);
      if (!issued || form.redirect_uri !== REDIRECT_URI || s256(form.code_verifier ?? "") !== issued.challenge) {
        this.answer(res, 400, { error: "invalid_grant", error_description: "The token is no longer valid." });
        return;
      }
      this.answerTokens(res, issued.claims, issued.nonce);
      return;
    }
    if (form.grant_type === "refresh_token") {
      if (this.refreshError) {
        this.answer(res, this.refreshError.status ?? 400, {
          error: this.refreshError.error,
          error_description: "The account's credentials have changed since sign-in.",
        });
        return;
      }
      const claims = this.refreshTokens.get(form.refresh_token);
      this.refreshTokens.delete(form.refresh_token);
      if (!claims) {
        this.answer(res, 400, { error: "invalid_grant", error_description: "The token is no longer valid." });
        return;
      }
      this.answerTokens(res, claims, undefined, this.omitRefreshTokenOnce);
      this.omitRefreshTokenOnce = false;
      return;
    }
    this.answer(res, 400, { error: "unsupported_grant_type" });
  }

  private answerTokens(
    res: import("node:http").ServerResponse,
    claims: Record<string, unknown>,
    nonce: string | undefined,
    omitRefreshToken = false,
  ): void {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const claimsToSign = {
      iss: this.issuer,
      aud: CLIENT_ID,
      iat: nowSeconds,
      exp: nowSeconds + 900,
      ...(nonce ? { nonce } : {}),
      ...claims,
    };
    const idToken = this.signIdToken(claimsToSign); // secret-scan-ok: signed test fixture
    const refreshToken = `rt_${randomBytes(12).toString("base64url")}`; // secret-scan-ok: generated fixture token
    this.refreshTokens.set(refreshToken, claims);
    this.answer(res, 200, {
      access_token: `at_${randomBytes(12).toString("base64url")}`, // secret-scan-ok: generated fixture token
      token_type: "Bearer",
      expires_in: 300,
      id_token: idToken,
      ...(omitRefreshToken ? {} : { refresh_token: refreshToken }), // secret-scan-ok: generated fixture token
      scope: "openid email profile offline_access",
    });
  }
}

describe("resolvePlayerOneOidcConfig", () => {
  const complete = {
    PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/",
    PLAYER_ONE_OIDC_CLIENT_ID: CLIENT_ID,
    PLAYER_ONE_OIDC_CLIENT_SECRET: CLIENT_SECRET, // secret-scan-ok: inert fixture
    PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://instance.example.test",
  };

  it("builds the callback and the login page from the public origin", () => {
    expect(resolvePlayerOneOidcConfig(complete)).toEqual({
      issuer: "https://auth.example.test/",
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: inert fixture
      redirectUri: REDIRECT_URI,
      scopes: DEFAULT_PLAYER_ONE_OIDC_SCOPES,
      loginUrl: "https://instance.example.test/login",
    });
  });

  it("takes an explicit redirect URI and scopes, and derives the login page from the redirect's origin", () => {
    expect(
      resolvePlayerOneOidcConfig({
        ...complete,
        PLAYER_ONE_OIDC_REDIRECT_URI: "https://localhost:3248/api/auth/oidc/callback",
        PLAYER_ONE_OIDC_SCOPES: "openid email",
      }),
    ).toMatchObject({
      redirectUri: "https://localhost:3248/api/auth/oidc/callback",
      loginUrl: "https://localhost:3248/login",
      scopes: "openid email",
    });
  });

  it("is not configured while any of issuer, client id, secret or a redirect origin is missing", () => {
    for (const name of [
      "PLAYER_ONE_OIDC_ISSUER",
      "PLAYER_ONE_OIDC_CLIENT_ID",
      "PLAYER_ONE_OIDC_CLIENT_SECRET",
      "PLAYER_ONE_GATEWAY_PUBLIC_URL",
    ]) {
      const env: Record<string, string> = { ...complete };
      delete env[name];
      expect(resolvePlayerOneOidcConfig(env), name).toBeNull();
      expect(resolvePlayerOneOidcConfig({ ...complete, [name]: "   " }), `${name} blank`).toBeNull();
    }
  });

  it("refuses an issuer or redirect that is not an http(s) URL", () => {
    expect(resolvePlayerOneOidcConfig({ ...complete, PLAYER_ONE_OIDC_ISSUER: "auth.example.test" })).toBeNull();
    expect(resolvePlayerOneOidcConfig({ ...complete, PLAYER_ONE_OIDC_ISSUER: "ftp://auth.example.test/" })).toBeNull();
    expect(resolvePlayerOneOidcConfig({ ...complete, PLAYER_ONE_OIDC_REDIRECT_URI: "javascript:alert(1)" })).toBeNull();
    expect(resolvePlayerOneOidcConfig({ ...complete, PLAYER_ONE_GATEWAY_PUBLIC_URL: "not a url" })).toBeNull();
  });

  it("builds the default callback by the A2A rule: never the listen URL, never a bind address", () => {
    const { PLAYER_ONE_GATEWAY_PUBLIC_URL: _public, ...withoutPublic } = complete;
    // The listen URL is where the process binds, not where a browser goes,
    // whatever it holds.
    expect(
      resolvePlayerOneOidcConfig({ ...withoutPublic, PLAYER_ONE_GATEWAY_LISTEN_URL: "http://0.0.0.0:18789" }),
    ).toBeNull();
    expect(
      resolvePlayerOneOidcConfig({ ...withoutPublic, PLAYER_ONE_GATEWAY_LISTEN_URL: "https://instance.example.test" }),
    ).toBeNull();
    expect(
      resolvePlayerOneOidcConfig({ ...withoutPublic, PLAYER_ONE_PUBLIC_URL: "https://public.example.test" }),
    ).toMatchObject({
      redirectUri: "https://public.example.test/api/auth/oidc/callback",
      loginUrl: "https://public.example.test/login",
    });
    for (const bind of [
      "http://0.0.0.0:18789",
      "http://0:18789",
      "http://[::]:18789",
      "http://[0000:0000:0000:0000:0000:0000:0000:0000]:18789",
    ]) {
      expect(resolvePlayerOneOidcConfig({ ...complete, PLAYER_ONE_GATEWAY_PUBLIC_URL: bind }), bind).toBeNull();
      // A bind address under the first name is skipped, and the next name answers.
      expect(
        resolvePlayerOneOidcConfig({
          ...complete,
          PLAYER_ONE_GATEWAY_PUBLIC_URL: bind,
          PLAYER_ONE_PUBLIC_URL: "https://public.example.test",
        }),
        bind,
      ).toMatchObject({ redirectUri: "https://public.example.test/api/auth/oidc/callback" });
      // Given explicitly it is still nowhere a browser can go.
      expect(
        resolvePlayerOneOidcConfig({ ...complete, PLAYER_ONE_OIDC_REDIRECT_URI: `${bind}/api/auth/oidc/callback` }),
        bind,
      ).toBeNull();
    }
    // Loopback is not a bind address: a developer's own machine is where the dev server lives.
    expect(
      resolvePlayerOneOidcConfig({ ...complete, PLAYER_ONE_GATEWAY_PUBLIC_URL: "http://127.0.0.1:19001" }),
    ).toMatchObject({
      redirectUri: "http://127.0.0.1:19001/api/auth/oidc/callback",
    });
  });

  it("creates no client from a half-set environment, and says so once", () => {
    logWarnSpy.mockClear();
    expect(createPlayerOneOidcClientFromEnv({ PLAYER_ONE_OIDC_ISSUER: "https://auth.example.test/" })).toBeNull();
    expect(logWarnSpy).toHaveBeenCalledTimes(1);
    expect(String(logWarnSpy.mock.calls[0][0])).toContain("partly configured");
    logWarnSpy.mockClear();
    expect(createPlayerOneOidcClientFromEnv({})).toBeNull();
    expect(logWarnSpy).not.toHaveBeenCalled();
    expect(createPlayerOneOidcClientFromEnv(complete)).not.toBeNull();
    // The lock-out the rule prevents is the one mistake worth naming: a bind
    // address as the only public name leaves the password form on, and the log says why.
    logWarnSpy.mockClear();
    expect(
      createPlayerOneOidcClientFromEnv({ ...complete, PLAYER_ONE_GATEWAY_PUBLIC_URL: "http://0.0.0.0:18789" }),
    ).toBeNull();
    expect(logWarnSpy).toHaveBeenCalledTimes(1);
    expect(String(logWarnSpy.mock.calls[0][0])).toContain("bind address");
  });
});

describe("the real OIDC adapter against a fake issuer", () => {
  const issuer = new FakeIssuer();
  let config: PlayerOneOidcConfig;

  beforeAll(async () => {
    await issuer.start();
    config = {
      issuer: issuer.issuer,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET, // secret-scan-ok: inert fixture
      redirectUri: REDIRECT_URI,
      scopes: DEFAULT_PLAYER_ONE_OIDC_SCOPES,
      loginUrl: "https://instance.example.test/login",
    };
  });

  afterAll(async () => {
    await issuer.stop();
  });

  afterEach(() => {
    issuer.tokenRequests = [];
    issuer.revokedTokens = [];
    issuer.refreshError = null;
    issuer.discoveryFailuresLeft = 0;
    issuer.announceIssuer = null;
    logWarnSpy.mockClear();
  });

  it("discovers lazily, builds the authorize URL and exchanges a code with every check on", async () => {
    const client = createPlayerOneOidcClient(config);
    expect(issuer.discoveryRequests).toBe(0);

    const state = client.randomState();
    const nonce = client.randomNonce();
    const verifier = client.randomCodeVerifier();
    const challenge = await client.codeChallenge(verifier);
    expect(challenge).toBe(s256(verifier));
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const authorize = new URL(
      await client.buildAuthorizationUrl({ state, nonce, codeChallenge: challenge, prompt: "login" }),
    );
    expect(authorize.origin + authorize.pathname).toBe(`${issuer.issuer}connect/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: DEFAULT_PLAYER_ONE_OIDC_SCOPES,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: "login",
    });
    expect(authorize.toString()).not.toContain(CLIENT_SECRET);
    expect(issuer.discoveryRequests).toBe(1);

    const plain = new URL(await client.buildAuthorizationUrl({ state, nonce, codeChallenge: challenge }));
    expect(plain.searchParams.has("prompt")).toBe(false);
    // Discovery ran once and is kept.
    expect(issuer.discoveryRequests).toBe(1);

    const code = issuer.issueCode({
      nonce,
      challenge,
      claims: { sub: "user-guid-1", email: "ann@example.com", name: "Ann", app_role: "admin" },
    });
    const exchanged = await client.exchangeCode({
      callbackQuery: `?code=${code}&state=${state}`,
      codeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
    });
    expect(exchanged.claims).toEqual({ sub: "user-guid-1", email: "ann@example.com", name: "Ann", appRole: "admin" });
    expect(exchanged.tokens.refreshToken).toMatch(/^rt_/);
    expect(exchanged.tokens.idToken.split(".")).toHaveLength(3);
    expect(exchanged.tokens.accessTokenExpiresAtMs).toBeGreaterThan(Date.now() + 290_000);
    expect(exchanged.tokens.accessTokenExpiresAtMs).toBeLessThanOrEqual(Date.now() + 300_000);
    // The token request carried the registered redirect URI, the verifier and the secret, as a confidential client.
    expect(issuer.tokenRequests.at(-1)).toMatchObject({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      client_id: CLIENT_ID,
    });
  });

  it("refuses a callback whose state, nonce or code does not match what was issued", async () => {
    const client = createPlayerOneOidcClient(config);
    const state = client.randomState();
    const nonce = client.randomNonce();
    const verifier = client.randomCodeVerifier();
    const challenge = await client.codeChallenge(verifier);

    // Wrong state: refused before any token request.
    const forged = issuer.issueCode({ nonce, challenge });
    await expect(
      client.exchangeCode({
        callbackQuery: `?code=${forged}&state=another-state`,
        codeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce,
      }),
    ).rejects.toBeInstanceOf(PlayerOneOidcError);
    expect(issuer.tokenRequests).toHaveLength(0);

    // Wrong nonce in the ID token: the token request happens, the token is refused.
    const otherNonce = issuer.issueCode({ nonce: "nonce-from-elsewhere", challenge });
    await expect(
      client.exchangeCode({
        callbackQuery: `?code=${otherNonce}&state=${state}`,
        codeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce,
      }),
    ).rejects.toMatchObject({ name: "PlayerOneOidcError", code: "exchange_failed" });
    expect(issuer.tokenRequests).toHaveLength(1);

    // A spent or unknown code is the issuer's refusal, carried as its code.
    await expect(
      client.exchangeCode({
        callbackQuery: `?code=${otherNonce}&state=${state}`,
        codeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce,
      }),
    ).rejects.toMatchObject({ code: "invalid_grant" });

    // An error answer is refused too, and never reaches the token endpoint.
    issuer.tokenRequests = [];
    await expect(
      client.exchangeCode({
        callbackQuery: `?error=access_denied&error_description=nope&state=${state}`,
        codeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce,
      }),
    ).rejects.toBeInstanceOf(PlayerOneOidcError);
    expect(issuer.tokenRequests).toHaveLength(0);
  });

  it("refreshes, rolling the refresh token, and reads the issuer's refusals as refusals", async () => {
    const client = createPlayerOneOidcClient(config);
    const state = client.randomState();
    const nonce = client.randomNonce();
    const verifier = client.randomCodeVerifier();
    const challenge = await client.codeChallenge(verifier);
    const code = issuer.issueCode({ nonce, challenge });
    const exchanged = await client.exchangeCode({
      callbackQuery: `?code=${code}&state=${state}`,
      codeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
    });

    const first = await client.refresh(exchanged.tokens.refreshToken!);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.tokens.refreshToken).toMatch(/^rt_/);
    expect(first.tokens.refreshToken).not.toBe(exchanged.tokens.refreshToken);
    expect(first.tokens.idToken?.split(".")).toHaveLength(3);
    expect(issuer.tokenRequests.at(-1)).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: exchanged.tokens.refreshToken, // secret-scan-ok: generated fixture token
      client_id: CLIENT_ID,
    });

    // The old token is dead at the issuer: presenting it again is invalid_grant, a refusal.
    await expect(client.refresh(exchanged.tokens.refreshToken!)).resolves.toEqual({
      ok: false,
      refused: true,
      code: "invalid_grant",
    });

    // A refresh answered without a new refresh token keeps the caller's.
    issuer.omitRefreshTokenOnce = true;
    const kept = await client.refresh(first.tokens.refreshToken!);
    expect(kept).toMatchObject({ ok: true, tokens: { refreshToken: null } });

    issuer.refreshError = { error: "access_denied" };
    await expect(client.refresh("rt_whatever")).resolves.toEqual({ ok: false, refused: true, code: "access_denied" });

    // A 5xx is an outage, not a refusal, and the status is in the message.
    issuer.refreshError = { error: "server_error", status: 503 };
    const outage = await client.refresh("rt_whatever");
    expect(outage).toMatchObject({ ok: false, refused: false });
    expect(outage.ok === false && !outage.refused && outage.message).toContain("503");
  });

  it("builds the end-session URL with the ID token hint and the login page, and revokes", async () => {
    const client = createPlayerOneOidcClient(config);
    const url = new URL(
      await client.buildEndSessionUrl({ idToken: "header.payload.signature", state: "logout-state" }), // secret-scan-ok: inert fixture
    );
    expect(url.origin + url.pathname).toBe(`${issuer.issuer}connect/logout`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      id_token_hint: "header.payload.signature",
      post_logout_redirect_uri: "https://instance.example.test/login",
      state: "logout-state",
    });
    await client.revoke("rt_to_revoke");
    expect(issuer.revokedTokens).toEqual(["rt_to_revoke"]);
    expect(issuer.tokenRequests).toHaveLength(0);
  });

  it("reports a failed discovery, backs off, and recovers once the issuer answers", async () => {
    let clock = 1_000_000;
    issuer.discoveryFailuresLeft = 1;
    const before = issuer.discoveryRequests;
    const client = createPlayerOneOidcClient(config, { now: () => clock, retryDelayMs: 1_000 });

    const failed = await client.probe();
    // The wire gets the fixed sentence; the status code and the rest go to the log.
    expect(failed).toEqual({ ready: false, error: PLAYER_ONE_OIDC_UNAVAILABLE_REASONS.discovery_failed });
    expect(issuer.discoveryRequests).toBe(before + 1);
    expect(logWarnSpy).toHaveBeenCalledTimes(1);
    expect(String(logWarnSpy.mock.calls[0][0])).toContain("HTTP 500");

    // Inside the backoff window the last answer stands and nothing is fetched.
    clock += 500;
    await expect(client.probe()).resolves.toMatchObject({ ready: false });
    await expect(client.buildAuthorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" })).rejects.toMatchObject({
      code: "not_ready",
    });
    await expect(client.refresh("rt_x")).resolves.toMatchObject({ ok: false, refused: false });
    expect(issuer.discoveryRequests).toBe(before + 1);
    expect(logWarnSpy).toHaveBeenCalledTimes(1);

    clock += 1_000;
    await expect(client.probe()).resolves.toEqual({ ready: true });
    expect(issuer.discoveryRequests).toBe(before + 2);
    // Ready stays ready without asking again.
    await expect(client.probe()).resolves.toEqual({ ready: true });
    expect(issuer.discoveryRequests).toBe(before + 2);
  });

  it("answers not ready for an issuer nobody listens on, without throwing and without naming the address", async () => {
    const client = createPlayerOneOidcClient(
      { ...config, issuer: "http://127.0.0.1:9/" },
      { requestTimeoutSeconds: 2 },
    );
    const status = await client.probe();
    expect(status).toEqual({ ready: false, error: PLAYER_ONE_OIDC_UNAVAILABLE_REASONS.issuer_unreachable });
    expect(status.ready === false && status.error).not.toContain(CLIENT_SECRET);
    expect(status.ready === false && status.error).not.toContain("127.0.0.1");
    expect(logWarnSpy).toHaveBeenCalledTimes(1);
    expect(String(logWarnSpy.mock.calls[0][0])).toContain("fetch failed");
  });

  it("tells an issuer that answers for another issuer apart from one that cannot be read", async () => {
    issuer.announceIssuer = "https://elsewhere.example.test/";
    const client = createPlayerOneOidcClient(config, { retryDelayMs: 1 });
    expect(await client.probe()).toEqual({ ready: false, error: PLAYER_ONE_OIDC_UNAVAILABLE_REASONS.issuer_mismatch });
    expect(String(logWarnSpy.mock.calls[0][0])).toContain("issuer");
    expect(String(logWarnSpy.mock.calls[0][0])).not.toContain(CLIENT_SECRET);
  });
});

describe("unavailable reasons", () => {
  it("map a failure to one of three fixed sentences, following the cause chain a bounded way", () => {
    expect(unavailableReasonFor(new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }))).toBe(
      "issuer_unreachable",
    );
    const timedOut = new Error("request failed", {
      cause: Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" }),
    });
    expect(unavailableReasonFor(timedOut)).toBe("issuer_unreachable");
    expect(unavailableReasonFor(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(
      "issuer_unreachable",
    );
    const mismatch = Object.assign(new Error("discovered metadata issuer does not match the expected issuer"), {
      code: "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED",
    });
    expect(unavailableReasonFor(mismatch)).toBe("issuer_mismatch");
    expect(unavailableReasonFor(new Error("wrapped", { cause: mismatch }))).toBe("issuer_mismatch");
    expect(unavailableReasonFor(new Error("unexpected HTTP response status code"))).toBe("discovery_failed");
    expect(unavailableReasonFor(null)).toBe("discovery_failed");
    expect(unavailableReasonFor("a string")).toBe("discovery_failed");
    // A cause chain is followed five levels and no further, so a cyclic or hostile one cannot spin.
    let deep: Error = new TypeError("fetch failed");
    for (let depth = 0; depth < 6; depth += 1) {
      deep = new Error(`level ${depth}`, { cause: deep });
    }
    expect(unavailableReasonFor(deep)).toBe("discovery_failed");
    const cyclic = new Error("cyclic");
    cyclic.cause = cyclic;
    expect(unavailableReasonFor(cyclic)).toBe("discovery_failed");
    for (const sentence of Object.values(PLAYER_ONE_OIDC_UNAVAILABLE_REASONS)) {
      expect(sentence).not.toMatch(/https?:|\d+\.\d+\.\d+\.\d+/);
    }
  });
});

describe("error descriptions", () => {
  it("keep one safe line and never a secret or a control character", () => {
    expect(stripControlCharacters("a\r\nb\u0000c\u001bd")).toBe("a  b c d");
    expect(describePlayerOneOidcError(new Error("boom\nline two"))).toBe("boom line two");
    expect(describePlayerOneOidcError(new Error("x".repeat(500)))).toHaveLength(203);
    expect(describePlayerOneOidcError("plain")).toBe("plain");
    const nested = new Error("outer", { cause: new Error("inner") });
    expect(describePlayerOneOidcError(nested)).toBe("outer: inner");
  });
});
