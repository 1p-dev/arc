import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { harnessAccountsOf, resolveSessionAccount, withHarnessAccount } from "./session-account.js";

// Account placement part 3: every session's account is on record, and one reader says which it is. The row's override
// (the placer's or the operator's pick), else the harness endpoint's pin, else the account the last request went out on.

function lastTurn(authProfileId?: string, startedAt = 1_000): SessionEntry["lastTurn"] {
  return {
    sessionId: "s",
    turn: {},
    request: {
      startedAt,
      provider: "anthropic",
      model: "claude-x",
      promptTokens: 10,
      ...(authProfileId ? { authProfileId } : {}),
    },
  };
}

describe("the session's account", () => {
  it("is the row's override when one is set, with how it was set", () => {
    expect(
      resolveSessionAccount({
        authProfileOverride: "anthropic:d2",
        authProfileOverrideSource: "user",
        lastTurn: lastTurn("anthropic:d4"),
      }),
    ).toEqual({ profileId: "anthropic:d2", source: "override-user" });
    expect(resolveSessionAccount({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "auto" })).toEqual({
      profileId: "anthropic:d2",
      source: "override-auto",
    });
    // An override with no source is the runtime's own pick.
    expect(resolveSessionAccount({ authProfileOverride: "anthropic:d2" })).toEqual({
      profileId: "anthropic:d2",
      source: "override-auto",
    });
  });

  it("ignores an override that belongs to another provider when a provider is requested", () => {
    const entry = {
      authProfileOverride: "anthropic:d2",
      authProfileOverrideSource: "user",
      harnessAccounts: {
        "openai-codex": { profileId: "openai-codex:a", at: 9 },
      },
      lastTurn: lastTurn("anthropic:d4"),
    };
    // Matching provider (case-insensitive and alias-normalised) keeps the override.
    expect(resolveSessionAccount(entry, "Anthropic")).toEqual({
      profileId: "anthropic:d2",
      source: "override-user",
    });
    expect(resolveSessionAccount({ authProfileOverride: "z-ai:work" }, "zai")).toEqual({
      profileId: "z-ai:work",
      source: "override-auto",
    });
    // Another provider skips the override and falls through to harness-pin / last-turn / undefined.
    expect(resolveSessionAccount(entry, "openai-codex")).toEqual({
      profileId: "openai-codex:a",
      source: "harness-pin",
    });
    expect(
      resolveSessionAccount(
        {
          authProfileOverride: "openai-codex:a",
          lastTurn: lastTurn("anthropic:d4"),
        },
        "anthropic",
      ),
    ).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
    });
    expect(resolveSessionAccount(entry, "google")).toBeUndefined();
    // A legacy override id with no provider prefix stays untouched.
    expect(resolveSessionAccount({ authProfileOverride: "custom-profile" }, "openai-codex")).toEqual({
      profileId: "custom-profile",
      source: "override-auto",
    });
  });

  it("is the account the last request went out on, for a spawned session with no override", () => {
    expect(resolveSessionAccount({ lastTurn: lastTurn("anthropic:d2") })).toEqual({
      profileId: "anthropic:d2",
      source: "last-turn",
    });
  });

  it("is the harness endpoint's pin for the provider, before the last request", () => {
    const entry = {
      harnessAccounts: {
        anthropic: { profileId: "anthropic:d4", at: 5 },
        "openai-codex": { profileId: "openai-codex:a", at: 9 },
      },
      lastTurn: lastTurn("anthropic:d2"),
    };
    expect(resolveSessionAccount(entry, "Anthropic")).toEqual({ profileId: "anthropic:d4", source: "harness-pin" });
    expect(resolveSessionAccount(entry, "openai-codex")).toEqual({
      profileId: "openai-codex:a",
      source: "harness-pin",
    });
    // No provider named: the pin written last.
    expect(resolveSessionAccount(entry)).toEqual({ profileId: "openai-codex:a", source: "harness-pin" });
    // A provider the harness has no pin for falls to the last request, when that request went to it.
    expect(resolveSessionAccount({ lastTurn: entry.lastTurn }, "anthropic")).toEqual({
      profileId: "anthropic:d2",
      source: "last-turn",
    });
    expect(resolveSessionAccount(entry, "google")).toBeUndefined();
  });

  it("ignores a last request recorded for another transcript of the session", () => {
    expect(resolveSessionAccount({ sessionId: "new", lastTurn: lastTurn("anthropic:d2") })).toBeUndefined();
    expect(resolveSessionAccount({ sessionId: "s", lastTurn: lastTurn("anthropic:d2") })).toEqual({
      profileId: "anthropic:d2",
      source: "last-turn",
    });
  });

  it("is nothing when the row records none, and ignores malformed values", () => {
    expect(resolveSessionAccount(undefined)).toBeUndefined();
    expect(resolveSessionAccount({})).toBeUndefined();
    expect(resolveSessionAccount({ lastTurn: lastTurn(undefined) })).toBeUndefined();
    expect(
      resolveSessionAccount({
        authProfileOverride: "  ",
        harnessAccounts: { anthropic: { profileId: 7, at: "x" } } as never,
        lastTurn: { request: "broken" } as never,
      }),
    ).toBeUndefined();
  });
});

describe("the harness pin on the row", () => {
  it("reads only well-formed entries, by lowercased provider", () => {
    expect(
      harnessAccountsOf({
        harnessAccounts: {
          Anthropic: { profileId: "anthropic:d4", at: 5 },
          bad: { profileId: "" },
          worse: "x",
        } as never,
      }),
    ).toEqual({ anthropic: { profileId: "anthropic:d4", at: 5 } });
    expect(
      harnessAccountsOf({
        harnessAccounts: {
          anthropic: { profileId: "d1", at: 5, conversation: "c-a" },
          openai: { profileId: "c1", at: 6, conversation: 42 },
        } as never,
      }),
    ).toEqual({ anthropic: { profileId: "d1", at: 5, conversation: "c-a" }, openai: { profileId: "c1", at: 6 } });
    expect(harnessAccountsOf({ harnessAccounts: [] as never })).toEqual({});
    expect(harnessAccountsOf(undefined)).toEqual({});
  });

  it("sets one provider's pin and keeps the others; clearing leaves none behind", () => {
    const entry = { harnessAccounts: { "openai-codex": { profileId: "openai-codex:a", at: 1 } } };
    expect(withHarnessAccount(entry, "Anthropic", { profileId: "anthropic:d4", at: 2 })).toEqual({
      "openai-codex": { profileId: "openai-codex:a", at: 1 },
      anthropic: { profileId: "anthropic:d4", at: 2 },
    });
    expect(withHarnessAccount(entry, "openai-codex", undefined)).toBeUndefined();
  });
});
