import { beforeEach, describe, expect, it, vi } from "vitest";

const providerRuntime = vi.hoisted(() => ({
  refreshProviderOAuthCredentialWithPlugin: vi.fn(),
}));
const chutes = vi.hoisted(() => ({ refreshChutesTokens: vi.fn() }));
const pi = vi.hoisted(() => ({
  isPiOAuthProviderId: vi.fn(),
  refreshPiOAuthCredential: vi.fn(),
}));

vi.mock("../plugins/provider-runtime.runtime.js", () => providerRuntime);
vi.mock("./chutes-oauth.js", () => chutes);
vi.mock("./pi-native-providers.js", () => pi);

import { isTerminalOAuthRefreshExchangeError } from "./auth-profiles/oauth-refresh-failure.js";
import {
  exchangeProviderOAuthCredential,
  ProviderOAuthRefreshNotSupportedError,
} from "./provider-oauth-refresh.js";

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
    pi.isPiOAuthProviderId.mockImplementation((provider: string) => provider === "radius");
  });

  it("prefers the provider hook and forwards the coordinator abort signal", async () => {
    const input = credential("xai");
    const signal = new AbortController().signal;
    providerRuntime.refreshProviderOAuthCredentialWithPlugin.mockImplementation(
      async ({ context }) => {
        context.access = "provider-mutated-clone";
        return {
          access: "fresh-access",
          refresh: "fresh-refresh",
          expires: Date.now() + 60_000,
        };
      },
    );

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
    expect(chutes.refreshChutesTokens).not.toHaveBeenCalled();
    expect(pi.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("falls back to the gateway-owned Chutes exchange with the same signal", async () => {
    const input = credential("chutes");
    const signal = new AbortController().signal;
    chutes.refreshChutesTokens.mockResolvedValue({
      access: "fresh-access",
      refresh: "fresh-refresh",
      expires: Date.now() + 60_000,
    });

    await exchangeProviderOAuthCredential({ credential: input, signal });

    expect(chutes.refreshChutesTokens).toHaveBeenCalledWith({
      credential: input,
      signal,
    });
    expect(pi.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("falls back to Pi for providers without an owned handler", async () => {
    // Anthropic no longer belongs in this case: it exchanges at the owned seam
    // (#452, anthropic-oauth-refresh.ts) and never reaches Pi -- pinned by
    // provider-oauth-refresh.dispatch.test.ts. Radius still rides Pi.
    const input = credential("radius");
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
    expect(pi.refreshPiOAuthCredential).toHaveBeenCalledWith("radius", input);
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

    await expect(exchangeProviderOAuthCredential({ credential: credential("xai") })).rejects.toBe(
      loadFailure,
    );
    expect(pi.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });
});
