import { describe, expect, it, vi } from "vitest";

vi.mock("openclaw/plugin-sdk/provider-auth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "openclaw/plugin-sdk/provider-auth",
  );
  const credentialState = await import(
    "../../easyclaw/src/agents/auth-profiles/credential-state.js"
  );
  return {
    ...actual,
    evaluateStoredCredentialEligibility: credentialState.evaluateStoredCredentialEligibility,
  };
});

import { __testing } from "../../plugin/src/auth-health.js";

describe("auth health vault-backed OAuth profiles", () => {
  it("recognises oauthRef as both a configured credential and refresh material", () => {
    const credential = {
      type: "oauth" as const,
      provider: "anthropic",
      expires: Date.now() + 60_000,
      oauthRef: { source: "vault", provider: "easy", id: "oauth-item" },
    };

    expect(__testing.isOAuthCredential(credential)).toBe(true);
    expect(__testing.hasOAuthRefreshMaterial(credential)).toBe(true);
  });

  it("rejects an OAuth profile with neither plaintext nor a valid reference", () => {
    const credential = {
      type: "oauth" as const,
      provider: "anthropic",
      expires: Date.now() + 60_000,
    };

    expect(__testing.isOAuthCredential(credential)).toBe(false);
  });
});
