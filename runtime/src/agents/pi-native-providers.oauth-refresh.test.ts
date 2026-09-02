import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  toAuth: vi.fn(),
  githubRefresh: vi.fn(),
  kimiRefresh: vi.fn(),
  radiusRefresh: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/providers/openai-codex", () => ({
  openaiCodexProvider: () => ({
    auth: {
      oauth: {
        refresh: mocks.refresh,
        toAuth: mocks.toAuth,
      },
    },
  }),
}));

vi.mock("@earendil-works/pi-ai/providers/github-copilot", () => ({
  githubCopilotProvider: () => ({
    auth: {
      oauth: {
        refresh: mocks.githubRefresh,
      },
    },
  }),
}));

vi.mock("@earendil-works/pi-ai/providers/kimi-coding", () => ({
  kimiCodingProvider: () => ({
    auth: {
      oauth: {
        refresh: mocks.kimiRefresh,
      },
    },
  }),
}));

vi.mock("@earendil-works/pi-ai/providers/radius", () => ({
  radiusProvider: () => ({
    auth: {
      oauth: {
        refresh: mocks.radiusRefresh,
      },
    },
  }),
}));

vi.mock("@earendil-works/pi-ai/providers/xai", () => ({
  xaiProvider: () => {
    throw new Error("xAI provider module unavailable");
  },
}));

import {
  describeOAuthRefreshExchangeError,
  isTerminalOAuthRefreshExchangeError,
} from "./auth-profiles/oauth-refresh-failure.js";
import { __testing, refreshPiOAuthCredential } from "./pi-native-providers.js";

