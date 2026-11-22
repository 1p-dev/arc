import { describe, expect, it, vi } from "vitest";
import { textFromUnknown } from "../shared/unknown-text.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import { refreshGitHubCopilotTokens } from "./github-copilot-oauth-refresh.js";
import { refreshCopilotUserToken } from "./github-copilot-user-token-refresh.js";
import { OAuthRefreshRejectedError, OAuthRefreshResponseError } from "./oauth-refresh-exchange.js";
import { COPILOT_OAUTH_CLIENT_ID } from "./providers/github-copilot-api.js";
import { GITHUB_OAUTH_TOKEN_URL } from "./providers/github-copilot-device-flow.js";

/**
 * Refreshing a "Sign in with GitHub" for GitHub Copilot: Arc's OAuth App's eight-hour user token is traded at GitHub's
 * token endpoint for a new pair, rotating, with no client secret. Pinned: the request; the rotated pair kept; GitHub's
 * refusal (HTTP 200 with `bad_refresh_token`, for a token expired, revoked, spent or made for another app) read as a
 * dead credential the person signs in again for; an answer with no new refresh token refused; and only a sign-in made
 * with Arc's app takes this path, an older Copilot sign-in keeping its token exchange.
 */

const signIn = {
  type: "oauth",
  provider: "github-copilot",
  access: "ghu_old", // secret-scan-ok: synthetic token
  refresh: "ghr_old", // secret-scan-ok: synthetic token
  expires: 1_700_000_000_000,
  clientId: COPILOT_OAUTH_CLIENT_ID,
} satisfies ResolvedOAuthCredential;

/** A Copilot token as pi's exchange answers it. */
const EXCHANGED = "tid=new;proxy-ep=proxy.individual.githubcopilot.com;"; // secret-scan-ok: synthetic token

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error("expected the refresh to throw");
    },
    (error: unknown) => error,
  );
}

describe("refreshCopilotUserToken", () => {
  it("trades the refresh token at GitHub's token endpoint with Arc's client id and no secret", async () => {
    const now = () => 1_800_000_000_000;
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(textFromUnknown(url)).toBe(GITHUB_OAUTH_TOKEN_URL);
      expect(init?.method).toBe("POST");
      expect(Object.fromEntries(new URLSearchParams(init?.body as URLSearchParams | undefined))).toEqual({
        client_id: COPILOT_OAUTH_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: "ghr_old", // secret-scan-ok: synthetic token
      });
      return jsonResponse(200, {
        access_token: "ghu_new", // secret-scan-ok: synthetic token
        refresh_token: "ghr_new", // secret-scan-ok: synthetic token
        expires_in: 28_800,
        refresh_token_expires_in: 15_811_200,
        token_type: "bearer",
      });
    });
    await expect(refreshCopilotUserToken({ credential: signIn, fetchFn: fetchFn as never, now })).resolves.toEqual({
      access: "ghu_new", // secret-scan-ok: synthetic token
      // GitHub rotates: the new refresh token replaces the spent one.
      refresh: "ghr_new", // secret-scan-ok: synthetic token
      expires: 1_800_000_000_000 + 28_800_000 - 5 * 60 * 1000,
    });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it("reads GitHub's refusal of a refresh token as a dead credential, whatever made it unusable", async () => {
    // Expired, revoked, already spent, or issued to another app's client id: GitHub says bad_refresh_token.
    const error = await thrown(
      refreshCopilotUserToken({
        credential: signIn,
        fetchFn: (async () =>
          jsonResponse(200, {
            error: "bad_refresh_token",
            error_description: "The refresh token passed is incorrect or expired.",
          })) as never,
      }),
    );
    expect(error).toBeInstanceOf(OAuthRefreshRejectedError);
    expect(error).toMatchObject({ oauthErrorCode: "invalid_grant", oauthRefreshCredentialRejected: true });
    expect(String((error as Error).message)).not.toContain("ghr_old");
  });

  it("reads another of GitHub's errors as a refusal that is not the credential's death", async () => {
    const error = await thrown(
      refreshCopilotUserToken({
        credential: signIn,
        fetchFn: (async () => jsonResponse(200, { error: "unsupported_grant_type" })) as never,
      }),
    );
    expect(error).toMatchObject({ oauthRefreshCredentialRejected: false });
  });

  it("refuses an answer with no new refresh token, since the old one is spent", async () => {
    const error = await thrown(
      refreshCopilotUserToken({
        credential: signIn,
        fetchFn: (async () => jsonResponse(200, { access_token: "ghu_new", expires_in: 28_800 })) as never, // secret-scan-ok: synthetic token
      }),
    );
    expect(error).toBeInstanceOf(OAuthRefreshResponseError);
  });
});

describe("refreshGitHubCopilotTokens", () => {
  it("refreshes a sign-in made with Arc's app at GitHub's token endpoint", async () => {
    const fetchFn = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        jsonResponse(200, { access_token: "ghu_new", refresh_token: "ghr_new", expires_in: 28_800 }), // secret-scan-ok: synthetic token
    );
    await refreshGitHubCopilotTokens({ credential: signIn, fetchFn: fetchFn as never });
    expect(textFromUnknown(fetchFn.mock.calls[0]?.[0])).toBe(GITHUB_OAUTH_TOKEN_URL);
  });

  it("keeps the token exchange for a Copilot sign-in made with any other app, or with none named", async () => {
    for (const clientId of [undefined, "Iv1.b507a08c87ecfe98", `${COPILOT_OAUTH_CLIENT_ID} `]) {
      const fetchFn = vi.fn(
        async (_input: string | URL | Request, _init?: RequestInit) =>
          jsonResponse(200, {
            token: EXCHANGED,
            expires_at: 1_800_000_000,
          }),
      );
      const { clientId: _arc, ...unnamed } = signIn;
      const credential: ResolvedOAuthCredential = clientId === undefined ? unnamed : { ...unnamed, clientId }; // secret-scan-ok: synthetic credential
      await refreshGitHubCopilotTokens({ credential, fetchFn: fetchFn as never });
      expect(textFromUnknown(fetchFn.mock.calls[0]?.[0])).toBe("https://api.github.com/copilot_internal/v2/token");
    }
  });
});
