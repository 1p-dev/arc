import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import type { ProviderUsageSnapshot, UsageWindow } from "../../infra/provider-usage.types.js";
import * as storeModule from "../auth-profiles/store.js";
import type { AuthProfileStore, ProfileUsageStats } from "../auth-profiles/types.js";
import { __testing as usageTesting } from "../auth-profiles/usage.js";
import { evaluateAvailability, type EvaluateAvailabilityDeps } from "../availability/evaluate.js";
import type { AccountPool } from "../routing/pools-store.js";
import { applyProviderCooldownOnFailure } from "./evaluate.js";
import { type CooldownEvent, setCooldownEventSink } from "./events.js";
import { reconcileProviderUsageCooldowns } from "./reconcile.js";
import type { RateLimitEvent } from "./types.js";

/**
 * A spent model group (Antigravity's "Claude and GPT models") holds only its own models, and a group the provider
 * reset early ends the holds written while it was spent (T-1206).
 */

const D1 = "google-antigravity:via:cliproxy:a2";
const ARC_USE_ON = { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" } as const;

// A sample stored record. Every hold came from the provider's own 429s,
// when both groups were spent: Gemini "Resets in 90h2m15s", Claude "Resets in 160h4m9s".
const D1_RECORD: ProfileUsageStats = {
  errorCount: 0,
  lastFailureAt: Date.parse("2026-12-04T06:00:59.942Z"),
  usageCooldownUntil: Date.parse("2026-12-08T06:42:24.000Z"),
  usageCooldownReason: "weekly-limit",
  modelCooldowns: {
    "gemini-4-neon-xhigh": { until: 1_796_712_145_015, reason: "model_cooldown" },
    "gemini-3.8-flash-tiered": { until: 1_796_712_144_609, reason: "model_cooldown" },
    "gemini-4-carbon": { until: 1_796_712_144_710, reason: "rate_limit" },
    "claude-opus-5-5": { until: 1_796_998_484_991, reason: "model_cooldown" },
  },
};

// The meters Mai read at 10:37 Malta on 6 Dec. The Gemini 5h reset time was not in the read; any time ahead serves.
const READ_AT = Date.parse("2026-12-06T09:37:00.000Z");
const CLAUDE_WEEK_RESET = Date.parse("2026-12-11T14:14:00.000Z");
const D1_WINDOWS: UsageWindow[] = [
  {
    label: "Gemini Models · Week",
    usedPercent: 0.18,
    resetAt: Date.parse("2026-12-13T08:39:00.000Z"),
    accountWide: false,
  },
  { label: "Gemini Models · 5h", usedPercent: 0.74, resetAt: READ_AT + 4 * 60 * 60_000, accountWide: false },
  {
    label: "Claude and GPT models · Week",
    usedPercent: 100,
    resetAt: CLAUDE_WEEK_RESET,
    blocked: true,
    retryAt: CLAUDE_WEEK_RESET,
    accountWide: false,
  },
];

function d1Snapshot(windows: UsageWindow[], status: ProviderUsageSnapshot["status"] = "active"): ProviderUsageSnapshot {
  return {
    provider: "google-antigravity",
    displayName: "Antigravity",
    profileId: D1,
    viaLabel: "CLIProxyAPI",
    status,
    windows,
    observedAt: READ_AT,
    lastSuccessAt: READ_AT,
  };
}

function d1Store(
  stats: ProfileUsageStats,
  options: { arcUse?: AuthProfileStore["arcUse"] } = { arcUse: { [D1]: ARC_USE_ON } },
): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [D1]: {
        type: "api_key",
        provider: "google-antigravity",
        key: "router-client-key", // secret-scan-ok: inert fixture
        accountKind: "subscription",
        servedModels: ["gemini-4-neon-xhigh", "gemini-4-carbon", "gemini-3.8-flash-tiered", "claude-opus-5-5"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "d1-ref",
          label: "CLIProxyAPI",
        },
      },
    },
    ...(options.arcUse ? { arcUse: options.arcUse } : {}),
    usageStats: { [D1]: structuredClone(stats) },
  };
  usageTesting.setDepsForTest({
    updateAuthProfileStoreWithLock: async ({ updater }) => (updater(store) ? store : null),
  });
  vi.spyOn(storeModule, "loadAuthProfileStoreForRuntime").mockReturnValue(store);
  return store;
}