const PI_OAUTH_REFRESH_FAILURE = Symbol.for("openclaw.pi-oauth-refresh-failure.v1");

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
    mocks.toAuth.mockRejectedValueOnce(new Error("Failed to extract accountId from token"));

    await expect(
      refreshPiOAuthCredential("openai-codex", {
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
    const error = await refreshPiOAuthCredential("xai", {
      access: "old-access-token",
      refresh: "one-time-refresh-token",
      expires: Date.now() - 60_000,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({ message: "xai OAuth refresh provider could not be loaded" });
    expect(error).not.toHaveProperty("oauthRefreshCredentialConsumed");
    expect(error).not.toHaveProperty("oauthRefreshCredentialRejected");
  });

  it.each([
    ["anthropic", new Error("Anthropic token refresh returned invalid JSON")],
    ["openai-codex", new SyntaxError("Unexpected end of JSON input")],
    ["xai", new Error("Invalid xAI OAuth response field: access_token")],
    ["xai", new Error("xAI OAuth returned invalid JSON (HTTP 200)")],
  ])("recognizes a consumed malformed 2xx for %s", (provider, error) => {
    expect(__testing.isConsumedPiOAuthRefreshError(provider, error)).toBe(true);
  });

  it.each(["kimi-coding", "radius"])(
    "marks only an invalid successful %s token exchange as consumed",
    (provider) => {
      const tokenResponse = stagedRefreshError({
        stage: "credential_exchange",
        response: "invalid_success",
        status: 200,
      });
      const discoveryResponse = stagedRefreshError({
        stage: "pre_exchange",
        response: "invalid_success",
        status: 200,
      });

      expect(__testing.isConsumedPiOAuthRefreshError(provider, tokenResponse)).toBe(true);
      expect(__testing.isConsumedPiOAuthRefreshError(provider, discoveryResponse)).toBe(false);
      expect(
        __testing.isConsumedPiOAuthRefreshError(
          provider,
          new SyntaxError("Unexpected token < in JSON"),
        ),
      ).toBe(false);
    },
  );

  it("marks a malformed successful token response as consumed", async () => {
    mocks.refresh.mockRejectedValueOnce(new SyntaxError("Unexpected end of JSON input"));

    await expect(
      refreshPiOAuthCredential("openai-codex", {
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
      refreshPiOAuthCredential("openai-codex", {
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
      refreshPiOAuthCredential("openai-codex", {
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
      refreshPiOAuthCredential("openai-codex", {
        access: "old-access-token",
        refresh: "one-time-refresh-token",
        expires: Date.now() - 60_000,
      }),
    ).rejects.toMatchObject({ oauthRefreshCredentialConsumed: true });
  });

  it("marks a GitHub Copilot 401 as a rejected stable credential", async () => {
    mocks.githubRefresh.mockRejectedValueOnce(
      stagedRefreshError({
        stage: "credential_exchange",
        response: "credential_rejected",
        status: 401,
      }),
    );

    await expect(
      refreshPiOAuthCredential("github-copilot", {
        access: "old-copilot-token",
        refresh: "github-oauth-token",
        expires: Date.now() - 60_000,
      }),
    ).rejects.toMatchObject({ oauthRefreshCredentialRejected: true });
    expect(
      __testing.isRejectedPiOAuthRefreshCredential(
        "github-copilot",
        stagedRefreshError({
          stage: "post_exchange",
          response: "rejected",
          status: 401,
        }),
      ),
    ).toBe(false);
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

    const error = await refreshPiOAuthCredential("openai-codex", {
      access: "old-codex-token",
      refresh: "codex-refresh-token",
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

  it("does not reject GitHub credentials for a secondary models 401", async () => {
    const secondaryFailure = stagedRefreshError({
      stage: "post_exchange",
      response: "rejected",
      status: 401,
    });
    mocks.githubRefresh.mockRejectedValueOnce(secondaryFailure);

    const error = await refreshPiOAuthCredential("github-copilot", {
      access: "old-copilot-token",
      refresh: "github-oauth-token",
      expires: Date.now() - 60_000,
    }).catch((cause: unknown) => cause);

    expect(error).toBe(secondaryFailure);
    expect(error).not.toHaveProperty("oauthRefreshCredentialRejected");
  });

  it("keeps a bare Kimi 403 transient but rejects explicit dead-refresh evidence", async () => {
    const bareForbidden = stagedRefreshError({
      stage: "credential_exchange",
      response: "rejected",
      status: 403,
    });
    mocks.kimiRefresh.mockRejectedValueOnce(bareForbidden);

    const transient = await refreshPiOAuthCredential("kimi-coding", {
      access: "old-kimi-token",
      refresh: "kimi-refresh-token",
      expires: Date.now() - 60_000,
    }).catch((cause: unknown) => cause);
    expect(transient).toBe(bareForbidden);
    expect(transient).not.toHaveProperty("oauthRefreshCredentialRejected");

    mocks.kimiRefresh.mockRejectedValueOnce(
      stagedRefreshError({
        stage: "credential_exchange",
        response: "credential_rejected",
        status: 403,
      }),
    );
    await expect(
      refreshPiOAuthCredential("kimi-coding", {
        access: "old-kimi-token",
        refresh: "kimi-refresh-token",
        expires: Date.now() - 60_000,
      }),
    ).rejects.toMatchObject({ oauthRefreshCredentialRejected: true });
  });
});

describe("pinned pi-ai OAuth refresh-stage patch", () => {
  const originalFetch = globalThis.fetch;
  const originalKimiOauthHost = process.env.KIMI_CODE_OAUTH_HOST;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalKimiOauthHost === undefined) {
      delete process.env.KIMI_CODE_OAUTH_HOST;
    } else {
      process.env.KIMI_CODE_OAUTH_HOST = originalKimiOauthHost;
    }
    vi.restoreAllMocks();
  });

  async function loadActualRefreshFlow(provider: "anthropic" | "openai-codex") {
    if (provider === "anthropic") {
      const { anthropicProvider } = await vi.importActual<
        typeof import("@earendil-works/pi-ai/providers/anthropic")
      >("@earendil-works/pi-ai/providers/anthropic");
      return anthropicProvider().auth.oauth!;
    }
    const { openaiCodexProvider } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/providers/openai-codex")
    >("@earendil-works/pi-ai/providers/openai-codex");
    return openaiCodexProvider().auth.oauth!;
  }

  async function refreshThroughGateway(params: {
    provider: "anthropic" | "openai-codex";
    body: string;
  }): Promise<unknown> {
    const flow = await loadActualRefreshFlow(params.provider);
    if (params.provider === "openai-codex") {
      mocks.refresh.mockImplementationOnce(async (credential) => await flow.refresh(credential));
    }
    globalThis.fetch = vi.fn(
      async () =>
        new Response(params.body, {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
    return await refreshPiOAuthCredential(params.provider, {
      access: `expired-${params.provider}-token`,
      refresh: `${params.provider}-refresh-token`,
      expires: Date.now() - 60_000,
    }).catch((cause: unknown) => cause);
  }

  it.each([
    {
      provider: "anthropic" as const,
      body: JSON.stringify({
        type: "error",
        error: { type: "invalid_grant", message: "Refresh token rejected" },
      }),
    },
    {
      provider: "openai-codex" as const,
      body: JSON.stringify({
        error: "invalid_grant",
        error_description: "Refresh token rejected",
      }),
    },
  ])("preserves an exact $provider invalid_grant response", async ({ provider, body }) => {
    const error = await refreshThroughGateway({ provider, body });

    expect(error).toMatchObject({
      oauthRefreshCredentialRejected: true,
      oauthRefreshStage: "credential_exchange",
      status: 400,
      oauthErrorCode: "invalid_grant",
    });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(describeOAuthRefreshExchangeError(error)).toEqual({
      code: "invalid_grant",
      httpStatus: 400,
    });
    expect(__testing.readPiOAuthRefreshFailureMetadata((error as Error).cause)).toEqual({
      stage: "credential_exchange",
      response: "rejected",
      status: 400,
      oauthErrorCode: "invalid_grant",
    });
  });

  it.each([
    {
      provider: "anthropic" as const,
      body: JSON.stringify({ error: { message: "invalid_grant: refresh token rejected" } }),
      shape: "nested prose",
    },
    {
      provider: "anthropic" as const,
      body: "invalid_grant: refresh token rejected",
      shape: "plain response body",
    },
    {
      provider: "openai-codex" as const,
      body: JSON.stringify({ error: { message: "invalid_grant: refresh token rejected" } }),
      shape: "nested prose",
    },
    {
      provider: "openai-codex" as const,
      body: "invalid_grant: refresh token rejected",
      shape: "plain response body",
    },
  ])("keeps $provider $shape transient without an exact code field", async ({ provider, body }) => {
    const error = await refreshThroughGateway({ provider, body });

    expect(error).not.toHaveProperty("oauthRefreshCredentialRejected");
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(describeOAuthRefreshExchangeError(error)).toEqual({
      code: "provider_rejected",
      httpStatus: 400,
    });
    expect(__testing.readPiOAuthRefreshFailureMetadata(error)).toEqual({
      stage: "credential_exchange",
      response: "rejected",
      status: 400,
    });
  });

  it("marks a malformed Codex 2xx consumed without retaining its access token in the error", async () => {
    const flow = await loadActualRefreshFlow("openai-codex");
    mocks.refresh.mockImplementationOnce(async (credential) => await flow.refresh(credential));
    globalThis.fetch = vi.fn(async () =>
      Response.json({
        access_token: "fresh-access-token-that-must-not-leak", // secret-scan-ok: synthetic redaction fixture
        expires_in: 3600,
      }),
    ) as typeof fetch;

    const error = await refreshPiOAuthCredential("openai-codex", {
      access: "expired-codex-token",
      refresh: "codex-refresh-token",
      expires: Date.now() - 60_000,
    }).catch((cause: unknown) => cause);

    expect(error).toMatchObject({ oauthRefreshCredentialConsumed: true });
    expect((error as Error).cause).toMatchObject({
      message: "OpenAI Codex token refresh response missing fields",
    });
    expect(String((error as Error).cause)).not.toContain("fresh-access-token-that-must-not-leak");
    expect(__testing.readPiOAuthRefreshFailureMetadata((error as Error).cause)).toEqual({
      stage: "credential_exchange",
      response: "invalid_success",
      status: 200,
    });
  });

  it("distinguishes GitHub primary credential rejection from a post-exchange models 401", async () => {
    const { githubCopilotProvider } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/providers/github-copilot")
    >("@earendil-works/pi-ai/providers/github-copilot");
    const credential = {
      type: "oauth" as const,
      access: "expired-copilot-token",
      refresh: "github-oauth-token",
      expires: Date.now() - 60_000,
    };

    globalThis.fetch = vi.fn(
      async () => new Response("unauthorized", { status: 401 }),
    ) as typeof fetch;
    const primaryOauth = githubCopilotProvider().auth.oauth;
    expect(primaryOauth).toBeDefined();
    const primary = await primaryOauth!.refresh(credential).catch((cause: unknown) => cause);
    expect(__testing.readPiOAuthRefreshFailureMetadata(primary)).toEqual({
      stage: "credential_exchange",
      response: "credential_rejected",
      status: 401,
    });

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(
          JSON.stringify({
            token: "tid=example;proxy-ep=proxy.individual.githubcopilot.com;",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;
    const secondaryOauth = githubCopilotProvider().auth.oauth;
    expect(secondaryOauth).toBeDefined();
    const secondary = await secondaryOauth!.refresh(credential).catch((cause: unknown) => cause);
    expect(__testing.readPiOAuthRefreshFailureMetadata(secondary)).toEqual({
      stage: "post_exchange",
      response: "rejected",
      status: 401,
    });
  });

  it("distinguishes Radius discovery JSON from an invalid successful token response", async () => {
    const { radiusProvider } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/providers/radius")
    >("@earendil-works/pi-ai/providers/radius");
    const credential = {
      type: "oauth" as const,
      access: "expired-radius-token",
      refresh: "radius-refresh-token",
      expires: Date.now() - 60_000,
    };

    globalThis.fetch = vi.fn(async () => new Response("not-json", { status: 200 })) as typeof fetch;
    const discoveryOauth = radiusProvider({ gateway: "https://radius.example" }).auth.oauth;
    expect(discoveryOauth).toBeDefined();
    const discovery = await discoveryOauth!.refresh(credential).catch((cause: unknown) => cause);
    expect(__testing.readPiOAuthRefreshFailureMetadata(discovery)).toEqual({
      stage: "pre_exchange",
      response: "invalid_success",
      status: 200,
    });

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/oauth")) {
        return new Response(
          JSON.stringify({
            tokenEndpoint: "https://radius.example/oauth/token",
            clientId: "radius-client",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not-json", { status: 200 });
    }) as typeof fetch;
    const tokenOauth = radiusProvider({ gateway: "https://radius.example" }).auth.oauth;
    expect(tokenOauth).toBeDefined();
    const tokenResponse = await tokenOauth!.refresh(credential).catch((cause: unknown) => cause);
    expect(__testing.readPiOAuthRefreshFailureMetadata(tokenResponse)).toEqual({
      stage: "credential_exchange",
      response: "invalid_success",
      status: 200,
    });
  });

  it("keeps a bare Kimi 403 transient and marks invalid_grant as credential rejection", async () => {
    const { kimiCodingProvider } = await vi.importActual<
      typeof import("@earendil-works/pi-ai/providers/kimi-coding")
    >("@earendil-works/pi-ai/providers/kimi-coding");
    process.env.KIMI_CODE_OAUTH_HOST = "https://kimi.example";
    const credential = {
      type: "oauth" as const,
      access: "expired-kimi-token",
      refresh: "kimi-refresh-token",
      expires: Date.now() - 60_000,
    };

    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
    const forbiddenOauth = kimiCodingProvider().auth.oauth;
    expect(forbiddenOauth).toBeDefined();
    const forbidden = await forbiddenOauth!.refresh(credential).catch((cause: unknown) => cause);
    expect(__testing.readPiOAuthRefreshFailureMetadata(forbidden)).toEqual({
      stage: "credential_exchange",
      response: "rejected",
      status: 403,
    });

    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
    const invalidGrantOauth = kimiCodingProvider().auth.oauth;
    expect(invalidGrantOauth).toBeDefined();
    const invalidGrant = await invalidGrantOauth!
      .refresh(credential)
      .catch((cause: unknown) => cause);
    expect(__testing.readPiOAuthRefreshFailureMetadata(invalidGrant)).toEqual({
      stage: "credential_exchange",
      response: "credential_rejected",
      status: 403,
    });
  });
});
