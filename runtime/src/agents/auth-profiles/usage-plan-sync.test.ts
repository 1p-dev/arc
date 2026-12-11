import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import { PLAN_REFRESH_MAX_AGE_MS } from "../../infra/provider-usage.shared.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { StoredProviderAccount } from "./accounts.js";
import type { AuthProfileStore } from "./types.js";
import {
  refreshDirectAccountPlanFromUsageSnapshot,
  resetDirectAccountPlanRefreshStateForTests,
} from "./usage-plan-sync.js";

const T0 = Date.parse("2026-12-10T18:52:00Z");
const T_UPGRADE = Date.parse("2026-12-11T09:30:00Z");
const TOKEN = "test-direct-claude-access-token"; // secret-scan-ok: inert fixture
const EXPIRES = T_UPGRADE + 3_600_000;

function makeAuth(overrides: Partial<ProviderAuth> = {}): ProviderAuth {
  return {
    provider: "anthropic",
    token: TOKEN,
    profileId: "anthropic:default",
    credentialType: "oauth",
    account: {
      provider: "anthropic",
      profileSource: "oauth",
      email: "member@example.test", // pii-ok: synthetic fixture
      plan: "max",
      planLabel: "Claude Max 5x",
      fetchedAt: T0,
    },
    ...overrides,
  };
}

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default": {
        type: "oauth",
        provider: "anthropic",
        access: TOKEN, // secret-scan-ok: inert fixture
        refresh: "test-refresh", // secret-scan-ok: inert fixture
        expires: EXPIRES,
      },
    },
  };
}