afterEach(() => {
  usageTesting.setDepsForTest(null);
  setCooldownEventSink(null);
  vi.restoreAllMocks();
});

describe("a model group the provider reset early ends its holds (D1 replay)", () => {
  it("clears D1's account hold and Gemini holds, and keeps the spent Claude group's hold", async () => {
    const store = d1Store(D1_RECORD);
    const events: CooldownEvent[] = [];
    setCooldownEventSink((event) => events.push(event));

    const cleared = await reconcileProviderUsageCooldowns(
      { updatedAt: READ_AT, providers: [d1Snapshot(D1_WINDOWS)] },
      READ_AT,
    );

    expect(cleared).toEqual([D1]);
    const stats = store.usageStats?.[D1];
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(stats?.usageCooldownReason).toBeUndefined();
    expect(Object.keys(stats?.modelCooldowns ?? {})).toEqual(["claude-opus-5-5"]);
    expect(stats?.modelCooldowns?.["claude-opus-5-5"]?.until).toBe(1_796_998_484_991);
    expect(events).toEqual([{ type: "cleared", profileId: D1, provider: "google-antigravity" }]);
  });

  it("keeps the Gemini holds when the Gemini group is the spent one", async () => {
    const store = d1Store(D1_RECORD);
    const geminiSpent: UsageWindow[] = [
      {
        label: "Gemini Models · Week",
        usedPercent: 100,
        resetAt: Date.parse("2026-12-08T06:42:24.000Z"),
        blocked: true,
        accountWide: false,
      },
      { label: "Claude and GPT models · Week", usedPercent: 12, resetAt: CLAUDE_WEEK_RESET, accountWide: false },
    ];

    await reconcileProviderUsageCooldowns({ updatedAt: READ_AT, providers: [d1Snapshot(geminiSpent)] }, READ_AT);

    const stats = store.usageStats?.[D1];
    // The account's own hold ends (Claude serves); the Gemini holds stand; the Claude hold ends with its group.
    expect(stats?.usageCooldownUntil).toBeUndefined();
    expect(Object.keys(stats?.modelCooldowns ?? {}).toSorted()).toEqual([
      "gemini-3.8-flash-tiered",
      "gemini-4-carbon",
      "gemini-4-neon-xhigh",
    ]);
  });

  it("keeps a hold on a model no group names", async () => {
    const store = d1Store({
      ...D1_RECORD,
      modelCooldowns: { ...D1_RECORD.modelCooldowns, "orchestrator-neon": { until: 1_796_712_145_015, reason: "x" } },
    });

    await reconcileProviderUsageCooldowns({ updatedAt: READ_AT, providers: [d1Snapshot(D1_WINDOWS)] }, READ_AT);

    expect(Object.keys(store.usageStats?.[D1]?.modelCooldowns ?? {}).toSorted()).toEqual([
      "claude-opus-5-5",
      "orchestrator-neon",
    ]);
  });

  it("proves nothing while the account reads blocked or every group is spent", async () => {
    const store = d1Store(D1_RECORD);
    await reconcileProviderUsageCooldowns(
      { updatedAt: READ_AT, providers: [d1Snapshot(D1_WINDOWS, "blocked")] },
      READ_AT,
    );
    const allSpent = D1_WINDOWS.map((window) => ({ ...window, usedPercent: 100, blocked: true }));
    await reconcileProviderUsageCooldowns({ updatedAt: READ_AT, providers: [d1Snapshot(allSpent)] }, READ_AT);

    expect(store.usageStats?.[D1]).toEqual(D1_RECORD);
  });

  it("cannot clear from a reading older than the latest failure", async () => {
    const store = d1Store({ ...D1_RECORD, lastFailureAt: READ_AT + 1 });

    const cleared = await reconcileProviderUsageCooldowns(
      { updatedAt: READ_AT, providers: [d1Snapshot(D1_WINDOWS)] },
      READ_AT,
    );

    expect(cleared).toEqual([]);
    expect(store.usageStats?.[D1]?.usageCooldownUntil).toBe(D1_RECORD.usageCooldownUntil);
  });
});

