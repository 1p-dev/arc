import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  toAuth: vi.fn(),
}));

// xAI is the vehicle for the generic cases: its refresh is owned by the xai
// plugin, and pi's flow is only this fallback. The runtime owns Anthropic's and
// Codex's refresh, so pi's flow refuses them (pi-oauth-refresh-guard.test.ts).
vi.mock("@earendil-works/pi-ai/providers/xai", () => ({
  xaiProvider: () => ({
    auth: {
      oauth: {
        refresh: mocks.refresh,
        toAuth: mocks.toAuth,
      },
    },
  }),
}));

vi.mock("@earendil-works/pi-ai/providers/openrouter", () => ({
  openrouterProvider: () => {
    throw new Error("OpenRouter provider module unavailable");
  },
}));

import { describeOAuthRefreshExchangeError } from "./auth-profiles/oauth-refresh-failure.js";
import { __testing, refreshPiOAuthCredential } from "./pi-native-providers.js";

const PI_OAUTH_REFRESH_FAILURE = Symbol.for("player-one.pi-oauth-refresh-failure.v1");

function stagedRefreshError(params: {
  stage: "pre_exchange" | "credential_exchange" | "post_exchange";
  response: "none" | "rejected" | "credential_rejected" | "invalid_success";
  status?: number;
  oauthErrorCode?: string;
  message?: string;
}): Error {
  const error = new Error(params.message ?? "OAuth refresh failed");
  Object.assign(error, {
    [PI_OAUTH_REFRESH_FAILURE]: {
      stage: params.stage,
      response: params.response,
      ...(params.status === undefined ? {} : { status: params.status }),
      ...(params.oauthErrorCode === undefined ? {} : { oauthErrorCode: params.oauthErrorCode }),
    },
  });
  return error;
}

describe("refreshPiOAuthCredential", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the rotated credential without a fallible post-exchange derivation", async () => {
    const expires = Date.now() + 60 * 60_000;
    mocks.refresh.mockResolvedValueOnce({
      type: "oauth",
      access: "example-rotated-access-token",
      refresh: "rotated-refresh-token",
      expires,
      accountId: "account-from-refresh",
    });
    mocks.toAuth.mockRejectedValueOnce(new Error("toAuth must not run after a rotation"));

    await expect(
      refreshPiOAuthCredential("xai", {
        access: "old-access-token",
        refresh: "one-time-refresh-token",
        expires: Date.now() - 60_000,
      }),
    ).resolves.toEqual({
      apiKey: "example-rotated-access-token",
      newCredentials: {
        access: "example-rotated-access-token",
        refresh: "rotated-refresh-token",
        expires,
        accountId: "account-from-refresh",
      },
    });
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.toAuth).not.toHaveBeenCalled();
  });

  it("surfaces a native provider load failure instead of reporting no refresh handler", async () => {
    const error = await refreshPiOAuthCredential("openrouter", {
      access: "old-access-token",
      refresh: "one-time-refresh-token",
      expires: Date.now() - 60_000,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({ message: "openrouter OAuth refresh provider could not be loaded" });
    expect(error).not.toHaveProperty("oauthRefreshCredentialConsumed");
    expect(error).not.toHaveProperty("oauthRefreshCredentialRejected");
  });

  it.each([
    ["xai", new Error("Invalid xAI OAuth response field: access_token")],
    ["xai", new Error("xAI OAuth returned invalid JSON (HTTP 200)")],
  ])("recognizes a consumed malformed 2xx for %s", (provider, error) => {
    expect(__testing.isConsumedPiOAuthRefreshError(provider, error)).toBe(true);
  });

  it("marks a malformed successful token response as consumed", async () => {
    mocks.refresh.mockRejectedValueOnce(new Error("xAI OAuth returned invalid JSON (HTTP 200)"));

    await expect(
      refreshPiOAuthCredential("xai", {
        access: "old-access-token",
        refresh: "one-time-refresh-token",
        expires: Date.now() - 60_000,
      }),
    ).rejects.toMatchObject({ oauthRefreshCredentialConsumed: true });
  });

  it("rejects invalid rotated credentials without reopening the old token", async () => {
    mocks.refresh.mockResolvedValueOnce({
      type: "oauth",
      access: "",
      refresh: "rotated-refresh-token",
      expires: Date.now() + 60 * 60_000,
    });

    await expect(
      refreshPiOAuthCredential("xai", {
        access: "old-access-token",
        refresh: "one-time-refresh-token",
        expires: Date.now() - 60_000,
      }),
    ).rejects.toMatchObject({ oauthRefreshCredentialConsumed: true });
  });

  it("retains an existing refresh token when a valid response omits a replacement", async () => {
    const expires = Date.now() + 60 * 60_000;
    mocks.refresh.mockResolvedValueOnce({
      type: "oauth",
      access: "example-rotated-access-token",
      expires,
    });

    await expect(
      refreshPiOAuthCredential("xai", {
        access: "old-access-token",
        refresh: "existing-refresh-token",
        expires: Date.now() - 60_000,
      }),
    ).resolves.toEqual({
      apiKey: "example-rotated-access-token",
      newCredentials: {
        access: "example-rotated-access-token",
        refresh: "existing-refresh-token",
        expires,
      },
    });
  });

  it("marks an already-expired successful response as consumed", async () => {
    mocks.refresh.mockResolvedValueOnce({
      type: "oauth",
      access: "rotated-access-token",
      refresh: "rotated-refresh-token",
      expires: Date.now() - 1,
    });

    await expect(
      refreshPiOAuthCredential("xai", {
        access: "old-access-token",
        refresh: "one-time-refresh-token",
        expires: Date.now() - 60_000,
      }),
    ).rejects.toMatchObject({ oauthRefreshCredentialConsumed: true });
  });

  it("preserves exact provider rejection evidence on the gateway error", async () => {
    mocks.refresh.mockRejectedValueOnce(
      stagedRefreshError({
        stage: "credential_exchange",
        response: "rejected",
        status: 400,
        oauthErrorCode: "invalid_grant",
      }),
    );

    const error = await refreshPiOAuthCredential("xai", {
      access: "old-xai-token",
      refresh: "xai-refresh-token",
      expires: Date.now() - 60_000,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      oauthRefreshCredentialRejected: true,
      oauthRefreshStage: "credential_exchange",
      status: 400,
      oauthErrorCode: "invalid_grant",
    });
    expect(describeOAuthRefreshExchangeError(error)).toEqual({
      code: "invalid_grant",
      httpStatus: 400,
    });
  });
});