describe("refreshDirectAccountPlanFromUsageSnapshot", () => {
  beforeEach(() => {
    resetDirectAccountPlanRefreshStateForTests();
  });

  it("skips refresh when usage grows normally within the daily window", async () => {
    const fetchIdentity = vi.fn();
    const upsertAccount = vi.fn();
    const resetAt = T_UPGRADE + 3 * 3_600_000;

    const patch = await refreshDirectAccountPlanFromUsageSnapshot(
      {
        snapshot: {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:default",
          windows: [{ label: "5h", usedPercent: 35, resetAt }],
        },
        auth: makeAuth(),
        context: {
          previous: {
            provider: "anthropic",
            displayName: "Claude",
            profileId: "anthropic:default",
            windows: [{ label: "5h", usedPercent: 20, resetAt }],
          },
        },
        now: T_UPGRADE,
        agentDir: "/tmp/test-agent-dir",
        fetchFn: vi.fn() as unknown as typeof fetch,
      },
      {
        supportsIdentity: async () => true,
        fetchIdentity,
        loadStore: () => makeStore(),
        upsertAccount: upsertAccount as never,
      },
    );

    expect(patch).toBeUndefined();
    expect(fetchIdentity).not.toHaveBeenCalled();
    expect(upsertAccount).not.toHaveBeenCalled();
  });

  it("refreshes a direct Claude OAuth account's plan on a usage reset and persists the new tier", async () => {
    const persistedAccounts: Record<string, StoredProviderAccount> = {};
    const fetchIdentity = vi.fn(async () => ({
      account: {
        provider: "anthropic",
        profileSource: "oauth" as const,
        email: "member@example.test", // pii-ok: synthetic fixture
        plan: "max",
        planLabel: "Claude Max 20x",
        rateTier: "default_claude_max_20x",
        fetchedAt: T_UPGRADE,
      },
      mergeExisting: false,
    }));
    const upsertAccount = vi.fn(async (params: { profileId: string; account: StoredProviderAccount }) => {
      persistedAccounts[params.profileId] = params.account;
      return { version: 1, profiles: {}, accounts: persistedAccounts };
    });

    const previous: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:default",
      windows: [
        { label: "5h", usedPercent: 60, resetAt: T_UPGRADE + 3_600_000 },
        { label: "Week", usedPercent: 40, resetAt: T_UPGRADE + 5 * 86_400_000 },
      ],
    };
    const next: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      profileId: "anthropic:default",
      windows: [
        { label: "5h", usedPercent: 0 },
        { label: "Week", usedPercent: 0 },
      ],
    };

    const patch = await refreshDirectAccountPlanFromUsageSnapshot(
      {
        snapshot: next,
        auth: makeAuth(),
        context: { previous },
        now: T_UPGRADE,
        agentDir: "/tmp/test-agent-dir",
        fetchFn: vi.fn() as unknown as typeof fetch,
      },
      {
        supportsIdentity: async () => true,
        fetchIdentity,
        loadStore: () => makeStore(),
        upsertAccount: upsertAccount as never,
      },
    );

    expect(fetchIdentity).toHaveBeenCalledTimes(1);
    expect(upsertAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "anthropic:default",
        expectedOAuthCredential: { access: TOKEN, expires: EXPIRES },
      }),
    );
    expect(persistedAccounts["anthropic:default"]).toMatchObject({
      planLabel: "Claude Max 20x",
      fetchedAt: T_UPGRADE,
    });
    expect(patch).toEqual({ plan: "Claude Max 20x", planObservedAt: T_UPGRADE });
  });

  it("refreshes a direct OAuth account's plan once the daily backstop expires or on force refresh", async () => {
    const tDaily = T0 + PLAN_REFRESH_MAX_AGE_MS + 1_000;
    const fetchIdentity = vi.fn(async () => ({
      account: {
        provider: "anthropic",
        profileSource: "oauth" as const,
        plan: "max",
        planLabel: "Claude Max 20x",
        fetchedAt: tDaily,
      },
    }));
    const upsertAccount = vi.fn(async (params: { profileId: string; account: StoredProviderAccount }) => ({
      version: 1,
      profiles: {},
      accounts: { [params.profileId]: params.account },
    }));

    const patchDaily = await refreshDirectAccountPlanFromUsageSnapshot(
      {
        snapshot: {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:default",
          windows: [{ label: "5h", usedPercent: 10 }],
        },
        auth: makeAuth(),
        now: tDaily,
        agentDir: "/tmp/test-agent-dir",
        fetchFn: vi.fn() as unknown as typeof fetch,
      },
      {
        supportsIdentity: async () => true,
        fetchIdentity,
        loadStore: () => makeStore(),
        upsertAccount: upsertAccount as never,
      },
    );

    expect(fetchIdentity).toHaveBeenCalledTimes(1);
    expect(patchDaily).toEqual({ plan: "Claude Max 20x", planObservedAt: tDaily });

    // Force refresh triggers immediately even within the daily window.
    const patchForce = await refreshDirectAccountPlanFromUsageSnapshot(
      {
        snapshot: {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:default",
          windows: [{ label: "5h", usedPercent: 10 }],
        },
        auth: makeAuth({ account: { ...makeAuth().account, fetchedAt: tDaily } }),
        context: { force: true },
        now: tDaily + 10_000,
        agentDir: "/tmp/test-agent-dir",
        fetchFn: vi.fn() as unknown as typeof fetch,
      },
      {
        supportsIdentity: async () => true,
        fetchIdentity,
        loadStore: () => makeStore(),
        upsertAccount: upsertAccount as never,
      },
    );

    expect(fetchIdentity).toHaveBeenCalledTimes(2);
    expect(patchForce).toEqual({ plan: "Claude Max 20x", planObservedAt: tDaily + 10_000 });
  });

  it("does not loop on planless xAI OAuth accounts or failing identity endpoints over an hour of 5-minute polls", async () => {
    const fetchXai = vi.fn(async () => ({
      account: {
        provider: "xai-subscription",
        profileSource: "oauth" as const,
        email: "xai@example.com",
        fetchedAt: T_UPGRADE,
      },
      mergeExisting: true,
    }));
    const upsertXai = vi.fn(async (params: { profileId: string; account: StoredProviderAccount }) => ({
      version: 1,
      profiles: {},
      accounts: { [params.profileId]: params.account },
    }));
    const xaiStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "xai-subscription:default": {
          type: "oauth",
          provider: "xai-subscription",
          access: TOKEN, // secret-scan-ok: inert fixture
          refresh: "test-refresh", // secret-scan-ok: inert fixture
          expires: EXPIRES,
        },
      },
    };

    // Case A: Fresh fetchedAt with no plan -> 0 reads, 0 writes across 12 polls (1h).
    for (let i = 0; i < 12; i += 1) {
      const patch = await refreshDirectAccountPlanFromUsageSnapshot(
        {
          snapshot: {
            provider: "xai-subscription",
            displayName: "xAI",
            profileId: "xai-subscription:default",
            windows: [{ label: "5h", usedPercent: 10 }],
          },
          auth: makeAuth({
            provider: "xai-subscription",
            profileId: "xai-subscription:default",
            account: {
              provider: "xai-subscription",
              profileSource: "oauth",
              email: "xai@example.com",
              fetchedAt: T_UPGRADE - 60_000,
            },
          }),
          now: T_UPGRADE + i * 5 * 60_000,
          agentDir: "/tmp/test-agent-dir",
          fetchFn: vi.fn() as unknown as typeof fetch,
        },
        {
          supportsIdentity: async () => true,
          fetchIdentity: fetchXai,
          loadStore: () => xaiStore,
          upsertAccount: upsertXai as never,
        },
      );
      expect(patch).toBeUndefined();
    }
    expect(fetchXai).toHaveBeenCalledTimes(0);
    expect(upsertXai).toHaveBeenCalledTimes(0);

    // Case B: Stale fetchedAt (>= 24h) on planless xAI -> at most 1 read and 1 write across 12 polls.
    for (let i = 0; i < 12; i += 1) {
      await refreshDirectAccountPlanFromUsageSnapshot(
        {
          snapshot: {
            provider: "xai-subscription",
            displayName: "xAI",
            profileId: "xai-subscription:default",
            windows: [{ label: "5h", usedPercent: 10 }],
          },
          auth: makeAuth({
            provider: "xai-subscription",
            profileId: "xai-subscription:default",
            account: {
              provider: "xai-subscription",
              profileSource: "oauth",
              email: "xai@example.com",
              fetchedAt: T0,
            },
          }),
          now: T0 + PLAN_REFRESH_MAX_AGE_MS + i * 5 * 60_000,
          agentDir: "/tmp/test-agent-dir",
          fetchFn: vi.fn() as unknown as typeof fetch,
        },
        {
          supportsIdentity: async () => true,
          fetchIdentity: fetchXai,
          loadStore: () => xaiStore,
          upsertAccount: upsertXai as never,
        },
      );
    }
    expect(fetchXai).toHaveBeenCalledTimes(1);
    expect(upsertXai).toHaveBeenCalledTimes(1);

    // Case C: Stale Anthropic account (>= 24h) whose /api/oauth/profile keeps failing (403),
    // even when snapshot.plan carries the echoed stored planLabel + fetchedAt from stampAccountIdentity ->
    // 1 read, 0 upserts across 1h (must never fabricate fetchedAt = now for an echoed label).
    const fetch403 = vi.fn(async () => undefined);
    const upsert403 = vi.fn();
    for (let i = 0; i < 12; i += 1) {
      const patch = await refreshDirectAccountPlanFromUsageSnapshot(
        {
          snapshot: {
            provider: "anthropic",
            displayName: "Claude",
            profileId: "anthropic:default",
            plan: "Claude Max 5x",
            planObservedAt: T0,
            windows: [{ label: "5h", usedPercent: 10 }],
          },
          auth: makeAuth(),
          now: T0 + PLAN_REFRESH_MAX_AGE_MS + 60 * 60_000 + i * 5 * 60_000,
          agentDir: "/tmp/test-agent-dir",
          fetchFn: vi.fn() as unknown as typeof fetch,
        },
        {
          supportsIdentity: async () => true,
          fetchIdentity: fetch403,
          loadStore: () => makeStore(),
          upsertAccount: upsert403 as never,
        },
      );
      expect(patch).toBeUndefined();
    }
    expect(fetch403).toHaveBeenCalledTimes(1);
    expect(upsert403).toHaveBeenCalledTimes(0);
  });

  it("handles Codex credit-balance plan text without looping or dropping balance, and prefers live usage tier over stale JWT", async () => {
    const codexStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          access: TOKEN, // secret-scan-ok: inert fixture
          refresh: "test-refresh", // secret-scan-ok: inert fixture
          expires: EXPIRES,
        },
      },
    };
    const fetchJwtPro = vi.fn(async () => ({
      account: {
        provider: "openai-codex",
        profileSource: "oauth" as const,
        email: "codex@example.com",
        plan: "pro",
        planLabel: "ChatGPT Pro",
        fetchedAt: T_UPGRADE,
      },
      mergeExisting: true,
    }));
    const upsertCodex = vi.fn(async (params: { profileId: string; account: StoredProviderAccount }) => ({
      version: 1,
      profiles: {},
      accounts: { [params.profileId]: params.account },
    }));

    // Case 2a: Codex `"pro ($0.00)"` matches stored `"ChatGPT Pro"` across 30 2-min polls -> 0 reads, 0 writes.
    const codexProAuth = makeAuth({
      provider: "openai-codex",
      profileId: "openai-codex:default",
      account: {
        provider: "openai-codex",
        profileSource: "oauth",
        email: "codex@example.com",
        plan: "pro",
        planLabel: "ChatGPT Pro",
        fetchedAt: T_UPGRADE - 60_000,
      },
    });
    for (let i = 0; i < 30; i += 1) {
      const patch = await refreshDirectAccountPlanFromUsageSnapshot(
        {
          snapshot: {
            provider: "openai-codex",
            displayName: "Codex",
            profileId: "openai-codex:default",
            plan: "pro ($0.00)",
            windows: [{ label: "5h", usedPercent: 12 }],
          },
          auth: codexProAuth,
          now: T_UPGRADE + i * 2 * 60_000,
          agentDir: "/tmp/test-agent-dir",
          fetchFn: vi.fn() as unknown as typeof fetch,
        },
        {
          supportsIdentity: async () => true,
          fetchIdentity: fetchJwtPro,
          loadStore: () => codexStore,
          upsertAccount: upsertCodex as never,
        },
      );
      expect(patch).toBeUndefined();
    }
    expect(fetchJwtPro).toHaveBeenCalledTimes(0);
    expect(upsertCodex).toHaveBeenCalledTimes(0);

    // Force refresh on `"pro ($0.00)"` must preserve credit-balance text by omitting `plan` from patch.
    const forcePatch = await refreshDirectAccountPlanFromUsageSnapshot(
      {
        snapshot: {
          provider: "openai-codex",
          displayName: "Codex",
          profileId: "openai-codex:default",
          plan: "pro ($0.00)",
          windows: [{ label: "5h", usedPercent: 12 }],
        },
        auth: codexProAuth,
        context: { force: true },
        now: T_UPGRADE + 60 * 60_000,
        agentDir: "/tmp/test-agent-dir",
        fetchFn: vi.fn() as unknown as typeof fetch,
      },
      {
        supportsIdentity: async () => true,
        fetchIdentity: fetchJwtPro,
        loadStore: () => codexStore,
        upsertAccount: upsertCodex as never,
      },
    );
    expect(forcePatch).toEqual({ planObservedAt: T_UPGRADE + 60 * 60_000 });
    expect(forcePatch?.plan).toBeUndefined();

    // Case 2b: Usage returns upgraded `"pro"` while stale JWT still decodes `"plus"` -> usage tier wins and runs <= 1/hr.
    resetDirectAccountPlanRefreshStateForTests();
    const fetchStaleJwtPlus = vi.fn(async () => ({
      account: {
        provider: "openai-codex",
        profileSource: "oauth" as const,
        email: "codex@example.com",
        plan: "plus",
        planLabel: "ChatGPT Plus",
        fetchedAt: T_UPGRADE,
      },
      mergeExisting: true,
    }));
    const upsertUpgrade = vi.fn(async (params: { profileId: string; account: StoredProviderAccount }) => ({
      version: 1,
      profiles: {},
      accounts: { [params.profileId]: params.account },
    }));
    const codexPlusAuth = makeAuth({
      provider: "openai-codex",
      profileId: "openai-codex:default",
      account: {
        provider: "openai-codex",
        profileSource: "oauth",
        email: "codex@example.com",
        plan: "plus",
        planLabel: "ChatGPT Plus",
        fetchedAt: T_UPGRADE - 60_000,
      },
    });
    let firstPatch: Awaited<ReturnType<typeof refreshDirectAccountPlanFromUsageSnapshot>>;
    for (let i = 0; i < 30; i += 1) {
      const patch = await refreshDirectAccountPlanFromUsageSnapshot(
        {
          snapshot: {
            provider: "openai-codex",
            displayName: "Codex",
            profileId: "openai-codex:default",
            plan: "pro",
            windows: [{ label: "5h", usedPercent: 0 }],
          },
          auth: codexPlusAuth,
          now: T_UPGRADE + i * 2 * 60_000,
          agentDir: "/tmp/test-agent-dir",
          fetchFn: vi.fn() as unknown as typeof fetch,
        },
        {
          supportsIdentity: async () => true,
          fetchIdentity: fetchStaleJwtPlus,
          loadStore: () => codexStore,
          upsertAccount: upsertUpgrade as never,
        },
      );
      if (i === 0) {
        firstPatch = patch;
      } else {
        expect(patch).toBeUndefined();
      }
    }
    expect(fetchStaleJwtPlus).toHaveBeenCalledTimes(1);
    expect(upsertUpgrade).toHaveBeenCalledTimes(1);
    expect(upsertUpgrade).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({
          plan: "pro",
          planLabel: "ChatGPT Pro",
          email: "codex@example.com",
        }),
      }),
    );
    expect(firstPatch).toEqual({ plan: "ChatGPT Pro", planObservedAt: T_UPGRADE });
  });
});
