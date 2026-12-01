// The backup re-check by a fresh platform sign-in (platform-reauth.ts, #88):
// the start asks the auth server for credentials entered now, the callback
// records who signed in and signs nobody in, and a token that cannot show a
// fresh sign-in proves nothing.

import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveCodeChallenge } from "../infra/device-code.js";
import {
  PLATFORM_REAUTH_EARLY_SKEW_MS,
  PLATFORM_REAUTH_LATE_SKEW_MS,
  PLATFORM_REAUTH_QUERY,
  spendPlatformReauth,
} from "./platform-reauth.js";
import { createPlayerOneAuthHttpHandler, type PlayerOneAuthHttpHandler } from "./player-one-auth-http.js";
import {
  PLAYER_ONE_OIDC_COMPLETION_TTL_MS,
  createPlayerOneAuthService,
  type PlayerOneAuthService,
  type PlayerOnePlatformClaims,
} from "./player-one-auth-service.js";
import type { PlayerOneOidcClient } from "./player-one-oidc.js";

const REDIRECT_URI = "https://instance.example.test/api/auth/oidc/callback";
const VERIFIER = "page-verifier-for-the-backup-recheck-0123456789abcdef";
const CHALLENGE = deriveCodeChallenge(VERIFIER);

type Fake = PlayerOneOidcClient & {
  authorizations: Array<Parameters<PlayerOneOidcClient["buildAuthorizationUrl"]>[0]>;
  revoked: string[];
  claims: PlayerOnePlatformClaims;
};

let clock = 0;

function createFakeOidc(): Fake {
  let counter = 0;
  const fake: Fake = {
    redirectUris: [REDIRECT_URI],
    authorizations: [],
    revoked: [],
    claims: { sub: "guid-1", email: "ann@example.com", appRole: null, authTime: null },
    randomState: () => `state-${++counter}`,
    randomNonce: () => `nonce-${counter}`,
    randomCodeVerifier: () => `verifier-${counter}`,
    codeChallenge: async (verifier) => deriveCodeChallenge(verifier),
    probe: async () => ({ ready: true }),
    buildAuthorizationUrl: async (params) => {
      fake.authorizations.push(params);
      return `https://auth.example.test/connect/authorize?state=${params.state}`;
    },
    exchangeCode: async () => ({
      tokens: { refreshToken: "rt-recheck", idToken: "id-recheck", accessTokenExpiresAtMs: clock + 300_000 }, // secret-scan-ok: inert fixture
      claims: fake.claims,
    }),
    refresh: async () => ({ ok: false, refused: false, message: "unused" }),
    buildEndSessionUrl: async () => "https://auth.example.test/connect/logout",
    revoke: async (token) => {
      fake.revoked.push(token);
    },
    verifyPlatformToken: async () => ({ ok: false, reason: "unavailable", detail: "unused" }),
    offersTokenExchange: async () => false,
  };
  return fake;
}

async function get(handler: PlayerOneAuthHttpHandler, url: string): Promise<{ status: number; location: string }> {
  const { status, location } = await send(handler, "GET", url);
  return { status, location };
}

async function post(handler: PlayerOneAuthHttpHandler, url: string, body: unknown) {
  return await send(handler, "POST", url, JSON.stringify(body));
}

async function send(
  handler: PlayerOneAuthHttpHandler,
  method: string,
  url: string,
  rawBody = "",
): Promise<{ status: number; location: string; body: string }> {
  const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = rawBody
    ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(rawBody)) }
    : {};
  const headers: Record<string, string> = {};
  let body = "";
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value);
      return this;
    },
    end(chunk?: unknown) {
      if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
        body += chunk.toString();
      }
      return this;
    },
  } as unknown as ServerResponse;
  await handler(req, res);
  return { status: res.statusCode, location: headers.location ?? "", body };
}