describe("a spent model group never benches the account at failure time", () => {
  const burst = (now: number): RateLimitEvent[] => [{ at: now - 2_000 }, { at: now - 1_000 }, { at: now }];

  it("writes no account cooldown for a Claude burst while Gemini serves", async () => {
    const store = d1Store({});
    const snapshot = d1Snapshot(D1_WINDOWS);

    const cooled = await applyProviderCooldownOnFailure(
      { provider: "google-antigravity", profileId: D1, store, now: READ_AT, rateLimitEvents: burst(READ_AT) },
      { getUsageNow: async () => snapshot },
    );

    expect(cooled).toBe(false);
    expect(store.usageStats?.[D1]?.usageCooldownUntil).toBeUndefined();
  });

  it("still takes the burst path on a stale last-good meter", async () => {
    const store = d1Store({});
    const stale = { ...d1Snapshot(D1_WINDOWS), stale: true };

    const cooled = await applyProviderCooldownOnFailure(
      { provider: "google-antigravity", profileId: D1, store, now: READ_AT, rateLimitEvents: burst(READ_AT) },
      { getUsageNow: async () => stale },
    );

    expect(cooled).toBe(true);
    expect(store.usageStats?.[D1]?.usageCooldownReason).toBe("rate-limit-burst");
  });

  it("still cools the account when every group is spent", async () => {
    const store = d1Store({});
    const allSpent = d1Snapshot(
      D1_WINDOWS.map((window) => ({ ...window, usedPercent: 100, blocked: true })),
      "blocked",
    );

    const cooled = await applyProviderCooldownOnFailure(
      { provider: "google-antigravity", profileId: D1, store, now: READ_AT, rateLimitEvents: burst(READ_AT) },
      { getUsageNow: async () => allSpent },
    );

    expect(cooled).toBe(true);
    // Until the earliest group recovers: Claude's week (Gemini's lasts to its own week's reset).
    expect(store.usageStats?.[D1]?.usageCooldownUntil).toBe(CLAUDE_WEEK_RESET);
    expect(store.usageStats?.[D1]?.usageCooldownReason).toBe("weekly-limit");
  });
});

