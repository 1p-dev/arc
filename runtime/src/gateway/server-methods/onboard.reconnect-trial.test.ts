import { afterEach, describe, expect, it, vi } from "vitest";
import { yesRecord } from "../../agents/auth-profiles/account-yes.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { accountPlanMetadata } from "../../canon/account-plan.js";
import { PLAYER_ONE_TRIAL_PROVIDER_ID, playerOnePlanProfileId } from "../../canon/player-one-plans.js";

const mocks = vi.hoisted(() => ({
  maybeRefreshProviderDiscovery: vi.fn(),
  checkOnboardStatus: vi.fn(),
  backfillAccountProfiles: vi.fn(async () => {}),
  authStore: { version: 1, profiles: {} } as AuthProfileStore,
  authStoreThrow: false,
  authStoreLoadError: null as Error | null,
}));

vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  maybeRefreshProviderDiscovery: mocks.maybeRefreshProviderDiscovery,
}));
vi.mock("../../agents/auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: mocks.checkOnboardStatus,
}));
vi.mock("../../agents/auth-profiles/account-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/account-identity.js")>()),
  backfillAccountProfiles: mocks.backfillAccountProfiles,
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => {
    if (mocks.authStoreThrow) {
      throw new Error("auth store unreadable");
    }
    return mocks.authStore;
  },
}));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  getAuthStoreLoadError: () => mocks.authStoreLoadError,
}));

import { onboardHandlers } from "./onboard.js";

const NOW = Date.UTC(2026, 11, 25, 22, 0, 0);
const TRIAL = playerOnePlanProfileId("free-trial", "free-trial");

function trialProfileEntry() {
  return {
    type: "api_key" as const,
    provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
    key: "sk-trial-fixture", // secret-scan-ok: inert fixture
    metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
  };
}

async function callStatus(): Promise<Array<Record<string, unknown>>> {
  let ok = false;
  let payload: unknown;
  await onboardHandlers["onboard.status"]({
    params: {},
    respond: (succeeded: boolean, body?: unknown) => {
      ok = succeeded;
      payload = body;
    },
    context: {
      logGateway: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
    },
  } as never);
  expect(ok).toBe(true);
  return (payload as { providers: Array<Record<string, unknown>> }).providers;
}

afterEach(() => {
  mocks.authStore = { version: 1, profiles: {} };
  mocks.authStoreThrow = false;
  mocks.authStoreLoadError = null;
  mocks.checkOnboardStatus.mockReset();
});

describe("onboard.status reconnectEndsTrial flags beside a stored free trial", () => {
  it("marks turned-off own keys that become routable on reconnect and omits routable or chat-off keys", async () => {
    mocks.authStore = {
      version: 1,
      profiles: {
        [TRIAL]: trialProfileEntry(),
        "kimi:disabled": { type: "api_key", provider: "kimi", key: "sk-kimi-1" }, // secret-scan-ok: inert fixture
        "kimi:active": { type: "api_key", provider: "kimi", key: "sk-kimi-2" }, // secret-scan-ok: inert fixture
        "openai:chat-on-disabled": {
          type: "api_key",
          provider: "openai",
          key: "sk-oa-1", // secret-scan-ok: inert fixture
        },
        "openai:chat-off-disabled": {
          type: "api_key",
          provider: "openai",
          key: "sk-oa-2", // secret-scan-ok: inert fixture
        },
        "synthetic:plan-disabled": {
          type: "api_key",
          provider: "synthetic",
          key: "sk-syn-1", // secret-scan-ok: inert fixture
          metadata: accountPlanMetadata(true),
        },
      },
      operatorDisabled: {
        "kimi:disabled": { setAt: NOW - 10_000 },
        "openai:chat-on-disabled": { setAt: NOW - 10_000 },
        "openai:chat-off-disabled": { setAt: NOW - 10_000 },
        "synthetic:plan-disabled": { setAt: NOW - 10_000 },
      },
      accountYesSince: NOW - 100_000,
      accountPlace: {
        "openai:chat-on-disabled": "routable",
        "openai:chat-off-disabled": "not_routable",
      },
      accountYes: {
        "openai:chat-on-disabled": { chat: yesRecord({ via: "page", now: NOW - 20_000 }, "pay_per_use") },
      },
    };
    mocks.checkOnboardStatus.mockReturnValue({
      hasCredentials: true,
      sources: [],
      providers: [
        { id: "kimi:disabled", provider: "kimi", source: "profile", type: "api_key" },
        { id: "kimi:active", provider: "kimi", source: "profile", type: "api_key" },
        { id: "openai:chat-on-disabled", provider: "openai", source: "profile", type: "api_key" },
        { id: "openai:chat-off-disabled", provider: "openai", source: "profile", type: "api_key" },
        { id: "synthetic:plan-disabled", provider: "synthetic", source: "profile", type: "api_key", accountPlan: true },
      ],
    });

    const rows = await callStatus();
    const byId = new Map(rows.map((row) => [row.id, row]));

    // Turned-off flat-rate key: operator reconnect lifts operatorDisabled -> ends free trial.
    expect(byId.get("kimi:disabled")?.reconnectEndsTrial).toBe(true);
    // Already routable key: wasRoutableForChat is true -> does not end free trial.
    expect(byId.get("kimi:active")?.reconnectEndsTrial).toBeUndefined();
    // Turned-off pay-per-use key with chat ON: lifting operatorDisabled makes it routable -> ends free trial.
    expect(byId.get("openai:chat-on-disabled")?.reconnectEndsTrial).toBe(true);
    // Turned-off pay-per-use key with chat OFF: stays non-routable on reconnect -> does not end free trial.
    expect(byId.get("openai:chat-off-disabled")?.reconnectEndsTrial).toBeUndefined();
    // Turned-off accountPlan key saved on a plan: ends free trial while plan switch stays on, not when switched off.
    expect(byId.get("synthetic:plan-disabled")?.reconnectEndsTrial).toBeUndefined();
    expect(byId.get("synthetic:plan-disabled")?.reconnectEndsTrialIfOnPlan).toBe(true);
  });

  it("emits reconnectEndsTrialUnknown when the auth store cannot be read", async () => {
    mocks.checkOnboardStatus.mockReturnValue({
      hasCredentials: true,
      sources: [],
      providers: [{ id: "kimi:disabled", provider: "kimi", source: "profile", type: "api_key" }],
    });

    for (const mode of ["throw", "loadError"] as const) {
      mocks.authStoreThrow = mode === "throw";
      mocks.authStoreLoadError = mode === "loadError" ? new Error("EACCES") : null;
      const rows = await callStatus();
      expect(rows[0]?.reconnectEndsTrialUnknown, mode).toBe(true);
      expect(rows[0]?.reconnectEndsTrial, mode).toBeUndefined();
    }
  });
});
