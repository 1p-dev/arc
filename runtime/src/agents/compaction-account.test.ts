import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  setProviderExtensionInstalledResolver,
  setProviderExtensionInstalledStateResolver,
} from "../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";

const mockState = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
  storeError: undefined as Error | undefined,
  order: [] as string[],
  cooled: [] as string[],
}));

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: () => {
    if (mockState.storeError) {
      throw mockState.storeError;
    }
    return mockState.store;
  },
}));
vi.mock("./auth-profiles/order.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/order.js")>()),
  resolveAuthProfileOrder: () => mockState.order,
}));
vi.mock("./auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/usage.js")>()),
  isProfileInCooldown: (_store: unknown, profileId: string) => mockState.cooled.includes(profileId),
}));

const { resolveCompactionAccount } = await import("./compaction-account.js");

const cfg = {} as PlayerOneConfig;
const agentDir = "/tmp/compaction-account-test";

function makeEntry(extra: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "session-1",
    updatedAt: 1,
    ...extra,
  };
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
  request: {
    startedAt: 1,
    provider: "anthropic",
    model: "claude-x",
    authProfileId: "anthropic:d2",
    promptTokens: 10,
  },
};

beforeEach(() => {
  mockState.storeError = undefined;
  mockState.store = {
    version: 1,
    profiles: {
      "anthropic:d2": { type: "oauth", provider: "anthropic", access: "tok-d2", refresh: "ref-d2", expires: 9e12 }, // secret-scan-ok: inert fixture
      "anthropic:d4": { type: "oauth", provider: "anthropic", access: "tok-d4", refresh: "ref-d4", expires: 9e12 }, // secret-scan-ok: inert fixture
      "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant-test" }, // secret-scan-ok: inert fixture
      "kimi:sub1": { type: "oauth", provider: "kimi", access: "tok-k1", refresh: "ref-k1", expires: 9e12 }, // secret-scan-ok: inert fixture
    },
  };
  mockState.order = ["anthropic:d2", "anthropic:d4", "anthropic:key"];
  mockState.cooled = [];
});