describe("why routing takes or skips D1 (the shared availability verdict, Default and named pools alike)", () => {
  const pools: AccountPool[] = [
    { id: "default", name: "Default Pool", isDefault: true, accountOrder: [D1], strategy: { kind: "inherit" } },
    { id: "work", name: "Work", isDefault: false, accountOrder: [D1], strategy: { kind: "inherit" } },
  ];

  function verdictFor(store: AuthProfileStore, pool: AccountPool, model: string, kind: RoutingKind = "chat") {
    const deps: EvaluateAvailabilityDeps = {
      store,
      providers: [],
      readPool: (id) => pools.find((candidate) => candidate.id === id),
      readLegacyProviderOrder: () => [],
      ignoredModelKeys: new Set(),
      modelSwitches: { allowed: [], blocked: [], off: [] },
      getAdapter: () => ({ connectionHealth: () => ({ healthy: true }) }),
      now: () => READ_AT,
    };
    return evaluateAvailability(
      {
        kind,
        modelRef: { provider: "google-antigravity", model },
        poolId: pool.id,
        caller: "automatic",
        now: READ_AT,
      },
      deps,
    );
  }

  it("skips every D1 model on the stale hold, then routes Gemini and still skips Opus once the meter is read", async () => {
    const store = d1Store(D1_RECORD);
    for (const pool of pools) {
      expect(verdictFor(store, pool, "gemini-4-neon-xhigh").reason).toBe("cooldown_account");
      expect(verdictFor(store, pool, "claude-opus-5-5").reason).toBe("cooldown_account");
    }

    await reconcileProviderUsageCooldowns({ updatedAt: READ_AT, providers: [d1Snapshot(D1_WINDOWS)] }, READ_AT);

    for (const pool of pools) {
      const gemini = verdictFor(store, pool, "gemini-4-neon-xhigh");
      expect(gemini.reason).toBe("ready");
      expect(gemini.automatic).toBe(true);
      expect(gemini.readyProfiles).toEqual([D1]);
      const opus = verdictFor(store, pool, "claude-opus-5-5");
      expect(opus.reason).toBe("cooldown_account_model");
      expect(opus.automatic).toBe(false);
    }
  });

  it("keeps an only-when-picked account out of automatic routing once its stale hold clears", async () => {
    // The account's places: every kind it serves is only when picked.
    const kinds = ["chat", "image-description", "pdf-reading"] as const;
    const store = d1Store(D1_RECORD);
    const cred = store.profiles[D1];
    if (cred?.type === "api_key") {
      cred.servedKinds = [...kinds];
    }
    store.accountPlace = { [D1]: "not_routable" };
    store.accountKindPlaces = {
      [D1]: { places: { "image-description": "not_routable", "pdf-reading": "not_routable" } },
    };

    await reconcileProviderUsageCooldowns({ updatedAt: READ_AT, providers: [d1Snapshot(D1_WINDOWS)] }, READ_AT);
    expect(store.usageStats?.[D1]?.usageCooldownUntil).toBeUndefined();

    for (const pool of pools) {
      for (const kind of kinds) {
        const gemini = verdictFor(store, pool, "gemini-4-neon-xhigh", kind);
        expect(gemini.reason).toBe("only_when_picked_account");
        expect(gemini.automatic).toBe(false);
        expect(gemini.pickable).toBe(true);
        expect(gemini.readyProfiles).not.toContain(D1);
      }
    }
  });

  it("leaves a vendor suspension in force though a model group serves (#997's fields untouched)", async () => {
    const suspendedUntil = READ_AT + 24 * 60 * 60_000;
    const store = d1Store({
      ...D1_RECORD,
      errorCount: 1,
      disabledUntil: suspendedUntil,
      disabledReason: "suspended",
      failureCounts: { suspended: 1 },
    });

    await reconcileProviderUsageCooldowns({ updatedAt: READ_AT, providers: [d1Snapshot(D1_WINDOWS)] }, READ_AT);

    const stats = store.usageStats?.[D1];
    expect(stats?.disabledUntil).toBe(suspendedUntil);
    expect(stats?.disabledReason).toBe("suspended");
    expect(stats?.failureCounts).toEqual({ suspended: 1 });
    expect(stats?.errorCount).toBe(1);
    for (const pool of pools) {
      const gemini = verdictFor(store, pool, "gemini-4-neon-xhigh");
      expect(gemini.reason).toBe("cooldown_account");
      expect(gemini.retryAt).toBe(suspendedUntil);
      expect(gemini.automatic).toBe(false);
      expect(gemini.readyProfiles).not.toContain(D1);
    }
  });

  it("returns not_used_in_arc for an unset google-antigravity account (catalogue rev 231 default off)", () => {
    const store = d1Store({}, {});
    for (const pool of pools) {
      const gemini = verdictFor(store, pool, "gemini-4-neon-xhigh");
      expect(gemini.reason).toBe("not_used_in_arc");
      expect(gemini.automatic).toBe(false);
      expect(gemini.pickable).toBe(false);
      expect(gemini.readyProfiles).toEqual([]);
    }
  });
});
