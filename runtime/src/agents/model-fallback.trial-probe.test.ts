import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PLAN_REST_REASON,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
  playerOnePlanProfileId,
} from "../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../config/config.js";
import { PROVIDER_USAGE_POLICIES } from "../infra/provider-usage.orchestrator.js";
import type { AuthProfileStore, ProfileUsageStats } from "./auth-profiles.js";
import { applyModelCooldownUpdate, getActiveModelCooldown } from "./auth-profiles/model-cooldowns.js";
import { __testing as authProfileUsageTesting } from "./auth-profiles/usage.js";
import {
  createProviderAccountFailureReporter,
  providerAccountFailureTesting,
} from "./cooldown/provider-account-failure.js";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
} from "./test-helpers/model-fallback-config-fixture.js";

const mockState = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
}));

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: () => mockState.store,
  resolveAuthProfileOrder: ({ store, provider }: { store: AuthProfileStore; provider: string }) =>
    Object.keys(store.profiles).filter((id) => store.profiles[id]?.provider === provider),
}));

import { _probeThrottleInternals, runWithModelFallback } from "./model-fallback.js";

const MINUTE_MS = 60_000;
const BASE_NOW = Date.UTC(2026, 11, 25, 16, 0, 0);
const MONDAY_RESET = Date.UTC(2026, 11, 28, 7, 0, 0);
const TRIAL_PROFILE = playerOnePlanProfileId("free-trial", "free-trial");
const TRIAL_POLICY = PROVIDER_USAGE_POLICIES["player-one-provider"];

function makeTrialStore(usageStats?: ProfileUsageStats, extra?: Partial<AuthProfileStore>): AuthProfileStore {
  const { profiles: extraProfiles, ...rest } = extra ?? {};
  return {
    version: 1,
    ...rest,
    profiles: {
      [TRIAL_PROFILE]: {
        type: "api_key",
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        key: "sk-trial-fixture", // secret-scan-ok: inert fixture
        metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
      },
      ...extraProfiles,
    },
    ...(usageStats ? { usageStats: { [TRIAL_PROFILE]: usageStats } } : {}),
  };
}

/** Write a real router model cooldown into the store via the production failure reporter. */
async function seedRealTrialModelCooldown(store: AuthProfileStore, atNow: number): Promise<void> {
  providerAccountFailureTesting.setDepsForTest({
    recordProfileModelCooldown: async (params) => {
      const next = applyModelCooldownUpdate(params.store.usageStats?.[params.profileId], {
        modelId: params.modelId,
        until: params.until,
        untilGiven: params.untilGiven,
        reason: params.reason,
        traceId: params.traceId,
        upstreamError: params.upstreamError,
        now: params.now ?? atNow,
      });
      if (next) {
        params.store.usageStats = { ...params.store.usageStats, [params.profileId]: next };
      }
    },
    markProfileUsageCooldown: async () => {},
    markAuthProfileFailure: async () => {},
    markProfileProbeFloor: async () => {},
    noteGenuineProviderRateLimitAsync: async () => {},
  });
  const reporter = createProviderAccountFailureReporter({
    provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
    profileId: TRIAL_PROFILE,
    modelId: PLAYER_ONE_AI_MODEL_ID,
    store,
    now: () => atNow,
  });
  const wireError = Object.assign(
    new Error('429 {"error":{"type":"usage_limit_reached","resets_at":"2026-12-28T07:00:00Z"}}'),
    { status: 429 },
  );
  await reporter.report(wireError);
}

function makeSingleTrialCfg(): PlayerOneConfig {
  return makeConnectedModelFallbackCfg({
    agents: {
      defaults: {
        model: {
          primary: `${PLAYER_ONE_TRIAL_PROVIDER_ID}/${PLAYER_ONE_AI_MODEL_ID}`,
          fallbacks: [],
        },
      },
    },
  } as Partial<PlayerOneConfig>);
}

