import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refreshProviderOAuthCredentialWithPlugin: vi.fn(async () => null),
  refreshPiOAuthCredential: vi.fn(),
  refreshAnthropicTokens: vi.fn(async () => ({
    access: "a",
    refresh: "r",
    expires: 1,
  })),
}));

vi.mock("../plugins/provider-runtime.runtime.js", () => ({
  refreshProviderOAuthCredentialWithPlugin: mocks.refreshProviderOAuthCredentialWithPlugin,
}));
vi.mock("./pi-native-providers.js", () => ({
  isPiOAuthProviderId: (provider: string) => provider === "anthropic" || provider === "radius",
  refreshPiOAuthCredential: mocks.refreshPiOAuthCredential,
}));
vi.mock("./anthropic-oauth-refresh.js", () => ({
  refreshAnthropicTokens: mocks.refreshAnthropicTokens,
}));

const { exchangeProviderOAuthCredential } = await import("./provider-oauth-refresh.js");

describe("provider OAuth refresh dispatch (#452)", () => {
  it("routes anthropic to our handler and never loads pi's", async () => {
    const result = await exchangeProviderOAuthCredential({
      credential: {
        type: "oauth",
        provider: "anthropic",
        access: "x",
        refresh: "y",
        expires: 1,
      },
    });
    expect(result).toEqual({ access: "a", refresh: "r", expires: 1 });
    expect(mocks.refreshAnthropicTokens).toHaveBeenCalledOnce();
    expect(mocks.refreshPiOAuthCredential).not.toHaveBeenCalled();
  });

  it("still routes unmigrated providers through pi", async () => {
    mocks.refreshPiOAuthCredential.mockResolvedValueOnce({
      apiKey: "k",
      newCredentials: { access: "pa", refresh: "pr", expires: 2 },
    });
    const result = await exchangeProviderOAuthCredential({
      credential: { type: "oauth", provider: "radius", access: "x", refresh: "y", expires: 1 },
    });
    expect(result).toEqual({ access: "pa", refresh: "pr", expires: 2 });
    expect(mocks.refreshPiOAuthCredential).toHaveBeenCalledOnce();
  });

  it("lets a registered plugin handler override even anthropic", async () => {
    mocks.refreshAnthropicTokens.mockClear();
    mocks.refreshProviderOAuthCredentialWithPlugin.mockResolvedValueOnce({
      access: "plugin-a",
      refresh: "plugin-r",
      expires: 3,
    } as never);
    const result = await exchangeProviderOAuthCredential({
      credential: { type: "oauth", provider: "anthropic", access: "x", refresh: "y", expires: 1 },
    });
    expect(result).toMatchObject({ access: "plugin-a" });
    expect(mocks.refreshAnthropicTokens).not.toHaveBeenCalled();
  });
});
