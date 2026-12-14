import { describe, expect, it } from "vitest";
import { buildFullSessionRow } from "./sessions-list-row.js";

// sessions_list's full row names the provider account the session is on, as the gateway's row carries it (account
// placement part 3), and drops a value of the wrong shape.

function full(providerAccount: unknown) {
  return buildFullSessionRow({
    entry: { key: "agent:main:subagent:one", kind: "other", sessionId: "s1", providerAccount } as never,
    key: "agent:main:subagent:one",
    displayKey: "agent:main:subagent:one",
    kind: "other",
    main: { alias: "main", mainKey: "main", mainSessionKey: "agent:main:main" },
    publicChat: false,
    includeDerivedTitles: false,
    visitorText: (value) => (typeof value === "string" ? value : undefined),
  });
}

describe("sessions_list full row: the session's provider account", () => {
  it("carries the gateway row's account and where it came from", () => {
    expect(full({ profileId: "anthropic:d4", source: "last-turn" }).providerAccount).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
    });
  });

  it("carries the override beside the account that served, and drops a malformed override", () => {
    const override = { profileId: "player-one-provider:default", source: "override-auto" };
    expect(full({ profileId: "anthropic:d4", source: "last-turn", override }).providerAccount).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
      override,
    });
    expect(
      full({ profileId: "anthropic:d4", source: "last-turn", override: { profileId: "x", source: "harness-pin" } })
        .providerAccount,
    ).toEqual({ profileId: "anthropic:d4", source: "last-turn" });
  });

  it("drops a malformed one", () => {
    expect(full({ profileId: 3 }).providerAccount).toBeUndefined();
    expect(full("anthropic:d4").providerAccount).toBeUndefined();
    expect(full(undefined).providerAccount).toBeUndefined();
  });
});

describe("sessions_list full row: differing requestedModel (T-6c1d8e2f9a47)", () => {
  function fullWithEntry(entry: Record<string, unknown>) {
    return buildFullSessionRow({
      entry: { key: "agent:agy:acp:one", kind: "other", sessionId: "s1", ...entry } as never,
      key: "agent:agy:acp:one",
      displayKey: "agent:agy:acp:one",
      kind: "other",
      main: { alias: "main", mainKey: "main", mainSessionKey: "agent:main:main" },
      publicChat: false,
      includeDerivedTitles: false,
      visitorText: (value) => (typeof value === "string" ? value : undefined),
    });
  }

  it("carries requestedModel alongside the actual ran model when they differ", () => {
    const row = fullWithEntry({ model: "gemini-4-neon", requestedModel: "antigravity/claude-opus-5-5" });
    expect(row.model).toBe("gemini-4-neon");
    expect(row.requestedModel).toBe("antigravity/claude-opus-5-5");
  });

  it("omits requestedModel when absent or blank", () => {
    expect(fullWithEntry({ model: "gemini-4-neon" }).requestedModel).toBeUndefined();
    expect(fullWithEntry({ model: "gemini-4-neon", requestedModel: "   " }).requestedModel).toBeUndefined();
  });
});