describe("runWithModelFallback – free-trial long-pause probe", () => {
  let currentNow = BASE_NOW;
  let realDateNow: () => number;

  beforeEach(() => {
    currentNow = BASE_NOW;
    realDateNow = Date.now;
    Date.now = () => currentNow;
    _probeThrottleInternals.lastProbeAttempt.clear();
    _probeThrottleInternals.trialModelCooldownProbes.clear();
    authProfileUsageTesting.setDepsForTest({
      updateAuthProfileStoreWithLock: async () => null,
    });
  });

  afterEach(() => {
    Date.now = realDateNow;
    authProfileUsageTesting.setDepsForTest(null);
    providerAccountFailureTesting.setDepsForTest(null);
    resetModelFallbackFixture();
  });

  it("waits the usage-refresh floor, probes one trial account once, and clears modelCooldowns on success", async () => {
    const store = makeTrialStore();
    await seedRealTrialModelCooldown(store, BASE_NOW);
    mockState.store = store;

    const cfg = makeSingleTrialCfg();
    const run = vi.fn().mockResolvedValue("answered-early");

    // 1 minute after refusal: inside player-one-provider rateLimitBackoffMs (5 min) -> skip without probing.
    currentNow = BASE_NOW + 60_000;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-1",
        run,
      }),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();

    // At 5 minutes (TRIAL_POLICY.rateLimitBackoffMs): person's new message probes the one trial account once.
    currentNow = BASE_NOW + TRIAL_POLICY.rateLimitBackoffMs;
    const ok = await runWithModelFallback({
      cfg,
      provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
      model: PLAYER_ONE_AI_MODEL_ID,
      agentDir: "/tmp/trial-probe-1",
      run,
    });
    expect(ok.result).toBe("answered-early");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      PLAYER_ONE_TRIAL_PROVIDER_ID,
      PLAYER_ONE_AI_MODEL_ID,
      expect.objectContaining({
        allowTransientCooldownProbe: true,
        allowedProfileIds: [TRIAL_PROFILE],
      }),
    );
    // Pause has lifted: modelCooldowns entry is cleared.
    expect(getActiveModelCooldown(store, TRIAL_PROFILE, PLAYER_ONE_AI_MODEL_ID, currentNow)).toBeUndefined();
  });

  it("backs off exponentially (5m -> 10m -> 20m -> 40m -> 60m) and keeps the stated time on failure", async () => {
    const store = makeTrialStore();
    await seedRealTrialModelCooldown(store, BASE_NOW);
    mockState.store = store;

    const cfg = makeSingleTrialCfg();
    const run = vi.fn().mockImplementation(async () => {
      // Simulate the runner reporting a different/shorter 429 during the failed probe.
      store.usageStats = {
        ...store.usageStats,
        [TRIAL_PROFILE]: {
          ...store.usageStats?.[TRIAL_PROFILE],
          modelCooldowns: {
            [PLAYER_ONE_AI_MODEL_ID]: {
              until: currentNow + 120_000,
              reason: "rate_limit",
            },
          },
        },
      };
      throw Object.assign(new Error("429 still busy"), { status: 429 });
    });

    // Probe 1 at +5m fails -> stated time stays MONDAY_RESET with untilGiven: true.
    currentNow = BASE_NOW + 5 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    expect(getActiveModelCooldown(store, TRIAL_PROFILE, PLAYER_ONE_AI_MODEL_ID, currentNow)).toMatchObject({
      until: MONDAY_RESET,
      untilGiven: true,
    });

    // +5m later (only 5m since failed probe 1; backoff is 10m): must NOT probe.
    currentNow += 5 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);

    // +5m more (10m since failed probe 1): probe 2 fires and backs off to 20m.
    currentNow += 5 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
    expect(getActiveModelCooldown(store, TRIAL_PROFILE, PLAYER_ONE_AI_MODEL_ID, currentNow)).toMatchObject({
      until: MONDAY_RESET,
      untilGiven: true,
    });

    // 19m after probe 2: still inside 20m backoff -> must NOT probe.
    currentNow += 19 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(2);

    // 20m after probe 2: probe 3 fires and backs off to 40m.
    currentNow += 1 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(3);

    // 40m after probe 3: probe 4 fires and backs off to the 60m cap.
    currentNow += 40 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(4);

    // 59m after probe 4: still inside the 60m cap -> must NOT probe.
    currentNow += 59 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(4);

    // 60m after probe 4: probe 5 fires at the 60m cap.
    currentNow += 1 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-backoff",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(5);
  });

  it("never probes used-up, disabled, unattended, multi-candidate, or billable accounts", async () => {
    currentNow = BASE_NOW + 10 * MINUTE_MS;

    // 1. Used-up trial (usageCooldownUntil active) -> never probed.
    const usedUpStore = makeTrialStore({
      usageCooldownUntil: MONDAY_RESET,
      usageCooldownReason: PLAYER_ONE_PLAN_REST_REASON,
      modelCooldowns: { [PLAYER_ONE_AI_MODEL_ID]: { until: MONDAY_RESET, untilGiven: true, reason: "rate_limit" } },
      lastFailureAt: BASE_NOW,
    });
    mockState.store = usedUpStore;
    const runUsedUp = vi.fn().mockResolvedValue("ok");
    await expect(
      runWithModelFallback({
        cfg: makeSingleTrialCfg(),
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-used-up",
        run: runUsedUp,
      }),
    ).rejects.toThrow();
    expect(runUsedUp).not.toHaveBeenCalled();

    // 2. Unattended turn (cron/heartbeat) -> never probed.
    const trialStore = makeTrialStore();
    await seedRealTrialModelCooldown(trialStore, BASE_NOW);
    mockState.store = trialStore;
    const runUnattended = vi.fn().mockResolvedValue("ok");
    await expect(
      runWithModelFallback({
        cfg: makeSingleTrialCfg(),
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-unattended",
        turnContext: { unattended: true, outside: false },
        run: runUnattended,
      }),
    ).rejects.toThrow();
    expect(runUnattended).not.toHaveBeenCalled();

    // 3. Single-provider pay-per-use billing account in modelCooldowns -> NEVER probed.
    const billingStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:default": {
          type: "api_key",
          provider: "openai",
          key: "sk-openai-fixture", // secret-scan-ok: inert fixture
        },
      },
      accountPlace: { "openai:default": "routable" },
      usageStats: {
        "openai:default": {
          lastFailureAt: BASE_NOW,
          modelCooldowns: {
            "gpt-4.1-mini": { until: MONDAY_RESET, untilGiven: true, reason: "usage_limit_reached" },
          },
        },
      },
    };
    mockState.store = billingStore;
    const runBilling = vi.fn().mockResolvedValue("ok");
    const billingCfg = makeConnectedModelFallbackCfg({
      agents: { defaults: { model: { primary: "openai/gpt-4.1-mini", fallbacks: [] } } },
    } as Partial<PlayerOneConfig>);
    await expect(
      runWithModelFallback({
        cfg: billingCfg,
        provider: "openai",
        model: "gpt-4.1-mini",
        agentDir: "trial-probe-billing",
        run: runBilling,
      }),
    ).rejects.toThrow();
    expect(runBilling).not.toHaveBeenCalled();

    // 4. Operator-disabled trial -> never probed.
    const disabledStore = makeTrialStore(
      {
        lastFailureAt: BASE_NOW,
        modelCooldowns: { [PLAYER_ONE_AI_MODEL_ID]: { until: MONDAY_RESET, untilGiven: true, reason: "rate_limit" } },
      },
      { operatorDisabled: { [TRIAL_PROFILE]: { setAt: BASE_NOW - 1_000 } } },
    );
    mockState.store = disabledStore;
    const runDisabled = vi.fn().mockResolvedValue("ok");
    await expect(
      runWithModelFallback({
        cfg: makeSingleTrialCfg(),
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "trial-probe-disabled",
        run: runDisabled,
      }),
    ).rejects.toThrow();
    expect(runDisabled).not.toHaveBeenCalled();

    // 5. Fallback candidate configured -> never probes the resting trial during a long pause.
    const multiStore = makeTrialStore(undefined, {
      profiles: {
        "anthropic:default": {
          type: "api_key",
          provider: "anthropic",
          key: "sk-anth-fixture", // secret-scan-ok: inert fixture
        },
      },
      accountPlace: { "anthropic:default": "routable" },
    });
    await seedRealTrialModelCooldown(multiStore, BASE_NOW);
    mockState.store = multiStore;
    const multiCfg = makeConnectedModelFallbackCfg({
      agents: {
        defaults: {
          model: {
            primary: `${PLAYER_ONE_TRIAL_PROVIDER_ID}/${PLAYER_ONE_AI_MODEL_ID}`,
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as Partial<PlayerOneConfig>);
    const runMulti = vi.fn().mockResolvedValue("fallback-ok");
    const multiResult = await runWithModelFallback({
      cfg: multiCfg,
      provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
      model: PLAYER_ONE_AI_MODEL_ID,
      agentDir: "trial-probe-multi",
      run: runMulti,
    });
    expect(multiResult.result).toBe("fallback-ok");
    expect(runMulti).toHaveBeenCalledTimes(1);
    expect(runMulti.mock.calls[0]?.slice(0, 2)).toEqual(["anthropic", "claude-haiku-3-5"]);
  });

  it("treats a resolved error reply from run as a failed re-check: keeps the pause and backs off", async () => {
    const store = makeTrialStore();
    await seedRealTrialModelCooldown(store, BASE_NOW);
    mockState.store = store;

    const cfg = makeSingleTrialCfg();
    const run = vi.fn().mockImplementation(async () => {
      // Simulate the runner writing a different window and resolving with an error payload when no fallbacks exist.
      store.usageStats = {
        ...store.usageStats,
        [TRIAL_PROFILE]: {
          ...store.usageStats?.[TRIAL_PROFILE],
          modelCooldowns: {
            [PLAYER_ONE_AI_MODEL_ID]: { until: currentNow + 120_000, reason: "rate_limit" },
          },
        },
      };
      return {
        payloads: [{ text: "Your free Player One AI is busy right now.", isError: true }],
        meta: { stopReason: "error", durationMs: 50 },
      };
    });

    // Probe 1 at +5m resolves with an error reply -> must NOT clear pause or backoff, must keep stated time.
    currentNow = BASE_NOW + 5 * MINUTE_MS;
    await runWithModelFallback({
      cfg,
      provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
      model: PLAYER_ONE_AI_MODEL_ID,
      agentDir: "agent-a",
      run,
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(getActiveModelCooldown(store, TRIAL_PROFILE, PLAYER_ONE_AI_MODEL_ID, currentNow)).toMatchObject({
      until: MONDAY_RESET,
      untilGiven: true,
    });

    // +5m later (inside the 10m backoff after failed probe 1): must NOT probe again.
    currentNow += 5 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "agent-a",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);

    // +5m more (10m after failed probe 1): next probe is allowed.
    currentNow += 5 * MINUTE_MS;
    await runWithModelFallback({
      cfg,
      provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
      model: PLAYER_ONE_AI_MODEL_ID,
      agentDir: "agent-a",
      run,
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("shares the probe backoff across different agentDirs for the same trial account and model", async () => {
    const store = makeTrialStore();
    await seedRealTrialModelCooldown(store, BASE_NOW);
    mockState.store = store;

    const cfg = makeSingleTrialCfg();
    const run = vi.fn().mockRejectedValue(Object.assign(new Error("429 still busy"), { status: 429 }));

    // Agent A probes at +5m and fails (backoff advances to 10m for this account+model).
    currentNow = BASE_NOW + 5 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "agent-folder-1",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);

    // Agent B on a different agentDir 1 minute later must share the same account+model backoff (no second probe).
    currentNow += MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "agent-folder-2",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);

    // Once the shared 10m backoff elapses, Agent B can run the next probe.
    currentNow += 9 * MINUTE_MS;
    await expect(
      runWithModelFallback({
        cfg,
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        agentDir: "agent-folder-2",
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
  });
});
