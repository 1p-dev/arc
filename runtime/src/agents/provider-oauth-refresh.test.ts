import { beforeEach, describe, expect, it, vi } from "vitest";

const providerRuntime = vi.hoisted(() => ({
  refreshProviderOAuthCredentialWithPlugin: vi.fn(),
}));
const radius = vi.hoisted(() => ({ refreshRadiusTokens: vi.fn() }));
const pi = vi.hoisted(() => ({
  isPiOAuthProviderId: vi.fn(),
  refreshPiOAuthCredential: vi.fn(),
}));

vi.mock("../plugins/provider-runtime.runtime.js", () => providerRuntime);
vi.mock("./radius-oauth-refresh.js", () => radius);
vi.mock("./pi-native-providers.js", () => pi);

import { isTerminalOAuthRefreshExchangeError } from "./auth-profiles/oauth-refresh-failure.js";
import { exchangeProviderOAuthCredential, ProviderOAuthRefreshNotSupportedError } from "./provider-oauth-refresh.js";

function credential(provider: string) {
  return {
    type: "oauth" as const,
    provider,
    access: "old-access",
    refresh: "old-refresh",
    expires: 1,
  };
}

describe("exchangeProviderOAuthCredential", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    providerRuntime.refreshProviderOAuthCredentialWithPlugin.mockResolvedValue(undefined);
    pi.isPiOAuthProviderId.mockImplementation((provider: string) => provider === "xai");
  });

  it("prefers the provider hook and forwards the coordinator abort signal", async () => {
    const input = credential("xai");
    const signal = new AbortController().signal;
    providerRuntime.refreshProviderOAuthCredentialWithPlugin.mockImplementation(async ({ context }) => {
      context.access = "provider-mutated-clone";
      return {
        access: "fresh-access",
        refresh: "fresh-refresh",
        expires: Date.now() + 60_000,
      };
    });

    await expect(exchangeProviderOAuthCredential({ credential: input, signal })).resolves.toEqual({
      access: "fresh-access",
      refresh: "fresh-refresh",
      expires: expect.any(Number),
    });

    expect(providerRuntime.refreshProviderOAuthCredentialWithPlugin).toHaveBeenCalledWith({
      provider: "xai",
      context: expect.objectContaining({ access: "provider-mutated-clone" }),
      signal,
    });
    expect(input.access).toBe("old-access");
    expect(radius.refreshRadiusTokens).not.toHaveBeenCalled();
    expect(pi.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("falls back to the runtime-owned Radius exchange with the same signal", async () => {
    const input = credential("radius");
    const signal = new AbortController().signal;
    radius.refreshRadiusTokens.mockResolvedValue({
      access: "fresh-access",
      refresh: "fresh-refresh",
      expires: Date.now() + 60_000,
    });

    await exchangeProviderOAuthCredential({ credential: input, signal });

    expect(radius.refreshRadiusTokens).toHaveBeenCalledWith({
      credential: input,
      signal,
    });
    expect(pi.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("falls back to Pi for providers without an owned handler", async () => {
    // Only xAI still reaches Pi, and only when no plugin hook claims it: every
    // other Pi OAuth provider exchanges at its extension or core seam (#452, #14),
    // pinned by pi-oauth-refresh-guard.test.ts.
    const input = credential("xai");
    pi.refreshPiOAuthCredential.mockResolvedValue({
      apiKey: "fresh-access",
      newCredentials: {
        access: "fresh-access",
        refresh: "fresh-refresh",
        expires: Date.now() + 60_000,
      },
    });

    await expect(exchangeProviderOAuthCredential({ credential: input })).resolves.toMatchObject({
      access: "fresh-access",
      refresh: "fresh-refresh",
    });
    expect(pi.refreshPiOAuthCredential).toHaveBeenCalledWith("xai", input);
  });

  it("marks only definitive absence of a refresh handler as reconnect-required", async () => {
    const error = await exchangeProviderOAuthCredential({ credential: credential("minimax") })
      .then(() => undefined)
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ProviderOAuthRefreshNotSupportedError);
    expect(error).toMatchObject({ code: "refresh_not_supported" });
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
  });

  it("does not hide a provider plugin load failure behind a native fallback", async () => {
    const loadFailure = new Error("xAI provider plugin could not be loaded");
    providerRuntime.refreshProviderOAuthCredentialWithPlugin.mockRejectedValue(loadFailure);
    pi.isPiOAuthProviderId.mockReturnValue(true);

    await expect(exchangeProviderOAuthCredential({ credential: credential("xai") })).rejects.toBe(loadFailure);
    expect(pi.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });
});
