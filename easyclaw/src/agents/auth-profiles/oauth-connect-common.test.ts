import { describe, expect, it } from "vitest";
import { preferredProfileIdForConnect } from "./oauth-connect-common.js";

/**
 * The extraction that replaced three identical per-provider expressions.
 * Behaviour-preserving by construction, so these pin the behaviour that WAS
 * there, and give #485's remaining work one place to change.
 */
describe("preferredProfileIdForConnect", () => {
  it("prefers the row the reconnect was started from", () => {
    expect(preferredProfileIdForConnect("anthropic", { profileId: "anthropic:work" })).toBe(
      "anthropic:work",
    );
  });

  it("falls back to the provider's default row when there was no intent", () => {
    for (const provider of ["anthropic", "openai-codex", "xai"]) {
      expect(preferredProfileIdForConnect(provider, {})).toBe(`${provider}:default`);
    }
  });

  it("treats an absent profileId and an explicit undefined the same", () => {
    expect(preferredProfileIdForConnect("xai", { profileId: undefined })).toBe("xai:default");
  });

  it("does not second-guess the intent it is given", () => {
    // The start handler already refused a profileId naming another provider's
    // row, and allocation only honours a preference when the row is free. This
    // helper is the join between those two and must not add a third opinion --
    // a filter here would silently diverge from the one that was applied at
    // start, which is how two guards become no guard.
    expect(preferredProfileIdForConnect("anthropic", { profileId: "anthropic:second" })).toBe(
      "anthropic:second",
    );
  });
});
