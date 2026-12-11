import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import { PLAN_REFRESH_MAX_AGE_MS } from "../../infra/provider-usage.shared.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { StoredProviderAccount } from "./accounts.js";
import type { AuthProfileStore as OnboardAuthStore } from "./onboard-status.js";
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

function makeStore(): OnboardAuthStore {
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
    accounts: {
      "anthropic:default": {
        provider: "anthropic",
        profileSource: "oauth",
        email: "member@example.test", // pii-ok: synthetic fixture
        plan: "max",
        planLabel: "Claude Max 5x",
        fetchedAt: T0,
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
});
