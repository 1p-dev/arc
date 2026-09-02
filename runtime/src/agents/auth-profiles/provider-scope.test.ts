import { describe, expect, it } from "vitest";
import { resolveProviderScopedAuthProfile } from "./provider-scope.js";

describe("resolveProviderScopedAuthProfile", () => {
  it("keeps the active provider's profile identity and source", () => {
    expect(
      resolveProviderScopedAuthProfile({
        provider: "openrouter",
        primaryProvider: "openrouter",
        authProfileId: "openrouter:work",
        authProfileIdSource: "user",
      }),
    ).toEqual({
      authProfileId: "openrouter:work",
      authProfileIdSource: "user",
    });
  });

  it("does not carry a profile into a cross-provider candidate", () => {
    expect(
      resolveProviderScopedAuthProfile({
        provider: "anthropic",
        primaryProvider: "openrouter",
        authProfileId: "openrouter:work",
        authProfileIdSource: "auto",
      }),
    ).toEqual({
      authProfileId: undefined,
      authProfileIdSource: undefined,
    });
  });
});
