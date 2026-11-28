import { getGlobalDispatcher } from "undici";
import { describe, expect, it, vi } from "vitest";
import {
  describeOAuthRefreshExchangeError,
  isTerminalOAuthRefreshExchangeError,
} from "../../src/agents/auth-profiles/oauth-refresh-failure.js";
import type { ResolvedOAuthCredential } from "../../src/agents/auth-profiles/types.js";
import { textFromUnknown } from "../../src/shared/unknown-text.js";
import {
  OPENAI_CODEX_PUBLIC_CLIENT_ID,
  OPENAI_CODEX_TOKEN_ENDPOINT,
  refreshOpenAICodexTokens,
} from "./codex-oauth-refresh.js";

// The Codex exchange at our own seam (#14). Every wire outcome must land in the
// bucket THE classifier assigns: this is the evidence the pi-ai dist patch used
// to smuggle out, now read off our own response.

const credential = {
  type: "oauth",
  provider: "openai-codex",
  access: "old-access",
  refresh: "old-refresh",
  expires: 1_700_000_000_000,
  accountId: "stored-account",
} satisfies ResolvedOAuthCredential;

function accessTokenFor(accountId: string | undefined): string {
  const claims = accountId ? { "https://api.openai.com/auth": { chatgpt_account_id: accountId } } : {};
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `header.${payload}.signature`;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function failure(response: Response): Promise<unknown> {
  const fetchFn = vi.fn(async () => response);
  return await refreshOpenAICodexTokens({ credential, fetchFn: fetchFn as never }).then(
    () => {
      throw new Error("expected the refresh to throw");
    },
    (error: unknown) => error,
  );
}

describe("refreshOpenAICodexTokens", () => {
  it("rotates with pi's wire contract and reads the account from the new token", async () => {
    const now = 1_700_000_000_000;
    const access = accessTokenFor("fresh-account");
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(textFromUnknown(url)).toBe(OPENAI_CODEX_TOKEN_ENDPOINT);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(Object.fromEntries(new URLSearchParams(textFromUnknown(init?.body)))).toEqual({
        grant_type: "refresh_token",
        refresh_token: "old-refresh",
        client_id: OPENAI_CODEX_PUBLIC_CLIENT_ID,
      });
      return jsonResponse(200, { access_token: access, refresh_token: "new-refresh", expires_in: 864_000 });
    });

    await expect(refreshOpenAICodexTokens({ credential, fetchFn: fetchFn as never, now })).resolves.toEqual({
      access,
      refresh: "new-refresh",
      // pi added no buffer for Codex; neither does the runtime.
      expires: now + 864_000_000,
      accountId: "fresh-account",
    });
  });

  it("keeps the rotated tokens when the new token carries no account claim", async () => {
    // OpenAI has already spent the old refresh token by now, so failing here
    // (as pi did) would strand the account.
    const access = accessTokenFor(undefined);
    const ok = vi.fn(async () =>
      jsonResponse(200, { access_token: access, refresh_token: "new-refresh", expires_in: 3600 }),
    );

    await expect(refreshOpenAICodexTokens({ credential, fetchFn: ok as never })).resolves.toMatchObject({
      access,
      refresh: "new-refresh",
      accountId: "stored-account",
    });
    const { accountId: _dropped, ...withoutAccount } = credential;
    const refreshed = await refreshOpenAICodexTokens({
      credential: withoutAccount as ResolvedOAuthCredential, // secret-scan-ok: synthetic test credential
      fetchFn: ok as never,
    });
    expect(refreshed).toMatchObject({ access, refresh: "new-refresh" });
    expect(refreshed).not.toHaveProperty("accountId");
  });

  it("never changes the process-wide dispatcher, even with a proxy in the environment", async () => {
    // A proxy dispatcher installed here would route every later request, not
    // just this one (#14 review).
    const before = getGlobalDispatcher();
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("https_proxy", "http://127.0.0.1:9");
    try {
      const rotated = { access_token: accessTokenFor("a"), refresh_token: "r", expires_in: 3600 }; // secret-scan-ok: synthetic grant
      const fetchFn = vi.fn(async () => jsonResponse(200, rotated));
      await refreshOpenAICodexTokens({ credential, fetchFn: fetchFn as never });
      expect(getGlobalDispatcher()).toBe(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    {
      shape: "OpenAI's nested error with an expired refresh token",
      status: 401,
      body: {
        error: {
          message: "Your refresh token has expired. Please log out and sign in again.",
          type: "invalid_request_error",
          param: null,
          code: "refresh_token_expired",
        },
      },
      code: "refresh_token_expired",
    },
    {
      shape: "the #480 dead-token verdict",
      status: 401,
      body: {
        error: { message: "Invalid refresh token", type: "invalid_request_error", code: "invalid_refresh_token" },
      },
      code: "invalid_refresh_token",
    },
    {
      shape: "a reused rotating token",
      status: 401,
      body: { error: { type: "invalid_request_error", code: "refresh_token_reused" } },
      code: "refresh_token_reused",
    },
    {
      shape: "the RFC 6749 invalid_grant",
      status: 400,
      body: { error: "invalid_grant", error_description: "Refresh token revoked" },
      code: "invalid_grant",
    },
  ])("classifies $shape as terminal with exact evidence", async ({ status, body, code }) => {
    const error = await failure(jsonResponse(status, body));
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(describeOAuthRefreshExchangeError(error)).toEqual({ code, httpStatus: status });
    // The provider's prose never reaches the error that gets logged.
    expect((error as Error).message).not.toMatch(/expired|revoked|Invalid refresh/i);
  });

  it("keeps an uncoded rejection, throttling and server failures transient", async () => {
    const envelopeOnly = await failure(jsonResponse(401, { error: { type: "invalid_request_error" } }));
    expect(isTerminalOAuthRefreshExchangeError(envelopeOnly)).toBe(false);

    const throttled = await failure(new Response("slow down", { status: 429 }));
    expect(isTerminalOAuthRefreshExchangeError(throttled)).toBe(false);
    expect(describeOAuthRefreshExchangeError(throttled)).toEqual({ code: "rate_limited", httpStatus: 429 });

    const unavailable = await failure(new Response("<html>bad gateway</html>", { status: 502 }));
    expect(isTerminalOAuthRefreshExchangeError(unavailable)).toBe(false);
    expect(describeOAuthRefreshExchangeError(unavailable)).toEqual({ code: "provider_unavailable", httpStatus: 502 });
  });

  it("keeps a network failure transient", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const error = await refreshOpenAICodexTokens({ credential, fetchFn: fetchFn as never }).catch(
      (cause: unknown) => cause,
    );
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(describeOAuthRefreshExchangeError(error).code).toBe("network_error");
  });

  it("treats an unusable 2xx as consumed, because OpenAI rotates the token", async () => {
    const noRefreshGrant = { access_token: accessTokenFor("a"), expires_in: 3600 }; // secret-scan-ok: synthetic grant
    const missingRefresh = await failure(jsonResponse(200, noRefreshGrant));
    expect(isTerminalOAuthRefreshExchangeError(missingRefresh)).toBe(true);
    expect(describeOAuthRefreshExchangeError(missingRefresh).code).toBe("missing_refresh_token");

    const notJson = await failure(
      new Response("{truncated", { status: 200, headers: { "content-type": "application/json" } }),
    );
    expect(isTerminalOAuthRefreshExchangeError(notJson)).toBe(true);
    expect(describeOAuthRefreshExchangeError(notJson).code).toBe("invalid_response_json");

    // A captive portal's page is not OpenAI's answer, so nothing was spent.
    const portal = await failure(new Response("<html>gateway</html>", { status: 200 }));
    expect(isTerminalOAuthRefreshExchangeError(portal)).toBe(false);
  });
});
