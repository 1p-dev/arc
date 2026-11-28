import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refreshProviderOAuthCredentialWithPlugin: vi.fn(async () => undefined as unknown),
  refreshPiOAuthCredential: vi.fn(),
  refreshRadiusTokens: vi.fn(async () => ({
    access: "rad-a",
    refresh: "rad-r",
    expires: 10,
  })),
}));

vi.mock("../plugins/provider-runtime.runtime.js", () => ({
  refreshProviderOAuthCredentialWithPlugin: mocks.refreshProviderOAuthCredentialWithPlugin,
}));
vi.mock("./pi-native-providers.js", () => ({
  isPiOAuthProviderId: (provider: string) => provider === "anthropic" || provider === "xai",
  refreshPiOAuthCredential: mocks.refreshPiOAuthCredential,
}));
vi.mock("./radius-oauth-refresh.js", () => ({
  refreshRadiusTokens: mocks.refreshRadiusTokens, // secret-scan-ok: mock binding
}));

const { exchangeProviderOAuthCredential, ProviderOAuthRefreshNotSupportedError } =
  await import("./provider-oauth-refresh.js");

describe("provider OAuth refresh dispatch (#452)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.refreshProviderOAuthCredentialWithPlugin.mockResolvedValue(undefined);
  });

  it("routes extension-owned providers through the plugin hook and never loads pi's", async () => {
    mocks.refreshProviderOAuthCredentialWithPlugin.mockResolvedValueOnce({
      access: "plugin-a",
      refresh: "plugin-r",
      expires: 3,
    });
    const result = await exchangeProviderOAuthCredential({
      credential: {
        type: "oauth",
        provider: "anthropic",
        access: "x",
        refresh: "y",
        expires: 1,
      },
    });
    expect(result).toEqual({ access: "plugin-a", refresh: "plugin-r", expires: 3 });
    expect(mocks.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("never falls through to pi for a guarded provider even if no plugin claims it", async () => {
    await expect(
      exchangeProviderOAuthCredential({
        credential: { type: "oauth", provider: "anthropic", access: "x", refresh: "y", expires: 1 },
      }),
    ).rejects.toBeInstanceOf(ProviderOAuthRefreshNotSupportedError);
    expect(mocks.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("routes extensionless radius through the core fallback", async () => {
    const result = await exchangeProviderOAuthCredential({
      credential: { type: "oauth", provider: "radius", access: "x", refresh: "y", expires: 1 },
    });
    expect(result).toEqual({ access: "rad-a", refresh: "rad-r", expires: 10 });
    expect(mocks.refreshRadiusTokens).toHaveBeenCalledOnce();
    expect(mocks.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("still routes unguarded pi providers through pi when no plugin claims them", async () => {
    mocks.refreshPiOAuthCredential.mockResolvedValueOnce({
      apiKey: "k",
      newCredentials: { access: "pa", refresh: "pr", expires: 2 },
    });
    const result = await exchangeProviderOAuthCredential({
      credential: { type: "oauth", provider: "xai", access: "x", refresh: "y", expires: 1 },
    });
    expect(result).toEqual({ access: "pa", refresh: "pr", expires: 2 });
    expect(mocks.refreshPiOAuthCredential).toHaveBeenCalledOnce();
  });
});
