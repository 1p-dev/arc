import { afterEach, describe, expect, it, vi } from "vitest";
import { isTerminalOAuthRefreshExchangeError } from "../../src/agents/auth-profiles/oauth-refresh-failure.js";
import { refreshXaiOAuthCredential } from "./xai-oauth.js";

const expiredCredential = {
  type: "oauth" as const,
  provider: "xai",
  access: "old-access-token",
  refresh: "old-refresh-token",
  expires: 1,
};

async function captureRefreshError(): Promise<unknown> {
  try {
    await refreshXaiOAuthCredential(expiredCredential);
  } catch (error) {
    return error;
  }
  throw new Error("expected xAI OAuth refresh to fail");
}

describe("refreshXaiOAuthCredential", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("preserves a healthy rotating refresh response", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token_endpoint: "https://auth.x.ai/oauth2/token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "example-new-access-token",
            refresh_token: "example-new-refresh-token",
            expires_in: 3600,
          }),
          { status: 200 },
        ),
      );

    await expect(refreshXaiOAuthCredential(expiredCredential)).resolves.toMatchObject({
      access: "example-new-access-token",
      refresh: "example-new-refresh-token",
    });
  });

  it("threads the coordinator abort signal through discovery and token exchange", async () => {
    const controller = new AbortController();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ token_endpoint: "https://auth.x.ai/oauth2/token" }))
      .mockResolvedValueOnce(
        Response.json({
          access_token: "example-new-access-token",
          refresh_token: "example-new-refresh-token",
          expires_in: 3600,
        }),
      );
    globalThis.fetch = fetchMock;

    await refreshXaiOAuthCredential(expiredCredential, controller.signal);

    const requestSignals = fetchMock.mock.calls.map(([, init]) => init?.signal);
    expect(requestSignals).toHaveLength(2);
    expect(requestSignals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    controller.abort();
    expect(requestSignals.every((signal) => signal?.aborted)).toBe(true);
  });

  it("marks an unusable successful token response as consumed", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token_endpoint: "https://auth.x.ai/oauth2/token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));

    await expect(refreshXaiOAuthCredential(expiredCredential)).rejects.toMatchObject({
      oauthRefreshCredentialConsumed: true,
    });
  });

  it("marks a successful response without a usable expiry as consumed", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token_endpoint: "https://auth.x.ai/oauth2/token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "example-opaque-access-token",
            refresh_token: "example-new-refresh-token",
          }),
          { status: 200 },
        ),
      );

    await expect(refreshXaiOAuthCredential(expiredCredential)).rejects.toMatchObject({
      oauthRefreshCredentialConsumed: true,
    });
  });

  it("keeps discovery rejection transient even when its body claims invalid_grant", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      Response.json(
        {
          error: "invalid_grant",
          error_description: "refresh token expired",
        },
        { status: 503 },
      ),
    );

    const error = await captureRefreshError();

    expect(error).toMatchObject({
      oauthRefreshStage: "pre_exchange",
      status: 503,
      oauthErrorCode: "invalid_grant",
      oauthRefreshCredentialRejected: false,
    });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(String(error)).not.toContain("refresh token expired");
  });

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
  ] as const)("keeps token rejection transient for %s", async (_label, response, code) => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ token_endpoint: "https://auth.x.ai/oauth2/token" }))
      .mockResolvedValueOnce(response);

    const error = await captureRefreshError();

    expect(error).toMatchObject({
      oauthRefreshStage: "credential_exchange",
      status: 400,
      oauthRefreshCredentialRejected: false,
      ...(code ? { oauthErrorCode: code } : {}),
    });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(String(error)).not.toContain("invalid_grant");
  });

  it("marks an exact token-endpoint invalid_grant code terminal", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ token_endpoint: "https://auth.x.ai/oauth2/token" }))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: "invalid_grant",
            error_description: "credential rejected",
          },
          { status: 400 },
        ),
      );

    const error = await captureRefreshError();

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
