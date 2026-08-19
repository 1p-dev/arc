import { describe, expect, it, vi } from "vitest";
import { isTerminalOAuthRefreshExchangeError } from "./auth-profiles/oauth-refresh-failure.js";
import {
  generateChutesPkce,
  parseOAuthCallbackInput,
  refreshChutesTokens,
} from "./chutes-oauth.js";

const expiredCredential = {
  access: "at_old",
  refresh: "rt_old",
  expires: 1,
  clientId: "cid_test",
};

async function captureRefreshError(response: Response): Promise<unknown> {
  try {
    await refreshChutesTokens({
      credential: expiredCredential, // secret-scan-ok: synthetic test credential
      fetchFn: vi.fn(async () => response) as typeof fetch,
    });
  } catch (error) {
    return error;
  }
  throw new Error("expected Chutes OAuth refresh to fail");
}

describe("parseOAuthCallbackInput", () => {
  it("rejects code-only input (state required)", () => {
    const parsed = parseOAuthCallbackInput("abc123", "expected-state");
    expect(parsed).toEqual({
      error: "Paste the full redirect URL (must include code + state).",
    });
  });

  it("accepts full redirect URL when state matches", () => {
    const parsed = parseOAuthCallbackInput(
      "http://127.0.0.1:1456/oauth-callback?code=abc123&state=expected-state",
      "expected-state",
    );
    expect(parsed).toEqual({ code: "abc123", state: "expected-state" });
  });

  it("accepts querystring-only input when state matches", () => {
    const parsed = parseOAuthCallbackInput("code=abc123&state=expected-state", "expected-state");
    expect(parsed).toEqual({ code: "abc123", state: "expected-state" });
  });

  it("rejects missing state", () => {
    const parsed = parseOAuthCallbackInput(
      "http://127.0.0.1:1456/oauth-callback?code=abc123",
      "expected-state",
    );
    expect(parsed).toEqual({
      error: "Missing 'state' parameter. Paste the full redirect URL.",
    });
  });

  it("rejects state mismatch", () => {
    const parsed = parseOAuthCallbackInput(
      "http://127.0.0.1:1456/oauth-callback?code=abc123&state=evil",
      "expected-state",
    );
    expect(parsed).toEqual({
      error: "OAuth state mismatch - possible CSRF attack. Please retry login.",
    });
  });
});

describe("generateChutesPkce", () => {
  it("returns verifier and challenge", () => {
    const pkce = generateChutesPkce();
    expect(pkce.verifier).toMatch(/^[0-9a-f]{64}$/);
    expect(pkce.challenge).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("refreshChutesTokens", () => {
  it.each([
    ["invalid JSON", () => new Response("not-json", { status: 200 })],
    [
      "missing access token",
      () =>
        Response.json({
          refresh_token: "rt_rotated",
          expires_in: 3600,
        }),
    ],
    [
      "invalid refresh token",
      () =>
        Response.json({
          access_token: "at_new",
          refresh_token: 42,
          expires_in: 3600,
        }),
    ],
    [
      "invalid expiry",
      () =>
        Response.json({
          access_token: "at_new",
          refresh_token: "rt_rotated",
          expires_in: 0,
        }),
    ],
    [
      "missing expiry",
      () =>
        Response.json({
          access_token: "at_new",
          refresh_token: "rt_rotated",
        }),
    ],
  ] as const)(
    "marks a 2xx %s response as having consumed the refresh credential",
    async (_name, reply) => {
      const fetchFn = vi.fn(async () => reply());

      await expect(
        refreshChutesTokens({
          credential: expiredCredential, // secret-scan-ok: synthetic test credential
          fetchFn: fetchFn as typeof fetch,
        }),
      ).rejects.toMatchObject({ oauthRefreshCredentialConsumed: true });
    },
  );

  it.each([
    [
      "a different exact code with misleading prose",
      Response.json(
        {
          error: "temporarily_unavailable",
          error_description: "invalid_grant: refresh token expired",
        },
        { status: 400 },
      ),
      "temporarily_unavailable",
    ],
    [
      "a non-JSON body",
      new Response("invalid_grant: refresh token expired", { status: 400 }),
      undefined,
    ],
    ["a bare forbidden response", new Response("", { status: 403 }), undefined],
  ] as const)("keeps token rejection transient for %s", async (_label, response, code) => {
    const error = await captureRefreshError(response);

    expect(error).toMatchObject({
      oauthRefreshStage: "credential_exchange",
      status: response.status,
      oauthRefreshCredentialRejected: false,
      ...(code ? { oauthErrorCode: code } : {}),
    });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(String(error)).not.toContain("invalid_grant");
  });

  it("marks an exact invalid_grant code terminal", async () => {
    const error = await captureRefreshError(
      Response.json(
        {
          error: "invalid_grant",
          error_description: "credential rejected",
        },
        { status: 400 },
      ),
    );

    expect(error).toMatchObject({
      oauthRefreshStage: "credential_exchange",
      status: 400,
      oauthErrorCode: "invalid_grant",
      oauthRefreshCredentialRejected: true,
    });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(String(error)).not.toContain("credential rejected");
  });
});
