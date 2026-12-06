import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

const mockState = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
  order: [] as string[],
  orderCalls: [] as Array<{ turnContext?: unknown }>,
}));

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: () => mockState.store,
}));
// The order as the real one leaves it for a turn: every account the one decider refuses for the turn's context is out
// (`order.ts`, `accountUseRefusal`). The compaction must hand its turn's context on for that to happen.
vi.mock("./auth-profiles/order.js", async (importOriginal) => {
  const { accountUseRefusal } = await import("./auth-profiles/account-use-refusal.js");
  return {
    ...(await importOriginal<typeof import("./auth-profiles/order.js")>()),
    resolveAuthProfileOrder: (params: { store: AuthProfileStore; turnContext?: { unattended?: boolean } }) => {
      mockState.orderCalls.push({ turnContext: params.turnContext });
      return mockState.order.filter((id) => !accountUseRefusal(params.store, id, params.turnContext));
    },
  };
});
vi.mock("./auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/usage.js")>()),
  isProfileInCooldown: () => false,
}));

const { resolveCompactionAccount } = await import("./compaction-account.js");

const cfg = {} as PlayerOneConfig;
const agentDir = "/tmp/compaction-account-turn-use-test";
const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

function makeEntry(extra: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "session-1", updatedAt: 1, ...extra };
}

const lastTurnAnthropic: SessionEntry["lastTurn"] = {
  sessionId: "session-1",
  turn: {
    sessionId: "session-1",
    sessionKey: "agent:main:main",
    sessionFile: "/tmp/s1.jsonl",
    workspaceDir: "/tmp/ws",
    provider: "anthropic",
    model: "claude-x",
    timeoutMs: 60_000,
  },
  request: { startedAt: 1, provider: "anthropic", model: "claude-x", authProfileId: "anthropic:d2", promptTokens: 10 },
};

beforeEach(() => {
  mockState.store = {
    version: 1,
    profiles: {
      "anthropic:d2": { type: "oauth", provider: "anthropic", access: "tok-d2", refresh: "ref-d2", expires: 9e12 }, // secret-scan-ok: inert fixture
      "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant-test" }, // secret-scan-ok: inert fixture
    },
    unattendedUse: { "anthropic:d2": OFF, "anthropic:key": OFF },
  } as AuthProfileStore;
  mockState.order = ["anthropic:d2", "anthropic:key"];
  mockState.orderCalls = [];
});

describe("resolveCompactionAccount and the account's Unattended work switch (T-1206)", () => {
  it("skips the session's own account when it is off for an unattended turn, and keeps it without one", () => {
    const recorded = makeEntry({ lastTurn: lastTurnAnthropic });
    expect(
      resolveCompactionAccount({
        cfg,
        entry: recorded,
        provider: "anthropic",
        agentDir,
        personsOwnChat: true,
        turnContext: { unattended: true },
      }),
    ).toEqual({ skip: "account_unavailable" });
    expect(mockState.orderCalls.at(-1)?.turnContext).toEqual({ unattended: true });
    expect(
      resolveCompactionAccount({ cfg, entry: recorded, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({ profileId: "anthropic:d2" });
  });

  it("skips an override the session holds (user and auto) when it is off for an unattended turn", () => {
    for (const source of ["user", "auto"] as const) {
      const override = makeEntry({ authProfileOverride: "anthropic:key", authProfileOverrideSource: source });
      expect(
        resolveCompactionAccount({
          cfg,
          entry: override,
          provider: "anthropic",
          agentDir,
          personsOwnChat: false,
          turnContext: { unattended: true },
        }),
      ).toEqual({ skip: "account_unavailable" });
      expect(
        resolveCompactionAccount({ cfg, entry: override, provider: "anthropic", agentDir, personsOwnChat: false }),
      ).toEqual({ profileId: "anthropic:key" });
    }
  });

  it("an unplaced session names no account off for an unattended turn", () => {
    const unplaced = makeEntry();
    expect(
      resolveCompactionAccount({
        cfg,
        entry: unplaced,
        provider: "anthropic",
        agentDir,
        personsOwnChat: false,
        turnContext: { unattended: true },
      }),
    ).toEqual({ skip: "account_unavailable" });
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ profileId: "anthropic:d2" });
  });
});
