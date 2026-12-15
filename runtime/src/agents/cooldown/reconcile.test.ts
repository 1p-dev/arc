import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot, UsageSummary, UsageWindow } from "../../infra/provider-usage.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { type CooldownEvent, setCooldownEventSink } from "./events.js";
import { reconcileProviderUsageCooldowns } from "./reconcile.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  clearProfileUsageAndRateLimitCooldowns: vi.fn(async () => {}),
  markProfileUsageCooldown: vi.fn(async () => {}),
  syncUsageSummaryPaidExtra: vi.fn(async () => [] as string[]),
}));

vi.mock("../auth-profiles/store.js", () => ({
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));

vi.mock("../auth-profiles/paid-extra.js", () => ({
  syncUsageSummaryPaidExtra: mocks.syncUsageSummaryPaidExtra,
}));

// Deliberately TOTAL, not an importOriginal spread: the real usage.js reaches
// updateAuthProfileStoreWithLock in store.js, which this file also stubs with a
// listed factory, so spreading turns one complete double into two incomplete
// ones and the suite fails at import. This file lists every export reconcile.ts
// binds; add to it when reconcile.ts binds another.
vi.mock("../auth-profiles/usage.js", () => ({
  clearProfileUsageAndRateLimitCooldowns: mocks.clearProfileUsageAndRateLimitCooldowns,
  hasActiveUsageOrRateLimitCooldown: (
    stats: AuthProfileStore["usageStats"] extends Record<string, infer V> | undefined ? V | undefined : undefined,
    now: number = Date.now(),
  ) => {
    if (!stats) {
      return false;
    }
    if (
      typeof stats.usageCooldownUntil === "number" &&
      Number.isFinite(stats.usageCooldownUntil) &&
      stats.usageCooldownUntil > now
    ) {
      return true;
    }
    if (typeof stats.cooldownUntil === "number" && Number.isFinite(stats.cooldownUntil) && stats.cooldownUntil > now) {
      return true;
    }
    if (stats.modelCooldowns) {
      return Object.values(stats.modelCooldowns).some(
        (entry) => typeof entry?.until === "number" && Number.isFinite(entry.until) && entry.until > now,
      );
    }
    return false;
  },
  markProfileUsageCooldown: mocks.markProfileUsageCooldown,
}));

const NOW = 1_700_000_000_000;
const RESET = NOW + 5 * 60 * 60_000;
const COOLDOWN = NOW + 7 * 24 * 60 * 60_000;
const PROFILE_ID = "openai-codex:default";
const ANTHROPIC_PROFILE_ID = "anthropic:default";

function makeStore(overrides: AuthProfileStore["usageStats"] = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [PROFILE_ID]: { type: "token", provider: "openai-codex", token: "token" },
      "openai-codex:work": { type: "token", provider: "openai-codex", token: "token-2" },
      [ANTHROPIC_PROFILE_ID]: { type: "token", provider: "anthropic", token: "token-3" },
    },
    usageStats: {
      [PROFILE_ID]: {
        usageCooldownUntil: COOLDOWN,
        usageCooldownReason: "weekly-limit",
        lastFailureAt: NOW - 60_000,
      },
      ...overrides,
    },
  };
}

