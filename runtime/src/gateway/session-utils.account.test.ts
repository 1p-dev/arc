import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { buildGatewaySessionRow } from "./session-utils.js";

// The session list names the account each session is on (account placement part 3), from the one reader of it
// (`sessions/session-account.ts`): the row's override, else the harness endpoint's pin, else the last request's account.

function row(entry: Partial<SessionEntry>) {
  return buildGatewaySessionRow({
    cfg: {},
    storePath: "/tmp/player-one-session-account/sessions.json",
    store: {},
    key: "agent:main:subagent:one",
    entry: { sessionId: "s1", updatedAt: 1, modelProvider: "anthropic", model: "claude-x", ...entry } as SessionEntry,
    includeRelationships: false,
    includeTranscriptUsageFallback: false,
  });
}

describe("a session list row's provider account", () => {
  it("is the account the session's last request went out on, when the row has no override", () => {
    const entry = {
      lastTurn: {
        sessionId: "s1",
        turn: {},
        request: {
          startedAt: 1,
          provider: "anthropic",
          model: "claude-x",
          authProfileId: "anthropic:d4",
          promptTokens: 1,
        },
      },
    };
    expect(row(entry).providerAccount).toEqual({ profileId: "anthropic:d4", source: "last-turn" });
  });

  it("is the row's override, and the harness pin for a harness session", () => {
    expect(row({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "user" }).providerAccount).toEqual({
      profileId: "anthropic:d2",
      source: "override-user",
    });
    expect(row({ harnessAccounts: { anthropic: { profileId: "anthropic:d1", at: 2 } } }).providerAccount).toEqual({
      profileId: "anthropic:d1",
      source: "harness-pin",
    });
  });

  it("is the account that served after a model fallback to another provider, with the override beside it", () => {
    // T-15b94974f8f3, mai's subagent row: pinned to player-one-provider/gemini-4-neon, served on anthropic.
    const entry = {
      modelProvider: "anthropic",
      model: "claude-sonnet-5-5",
      authProfileOverride: "player-one-provider:default",
      authProfileOverrideSource: "auto" as const,
      lastTurn: {
        sessionId: "s1",
        turn: {},
        request: {
          startedAt: 1,
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          authProfileId: "anthropic:d4",
          promptTokens: 1,
        },
      },
    };
    expect(row(entry).providerAccount).toEqual({
      profileId: "anthropic:d4",
      source: "last-turn",
      override: { profileId: "player-one-provider:default", source: "override-auto" },
    });
  });

  it("is absent when the row records no account", () => {
    expect(row({}).providerAccount).toBeUndefined();
  });
});