describe("resolveCompactionAccount", () => {
  it("keeps to an older pick with no recorded source while its router adapter is not loaded, or skips", () => {
    const picked = "anthropic:via:cliproxy:a1";
    mockState.store.profiles[picked] = {
      type: "api_key",
      provider: "anthropic",
      key: "key-a1", // secret-scan-ok: inert fixture
      servedModels: [],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: "auth_a1",
        label: "CLIProxyAPI",
      },
    };
    const entry = makeEntry({ authProfileOverride: picked });
    const decide = () =>
      resolveCompactionAccount({ cfg, entry, provider: "anthropic", agentDir, personsOwnChat: true });
    setProviderExtensionInstalledResolver(() => true);
    try {
      // Out of the order: the compactor may not choose another account for it.
      expect(decide()).toEqual({ skip: "account_unavailable" });
      mockState.order = ["anthropic:d2", picked];
      expect(decide()).toEqual({ profileId: picked });
    } finally {
      setProviderExtensionInstalledResolver(undefined);
    }
  });

  it("skips for a picked account while the extension list can't be read, whoever asks and whatever else is free", () => {
    setProviderExtensionInstalledStateResolver((_provider, credType) =>
      credType === undefined || credType === "api_key" ? "installed" : "unknown",
    );
    mockState.order = ["anthropic:key"];
    try {
      for (const pick of [
        { authProfileOverride: "anthropic:d2", authProfileOverrideSource: "user" as const },
        { authProfileOverride: "anthropic:d2" },
        { modelOverride: "claude-x@anthropic:d2" },
      ]) {
        for (const personsOwnChat of [true, false]) {
          expect(
            resolveCompactionAccount({ cfg, entry: makeEntry(pick), provider: "anthropic", agentDir, personsOwnChat }),
          ).toEqual({ skip: "account_unavailable" });
        }
      }
    } finally {
      setProviderExtensionInstalledStateResolver(undefined);
    }
  });

  it("keeps recorded accounts (last-turn and harness-pin) when in order and not resting, and skips otherwise", () => {
    const fromLastTurn = makeEntry({ lastTurn: lastTurnAnthropic });
    expect(
      resolveCompactionAccount({ cfg, entry: fromLastTurn, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({ profileId: "anthropic:d2" });

    const fromHarnessPin = makeEntry({
      harnessAccounts: { anthropic: { profileId: "anthropic:d2", at: 10 } },
    });
    expect(
      resolveCompactionAccount({ cfg, entry: fromHarnessPin, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({ profileId: "anthropic:d2" });

    mockState.cooled = ["anthropic:d2"];
    expect(
      resolveCompactionAccount({ cfg, entry: fromLastTurn, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({ skip: "account_unavailable" });

    mockState.cooled = [];
    mockState.order = ["anthropic:d4"];
    expect(
      resolveCompactionAccount({ cfg, entry: fromLastTurn, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({ skip: "account_unavailable" });

    expect(
      resolveCompactionAccount({ cfg, entry: fromLastTurn, provider: undefined, agentDir, personsOwnChat: true }),
    ).toEqual({ skip: "account_unavailable" });
  });

  it("enforces the 'Let my agents use it' switch for overrides and recorded accounts when personsOwnChat is false or omitted", () => {
    mockState.store.agentUse = {
      "anthropic:d2": { allowed: false, by: "operator", at: "2026-11-27T00:00:00.000Z" },
    };

    const recorded = makeEntry({ lastTurn: lastTurnAnthropic });
    const override = makeEntry({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "user" });

    // Default (omitted) and explicit false fail closed: never lend off-for-agents sign-in, never move to sibling d4.
    expect(resolveCompactionAccount({ cfg, entry: recorded, provider: "anthropic", agentDir })).toEqual({
      skip: "account_unavailable",
    });
    expect(
      resolveCompactionAccount({ cfg, entry: recorded, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });
    expect(
      resolveCompactionAccount({ cfg, entry: override, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });

    // Person's own chat may still use the off-for-agents account.
    expect(
      resolveCompactionAccount({ cfg, entry: recorded, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({ profileId: "anthropic:d2" });
    expect(
      resolveCompactionAccount({ cfg, entry: override, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({ profileId: "anthropic:d2" });

    // API keys carry no switch and stay allowed for agent turns.
    const apiKeyOverride = makeEntry({ authProfileOverride: "anthropic:key", authProfileOverrideSource: "user" });
    expect(
      resolveCompactionAccount({ cfg, entry: apiKeyOverride, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ profileId: "anthropic:key" });
  });

  it("enforces provider-default-off sign-ins (such as Kimi) on agent turns even with no explicit agentUse setting", () => {
    mockState.order = ["kimi:sub1"];
    const kimiOverride = makeEntry({ authProfileOverride: "kimi:sub1", authProfileOverrideSource: "auto" });

    expect(
      resolveCompactionAccount({ cfg, entry: kimiOverride, provider: "kimi", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });
    expect(
      resolveCompactionAccount({ cfg, entry: kimiOverride, provider: "kimi", agentDir, personsOwnChat: true }),
    ).toEqual({ profileId: "kimi:sub1" });
  });

  it("validates overrides against the chat order: falls back to {} on a person's own chat, skips on an agent turn", () => {
    // Gone or out-of-order override: falls back to {} on a person's own chat so the compactor can pick, skips on an agent turn.
    const gone = makeEntry({ authProfileOverride: "anthropic:gone", authProfileOverrideSource: "user" });
    expect(
      resolveCompactionAccount({ cfg, entry: gone, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({});
    expect(
      resolveCompactionAccount({ cfg, entry: gone, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });

    // Override of another provider: ignored by resolveSessionAccount, so own chat falls back to {} and agent turn picks from chat order.
    const wrongProvider = makeEntry({ authProfileOverride: "zai:work", authProfileOverrideSource: "user" });
    expect(
      resolveCompactionAccount({ cfg, entry: wrongProvider, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({});
    expect(
      resolveCompactionAccount({ cfg, entry: wrongProvider, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ profileId: "anthropic:d2" });

    // Out-of-order auto override: falls back to {} on own chat, skips on agent turn.
    mockState.order = ["anthropic:d4"];
    const outOfOrder = makeEntry({ authProfileOverride: "anthropic:d2", authProfileOverrideSource: "auto" });
    expect(
      resolveCompactionAccount({ cfg, entry: outOfOrder, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({});
    expect(
      resolveCompactionAccount({ cfg, entry: outOfOrder, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });
  });

  it("for an agent turn on an unplaced session, always names the first ready allowed chat account (never {}) and skips when none is left", () => {
    const unplaced = makeEntry({});

    // Even when all accounts in order are allowed for agents, always pass the first ready one explicitly, never {}.
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ profileId: "anthropic:d2" });

    // First account cooling down -> passes the next ready allowed account.
    mockState.cooled = ["anthropic:d2"];
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ profileId: "anthropic:d4" });

    // Mix of off-for-agents and allowed accounts -> picks the first ready allowed account so getApiKeyForModel never touches d2.
    mockState.cooled = [];
    mockState.store.agentUse = {
      "anthropic:d2": { allowed: false, by: "operator", at: "2026-11-27T00:00:00.000Z" },
    };
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ profileId: "anthropic:d4" });

    // All allowed accounts cooling down while off-for-agents d2 is ready -> skips rather than using d2.
    mockState.cooled = ["anthropic:d4", "anthropic:key"];
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });

    // Only account in order is off for agents -> skips on agent turn, returns {} on person's own chat.
    mockState.cooled = [];
    mockState.order = ["anthropic:d2"];
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: true }),
    ).toEqual({});

    // Empty chat order while provider has stored profiles -> skips (never returns {}); missing provider -> skips.
    mockState.order = [];
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "anthropic", agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: undefined, agentDir, personsOwnChat: false }),
    ).toEqual({ skip: "account_unavailable" });

    // Keyless/local provider with zero stored profiles -> returns {} for ambient/synthetic auth.
    expect(
      resolveCompactionAccount({ cfg, entry: unplaced, provider: "ollama", agentDir, personsOwnChat: false }),
    ).toEqual({});
  });

  it("fails closed with account_unavailable when the auth store cannot be read", () => {
    mockState.storeError = new Error("EACCES");

    expect(
      resolveCompactionAccount({
        cfg,
        entry: makeEntry({ lastTurn: lastTurnAnthropic }),
        provider: "anthropic",
        agentDir,
        personsOwnChat: true,
      }),
    ).toEqual({ skip: "account_unavailable" });
    expect(
      resolveCompactionAccount({
        cfg,
        entry: makeEntry({ authProfileOverride: "anthropic:d2" }),
        provider: "anthropic",
        agentDir,
        personsOwnChat: false,
      }),
    ).toEqual({ skip: "account_unavailable" });
    expect(
      resolveCompactionAccount({
        cfg,
        entry: makeEntry({}),
        provider: "anthropic",
        agentDir,
        personsOwnChat: false,
      }),
    ).toEqual({ skip: "account_unavailable" });
  });
});