describe("the fresh sign-in for a backup re-check", () => {
  let baseDir: string;
  let oidc: Fake;
  let service: PlayerOneAuthService;
  let handler: PlayerOneAuthHttpHandler;

  beforeEach(async () => {
    baseDir = mkdtempSync(path.join(tmpdir(), "platform-reauth-"));
    clock = 1_700_000_000_000;
    oidc = createFakeOidc();
    service = await createPlayerOneAuthService({
      env: {},
      platformSignIn: true,
      gatewayUrl: "wss://gateway.example.test",
      deviceBootstrapBaseDir: baseDir,
      now: () => clock,
      bootstrapIssuer: async () => "bootstrap",
    });
    handler = createPlayerOneAuthHttpHandler({ service, oidc, now: () => new Date(clock) });
  });

  afterEach(async () => {
    await service.whenSessionsPersisted();
    rmSync(baseDir, { recursive: true, force: true });
  });

  /** Start a re-check, have the person sign in `signedInAgoMs` after it began, and come back. */
  async function recheck(authTimeMs: number | null): Promise<URL> {
    const started = await get(handler, `/api/auth/oidc/start?code_challenge=${CHALLENGE}&purpose=reauth`);
    expect(started.status).toBe(302);
    const state = new URL(started.location).searchParams.get("state");
    clock += 20_000;
    oidc.claims = { ...oidc.claims, authTime: authTimeMs === null ? null : Math.floor(authTimeMs / 1000) };
    const back = await get(handler, `/api/auth/oidc/callback?code=auth-code&state=${state}`);
    expect(back.status).toBe(302);
    return new URL(back.location);
  }

  it("asks the auth server for credentials entered now, and only a re-check does", async () => {
    await get(handler, `/api/auth/oidc/start?code_challenge=${CHALLENGE}&purpose=reauth`);
    expect(oidc.authorizations[0]).toMatchObject({ prompt: "login", maxAge: 0 });
    await get(handler, `/api/auth/oidc/start?code_challenge=${CHALLENGE}`);
    expect(oidc.authorizations[1]?.maxAge).toBeUndefined();
    expect(oidc.authorizations[1]?.prompt).toBeUndefined();
  });

  it("refuses a purpose it does not know rather than relay it", async () => {
    for (const purpose of [
      "",
      "sign-in",
      "REAUTH",
      "reauth%00",
      "reauth%20",
      "reauth%26prompt%3Dnone",
      "r".repeat(5_000),
    ]) {
      const response = await get(handler, `/api/auth/oidc/start?code_challenge=${CHALLENGE}&purpose=${purpose}`);
      expect(response.status, purpose).toBe(400);
    }
    expect(oidc.authorizations).toHaveLength(0);
  });

  it("records a fresh sign-in under a one-time code, signs nobody in and keeps no platform token", async () => {
    const back = await recheck(clock + 5_000);
    expect(`${back.origin}${back.pathname}`).toBe("https://instance.example.test/login");
    expect(back.searchParams.get(PLATFORM_REAUTH_QUERY.challenge)).toBe(CHALLENGE);
    expect(back.searchParams.get("code")).toBeNull();
    const code = back.searchParams.get(PLATFORM_REAUTH_QUERY.code) ?? "";
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Not a sign-in: the code completes nothing, and the roster is untouched.
    expect(service.takeOidcCompletion(code)).toBeNull();
    expect(service.getUser("guid-1")).toBeNull();
    // The tokens the exchange handed over are revoked at once.
    await Promise.resolve();
    expect(oidc.revoked).toEqual(["rt-recheck"]);
    expect(service.takeOidcReauth(code)).toEqual({
      sub: "guid-1",
      role: "admin",
      challenge: CHALLENGE,
      createdAtMs: clock,
    });
  });

  it("proves nothing when the auth server does not say when the person signed in", async () => {
    const back = await recheck(null);
    expect(back.searchParams.get(PLATFORM_REAUTH_QUERY.error)).toBe("reauth_unsupported");
    expect(back.searchParams.get(PLATFORM_REAUTH_QUERY.code)).toBeNull();
    await Promise.resolve();
    expect(oidc.revoked).toEqual(["rt-recheck"]);
  });

  it("proves nothing when the sign-in it reports is older than the re-check", async () => {
    // A live session at the auth server, signed in an hour ago: the browser
    // went around the form, and the token says so.
    const back = await recheck(clock - 60 * 60 * 1000);
    expect(back.searchParams.get(PLATFORM_REAUTH_QUERY.error)).toBe("sign_in_failed");
    expect(back.searchParams.get(PLATFORM_REAUTH_QUERY.code)).toBeNull();
  });

  it("allows the auth server's clock its skew, and no more, with only a short allowance before the flow", async () => {
    const within = await recheck(clock - PLATFORM_REAUTH_EARLY_SKEW_MS + 1_000);
    expect(within.searchParams.get(PLATFORM_REAUTH_QUERY.code)).not.toBeNull();
    // A sign-in a little longer before the flow: a browser that went around the form.
    const before = await recheck(clock - PLATFORM_REAUTH_EARLY_SKEW_MS - 1_000);
    expect(before.searchParams.get(PLATFORM_REAUTH_QUERY.error)).toBe("sign_in_failed");
    const future = await recheck(clock + 20_000 + PLATFORM_REAUTH_LATE_SKEW_MS + 1_000);
    expect(future.searchParams.get(PLATFORM_REAUTH_QUERY.error)).toBe("sign_in_failed");
  });

  it("refuses an auth_time that is not a time, without failing the callback", async () => {
    for (const authTime of [1e13, 1.5, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const started = await get(handler, `/api/auth/oidc/start?code_challenge=${CHALLENGE}&purpose=reauth`);
      const state = new URL(started.location).searchParams.get("state");
      oidc.claims = { ...oidc.claims, authTime };
      const back = await get(handler, `/api/auth/oidc/callback?code=auth-code&state=${state}`);
      expect(back.status, String(authTime)).toBe(302);
      expect(new URL(back.location).searchParams.get(PLATFORM_REAUTH_QUERY.error), String(authTime)).toBe(
        "sign_in_failed",
      );
    }
  });

  it("spends a re-check flow's state once: the callback replayed meets nothing", async () => {
    const started = await get(handler, `/api/auth/oidc/start?code_challenge=${CHALLENGE}&purpose=reauth`);
    const state = new URL(started.location).searchParams.get("state");
    oidc.claims = { ...oidc.claims, authTime: Math.floor(clock / 1000) + 1 };
    const first = new URL((await get(handler, `/api/auth/oidc/callback?code=auth-code&state=${state}`)).location);
    expect(first.searchParams.get(PLATFORM_REAUTH_QUERY.code)).not.toBeNull();
    const replay = new URL((await get(handler, `/api/auth/oidc/callback?code=auth-code&state=${state}`)).location);
    expect(replay.searchParams.get("error")).toBe("state_invalid");
    expect(replay.searchParams.get(PLATFORM_REAUTH_QUERY.code)).toBeNull();
  });

  it("buys no session with a re-check code at the sign-in completion", async () => {
    const code = (await recheck(clock + 1_000)).searchParams.get(PLATFORM_REAUTH_QUERY.code) ?? "";
    const completed = await post(handler, "/api/auth/oidc/complete", {
      code,
      codeVerifier: VERIFIER,
      deviceId: "browser-9",
    });
    expect(completed.status).toBe(400);
    expect(completed.body).not.toContain("token");
    // And the re-check record is still there for the backup request it was minted for.
    expect(spendPlatformReauth({ service, proof: { code, codeVerifier: VERIFIER }, userId: "guid-1" })).toBe(true);
  });

  it("sends the auth server's refusal back to the re-check window, not the login form", async () => {
    const started = await get(handler, `/api/auth/oidc/start?code_challenge=${CHALLENGE}&purpose=reauth`);
    const state = new URL(started.location).searchParams.get("state");
    const back = new URL((await get(handler, `/api/auth/oidc/callback?error=access_denied&state=${state}`)).location);
    expect(back.searchParams.get(PLATFORM_REAUTH_QUERY.error)).toBe("access_denied");
    expect(back.searchParams.get(PLATFORM_REAUTH_QUERY.challenge)).toBe(CHALLENGE);
    expect(back.searchParams.get("error")).toBeNull();
  });

  it("lets a recorded sign-in be spent once, within two minutes, by the page that started it", async () => {
    const code = (await recheck(clock + 1_000)).searchParams.get(PLATFORM_REAUTH_QUERY.code) ?? "";
    const proof = { code, codeVerifier: VERIFIER };
    clock += PLAYER_ONE_OIDC_COMPLETION_TTL_MS + 1;
    expect(spendPlatformReauth({ service, proof, userId: "guid-1" })).toBe(false);

    const fresh = (await recheck(clock + 1_000)).searchParams.get(PLATFORM_REAUTH_QUERY.code) ?? "";
    expect(spendPlatformReauth({ service, proof: { code: fresh, codeVerifier: VERIFIER }, userId: "guid-1" })).toBe(
      true,
    );
    expect(spendPlatformReauth({ service, proof: { code: fresh, codeVerifier: VERIFIER }, userId: "guid-1" })).toBe(
      false,
    );
  });

  it("records the role the fresh token gives, so a demotion on the platform counts at once", async () => {
    oidc.claims = { ...oidc.claims, appRole: "member" };
    const code = (await recheck(clock + 1_000)).searchParams.get(PLATFORM_REAUTH_QUERY.code) ?? "";
    expect(spendPlatformReauth({ service, proof: { code, codeVerifier: VERIFIER }, userId: "guid-1" })).toBe(false);
  });
});