function makeSummary(params: {
  windows: UsageWindow[];
  profileId?: string;
  error?: string;
  updatedAt?: number;
  lastSuccessAt?: number;
  stale?: boolean;
  provider?: ProviderUsageSnapshot["provider"];
  extraUsage?: ProviderUsageSnapshot["extraUsage"];
}): UsageSummary {
  return {
    updatedAt: params.updatedAt ?? NOW,
    providers: [
      {
        provider: params.provider ?? "openai-codex",
        displayName: params.provider === "anthropic" ? "Claude" : "ChatGPT",
        ...(params.extraUsage ? { extraUsage: params.extraUsage } : {}),
        profileId: params.profileId ?? PROFILE_ID,
        windows: params.windows,
        error: params.error,
        observedAt: params.updatedAt ?? NOW,
        lastSuccessAt: params.lastSuccessAt ?? params.updatedAt ?? NOW,
        stale: params.stale,
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clearProfileUsageAndRateLimitCooldowns.mockResolvedValue(undefined);
  mocks.markProfileUsageCooldown.mockResolvedValue(undefined);
  mocks.syncUsageSummaryPaidExtra.mockResolvedValue([]);
});

afterEach(() => setCooldownEventSink(null));

describe("reconcileProviderUsageCooldowns", () => {
  it("clears an active cooldown when a newer meter read proves an early reset", async () => {
    const store = makeStore();
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((event) => fired.push(event));

    const cleared = await reconcileProviderUsageCooldowns(
      makeSummary({ windows: [{ label: "Week", usedPercent: 0, resetAt: RESET }] }),
      NOW,
    );

    expect(cleared).toEqual([PROFILE_ID]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).toHaveBeenCalledWith({
      store,
      profileId: PROFILE_ID,
      now: NOW,
      observedAt: NOW,
      clearModelCooldowns: true,
    });
    expect(fired).toEqual([{ type: "cleared", profileId: PROFILE_ID, provider: "openai-codex" }]);
  });

  it("clears transient rate-limit cooldownUntil and modelCooldowns when a newer meter read shows quota reopened", async () => {
    const store = makeStore({
      [PROFILE_ID]: {
        cooldownUntil: COOLDOWN,
        modelCooldowns: {
          "gpt-5.4": { until: COOLDOWN, reason: "rate_limit" },
        },
        lastFailureAt: NOW - 60_000,
      },
    });
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);

    const cleared = await reconcileProviderUsageCooldowns(
      makeSummary({ windows: [{ label: "5h", usedPercent: 12, resetAt: RESET }] }),
      NOW,
    );

    expect(cleared).toEqual([PROFILE_ID]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).toHaveBeenCalledWith({
      store,
      profileId: PROFILE_ID,
      now: NOW,
      observedAt: NOW,
      clearModelCooldowns: true,
    });
  });

  it("does not clear transient cooldownUntil or modelCooldowns when the reading is older than lastFailureAt", async () => {
    const store = makeStore({
      [PROFILE_ID]: {
        cooldownUntil: COOLDOWN,
        modelCooldowns: {
          "gpt-5.4": { until: COOLDOWN, reason: "rate_limit" },
        },
        lastFailureAt: NOW + 1_000,
      },
    });
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);

    const cleared = await reconcileProviderUsageCooldowns(
      makeSummary({ windows: [{ label: "5h", usedPercent: 12, resetAt: RESET }], updatedAt: NOW }),
      NOW,
    );

    expect(cleared).toEqual([]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("does not clear while any active bounded window is still full", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(makeStore());

    const cleared = await reconcileProviderUsageCooldowns(
      makeSummary({
        windows: [
          { label: "Five hours", usedPercent: 20, resetAt: RESET },
          { label: "Week", usedPercent: 100, resetAt: RESET + 60_000 },
        ],
      }),
      NOW,
    );

    expect(cleared).toEqual([]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
    expect(mocks.markProfileUsageCooldown).not.toHaveBeenCalled();
    expect(mocks.loadAuthProfileStoreForRuntime).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: "5-hour window",
      windows: [
        { label: "5h", usedPercent: 100, resetAt: RESET },
        { label: "Week", usedPercent: 85, resetAt: RESET + 60_000 },
      ],
      until: RESET,
      reason: "5h-limit",
    },
    {
      label: "weekly window",
      windows: [
        { label: "5h", usedPercent: 85, resetAt: RESET },
        { label: "Week", usedPercent: 100, resetAt: RESET + 60_000 },
      ],
      until: RESET + 60_000,
      reason: "weekly-limit",
    },
  ])("sets an account cooldown when the $label reaches 100%", async ({ windows, until, reason }) => {
    const store = makeStore({ [PROFILE_ID]: {} });
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((event) => fired.push(event));

    const cleared = await reconcileProviderUsageCooldowns(makeSummary({ windows }), NOW);

    expect(cleared).toEqual([]);
    expect(mocks.markProfileUsageCooldown).toHaveBeenCalledWith({
      store,
      profileId: PROFILE_ID,
      until,
      reason,
      now: NOW,
    });
    expect(fired).toEqual([{ type: "set", profileId: PROFILE_ID, provider: "openai-codex", until, reason }]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("applies the same full-window rule to Claude accounts", async () => {
    const profileId = "anthropic:default";
    const store = makeStore();
    store.profiles[profileId] = { type: "oauth", provider: "anthropic", expires: RESET };
    store.usageStats![profileId] = {};
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    const summary = makeSummary({
      windows: [{ label: "Week", usedPercent: 100, resetAt: RESET }],
    });
    summary.providers[0] = {
      ...summary.providers[0],
      provider: "anthropic",
      displayName: "Claude",
      profileId,
    };

    await reconcileProviderUsageCooldowns(summary, NOW);

    expect(mocks.markProfileUsageCooldown).toHaveBeenCalledWith({
      store,
      profileId,
      until: RESET,
      reason: "weekly-limit",
      now: NOW,
    });
  });

  it("does not cool a Claude account when only its Fable 5 allowance is full", async () => {
    const profileId = "anthropic:default";
    const store = makeStore();
    store.profiles[profileId] = { type: "oauth", provider: "anthropic", expires: RESET };
    store.usageStats![profileId] = {};
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    const summary = makeSummary({
      windows: [
        { label: "5h", usedPercent: 20, resetAt: RESET },
        { label: "Week", usedPercent: 80, resetAt: RESET + 60_000 },
        {
          label: "Fable 5",
          usedPercent: 100,
          resetAt: RESET + 60_000,
          accountWide: false,
        },
      ],
    });
    summary.providers[0] = {
      ...summary.providers[0],
      provider: "anthropic",
      displayName: "Claude",
      profileId,
    };

    await reconcileProviderUsageCooldowns(summary, NOW);

    expect(mocks.markProfileUsageCooldown).not.toHaveBeenCalled();
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("does not change cooldown state from a stale full meter", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(makeStore({ [PROFILE_ID]: {} }));

    const cleared = await reconcileProviderUsageCooldowns(
      makeSummary({
        windows: [{ label: "Week", usedPercent: 100, resetAt: RESET }],
        stale: true,
      }),
      NOW,
    );

    expect(cleared).toEqual([]);
    expect(mocks.loadAuthProfileStoreForRuntime).not.toHaveBeenCalled();
    expect(mocks.markProfileUsageCooldown).not.toHaveBeenCalled();
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("treats errored, unbounded, and provider-only snapshots as inconclusive", async () => {
    const summaries = [
      makeSummary({
        windows: [{ label: "Week", usedPercent: 10, resetAt: RESET }],
        error: "Timeout",
      }),
      makeSummary({ windows: [{ label: "Week", usedPercent: 10 }] }),
      {
        ...makeSummary({ windows: [{ label: "Week", usedPercent: 10, resetAt: RESET }] }),
        providers: [
          {
            provider: "openai-codex" as const,
            displayName: "ChatGPT",
            windows: [{ label: "Week", usedPercent: 10, resetAt: RESET }],
          },
        ],
      },
    ];

    for (const summary of summaries) {
      await expect(reconcileProviderUsageCooldowns(summary, NOW)).resolves.toEqual([]);
    }
    expect(mocks.loadAuthProfileStoreForRuntime).not.toHaveBeenCalled();
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("cannot clear from a cached reading older than the latest failure", async () => {
    const store = makeStore({
      [PROFILE_ID]: {
        usageCooldownUntil: COOLDOWN,
        usageCooldownReason: "weekly-limit",
        lastFailureAt: NOW + 1,
      },
    });
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);

    const cleared = await reconcileProviderUsageCooldowns(
      makeSummary({
        windows: [{ label: "Week", usedPercent: 10, resetAt: RESET }],
        updatedAt: NOW,
      }),
      NOW,
    );

    expect(cleared).toEqual([]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("cannot clear from last-good data retained after a failed refresh", async () => {
    const store = makeStore({
      [PROFILE_ID]: {
        usageCooldownUntil: COOLDOWN,
        usageCooldownReason: "weekly-limit",
        lastFailureAt: NOW,
      },
    });
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    const summary = makeSummary({
      windows: [{ label: "Week", usedPercent: 10, resetAt: RESET }],
      updatedAt: NOW + 60_000,
      lastSuccessAt: NOW - 60_000,
    });
    summary.providers[0].refreshIssue = {
      message: "Rate limited",
      observedAt: NOW + 60_000,
      retryAt: NOW + 15 * 60_000,
    };

    const cleared = await reconcileProviderUsageCooldowns(summary, NOW);

    expect(cleared).toEqual([]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("clears only the recovered account", async () => {
    const otherProfileId = "openai-codex:work";
    const store = makeStore({
      [otherProfileId]: {
        usageCooldownUntil: COOLDOWN,
        usageCooldownReason: "weekly-limit",
        lastFailureAt: NOW - 60_000,
      },
    });
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    const summary = makeSummary({
      windows: [{ label: "Week", usedPercent: 10, resetAt: RESET }],
    });
    summary.providers.push({
      provider: "openai-codex",
      displayName: "ChatGPT",
      profileId: otherProfileId,
      windows: [{ label: "Week", usedPercent: 100, resetAt: RESET }],
    });

    const cleared = await reconcileProviderUsageCooldowns(summary, NOW);

    expect(cleared).toEqual([PROFILE_ID]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).toHaveBeenCalledTimes(1);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).toHaveBeenCalledWith({
      store,
      profileId: PROFILE_ID,
      now: NOW,
      observedAt: NOW,
      clearModelCooldowns: true,
    });
  });
});

/**
 * The live symptom (2026-09-14): an Anthropic subscription with extra usage on
 * keeps being served past 100%, but `usage.status` polls this reconciler, which
 * re-benched the account on every poll. Clearing it once is not enough -- the
 * next poll carries the same 100% reading and must not put it back.
 */
describe("reconcileProviderUsageCooldowns with Anthropic extra usage", () => {
  const MAXED = [
    { label: "5h", usedPercent: 100, resetAt: RESET },
    { label: "Week", usedPercent: 100, resetAt: RESET + 60_000 },
  ];

  function extraUsageSummary() {
    return makeSummary({
      windows: MAXED,
      provider: "anthropic",
      profileId: ANTHROPIC_PROFILE_ID,
      extraUsage: { enabled: true, canServe: true, usedPercent: 42 },
    });
  }

  it("clears a usage cooldown on an account extra usage is still serving", async () => {
    const store = makeStore({
      [ANTHROPIC_PROFILE_ID]: { usageCooldownUntil: COOLDOWN, usageCooldownReason: "weekly-limit" },
    });
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((event) => fired.push(event));

    const cleared = await reconcileProviderUsageCooldowns(extraUsageSummary(), NOW);

    expect(cleared).toEqual([ANTHROPIC_PROFILE_ID]);
    expect(mocks.markProfileUsageCooldown).not.toHaveBeenCalled();
    expect(fired).toEqual([{ type: "cleared", profileId: ANTHROPIC_PROFILE_ID, provider: "anthropic" }]);
  });

  it("does not re-set the cooldown on the next poll of the same reading", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(makeStore({ [ANTHROPIC_PROFILE_ID]: {} }));

    const cleared = await reconcileProviderUsageCooldowns(extraUsageSummary(), NOW);

    expect(cleared).toEqual([]);
    expect(mocks.markProfileUsageCooldown).not.toHaveBeenCalled();
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
  });

  it("still benches the account once the extra-usage credits stop paying", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(makeStore({ [ANTHROPIC_PROFILE_ID]: {} }));

    await reconcileProviderUsageCooldowns(
      makeSummary({
        windows: MAXED,
        provider: "anthropic",
        profileId: ANTHROPIC_PROFILE_ID,
        extraUsage: { enabled: true, canServe: false, spendLimitReached: true },
      }),
      NOW,
    );

    expect(mocks.markProfileUsageCooldown).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: ANTHROPIC_PROFILE_ID, until: RESET + 60_000, reason: "weekly-limit" }),
    );
    expect(mocks.syncUsageSummaryPaidExtra).toHaveBeenCalledTimes(1);
  });
});

describe("reconcileProviderUsageCooldowns for multi-group Antigravity via accounts", () => {
  const AG_PROFILE = "google-antigravity:via:cliproxy:a2";

  it("benches an all-groups-blocked Antigravity account and clears it when all groups recover", async () => {
    const store = makeStore({ [AG_PROFILE]: {} });
    store.profiles[AG_PROFILE] = {
      type: "api_key",
      provider: "google-antigravity",
      key: "router-client-key", // secret-scan-ok: inert fixture
      accountKind: "subscription",
      servedModels: ["gemini-3.1-pro"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a2",
        ref: "d1-ref",
        label: "CLIProxyAPI",
      },
    };
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);

    const blockedSummary = makeSummary({
      provider: "google-antigravity",
      profileId: AG_PROFILE,
      windows: [
        { label: "Gemini Models · Week", usedPercent: 100, resetAt: COOLDOWN, blocked: true, accountWide: false },
        {
          label: "Claude and GPT models · Week",
          usedPercent: 100,
          resetAt: COOLDOWN,
          blocked: true,
          accountWide: false,
        },
      ],
    });
    blockedSummary.providers[0].status = "blocked";

    await reconcileProviderUsageCooldowns(blockedSummary, NOW);
    expect(mocks.markProfileUsageCooldown).toHaveBeenCalledWith({
      store,
      profileId: AG_PROFILE,
      until: COOLDOWN,
      reason: "weekly-limit",
      now: NOW,
    });

    vi.clearAllMocks();
    store.usageStats![AG_PROFILE] = {
      usageCooldownUntil: COOLDOWN,
      usageCooldownReason: "weekly-limit",
      lastFailureAt: NOW - 60_000,
    };
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);

    const recoveredSummary = makeSummary({
      provider: "google-antigravity",
      profileId: AG_PROFILE,
      windows: [
        { label: "Gemini Models · 5h", usedPercent: 0, resetAt: RESET, accountWide: false },
        { label: "Gemini Models · Week", usedPercent: 45, resetAt: COOLDOWN, accountWide: false },
        { label: "Claude and GPT models · Week", usedPercent: 10, resetAt: COOLDOWN, accountWide: false },
      ],
    });
    recoveredSummary.providers[0].status = "active";

    const cleared = await reconcileProviderUsageCooldowns(recoveredSummary, NOW);
    expect(cleared).toEqual([AG_PROFILE]);
    expect(mocks.clearProfileUsageAndRateLimitCooldowns).toHaveBeenCalledWith({
      store,
      profileId: AG_PROFILE,
      now: NOW,
      observedAt: NOW,
      clearModelCooldowns: true,
    });
  });

  it("writes NO account-wide usageCooldownUntil on a8 when Claude/GPT Week is 100% (accountWide:false) while Gemini Week 38% and 5h 15% are healthy", async () => {
    const profileA8 = "google-antigravity:via:cliproxy:a8";
    const store = makeStore({
      [profileA8]: {
        modelCooldowns: {
          "claude-opus-5-5": { until: COOLDOWN, reason: "model_cooldown" },
        },
        lastFailureAt: NOW - 60_000,
      },
    });
    store.profiles[profileA8] = {
      type: "api_key",
      provider: "google-antigravity",
      key: "router-client-key", // secret-scan-ok: inert fixture
      accountKind: "subscription",
      servedModels: ["gemini-4-neon-xhigh", "claude-opus-5-5"],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a8",
        ref: "a8-ref",
        label: "CLIProxyAPI",
      },
    };
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);

    for (const status of ["active", "blocked"] as const) {
      vi.clearAllMocks();
      mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store);
      const a8Summary = makeSummary({
        provider: "google-antigravity",
        profileId: profileA8,
        windows: [
          { label: "Gemini Models · Week", usedPercent: 38, resetAt: COOLDOWN, accountWide: false },
          { label: "Gemini Models · 5h", usedPercent: 15, resetAt: RESET, accountWide: false },
          {
            label: "Claude and GPT models · Week",
            usedPercent: 100,
            resetAt: COOLDOWN,
            blocked: true,
            accountWide: false,
          },
        ],
      });
      a8Summary.providers[0].status = status;
      // The real clear changes nothing here: the only hold is on a spent group's model.
      mocks.clearProfileUsageAndRateLimitCooldowns.mockResolvedValue(false as never);

      const cleared = await reconcileProviderUsageCooldowns(a8Summary, NOW);
      expect(cleared).toEqual([]);
      expect(mocks.markProfileUsageCooldown).not.toHaveBeenCalled();
      if (status === "blocked") {
        expect(mocks.clearProfileUsageAndRateLimitCooldowns).not.toHaveBeenCalled();
        continue;
      }
      // Gemini serves: only holds on Gemini models may end; the Claude hold is kept.
      const call = mocks.clearProfileUsageAndRateLimitCooldowns.mock.calls[0] as unknown as [
        { clearModelCooldowns: (modelId: string) => boolean },
      ];
      expect(call[0].clearModelCooldowns("claude-opus-5-5")).toBe(false);
      expect(call[0].clearModelCooldowns("gemini-4-neon-xhigh")).toBe(true);
    }
  });
});
