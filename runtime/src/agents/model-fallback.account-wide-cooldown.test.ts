// Wiring pin for the same-provider sibling hop when every account of a provider
// sits under a provider-stated, account-wide usage window.
//
// Measured on 2026-08-31: every ChatGPT account
// carried `usageCooldownUntil` ~24 days out with `usageCooldownReason:
// "weekly-limit"`. The requested primary skipped in 195 ms; the same-provider
// sibling `gpt-5.6-terra` was still dispatched and spent 213.7 s walking the
// same accounts before failing with the message the primary had already
// produced. 92 failover failures that hour had a median of 56 ms, so this hop
// was essentially the entire cost of the walk.
//
// The double here is `ensureAuthProfileStore` and nothing else -- that is the
// disk-and-keychain boundary. `resolveAuthProfileOrder`, `isProfileInCooldown`,
// `resolveProfilesUnavailableReason`, `everyProfileUnderProviderStatedUsageWindow`,
// `getSoonestCooldownExpiry`, `listActiveUsageCooldowns`,
// `formatUsageCooldownMessage` and the canon availability derivation all run
// real against a real `AuthProfileStore`, because the defect lived in how they
// JOIN, not in any one of them. The other boundary is `run`, which stands in
// for the provider HTTP call and counts dispatches.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

type AuthProfilesModule = typeof import("./auth-profiles.js");
type FailoverErrorModule = typeof import("./failover-error.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type ModelFallbackFailureModule = typeof import("./model-fallback-failure.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

let mockedEnsureAuthProfileStore: ReturnType<typeof vi.mocked<AuthProfilesModule["ensureAuthProfileStore"]>>;
let FailoverErrorCtor: FailoverErrorModule["FailoverError"];
let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let _probeThrottleInternals: ModelFallbackModule["_probeThrottleInternals"];
let isModelFallbackFailureError: ModelFallbackFailureModule["isModelFallbackFailureError"];
let resolveCooldownWaitResetAt: ModelFallbackFailureModule["resolveCooldownWaitResetAt"];
let makeCfg: FixtureModule["makeConnectedModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];

const NOW = 1_700_000_000_000;
const WEEK_LIMIT_UNTIL = NOW + 24 * 24 * 60 * 60 * 1000; // the live 24-day shape

const PRIMARY = { provider: "openai", model: "gpt-4.1-mini" };
const SIBLING = { provider: "openai", model: "gpt-4.1" };
const HEALTHY = { provider: "anthropic", model: "claude-haiku-3-5" };

/**
 * Three accounts on ONE provider, all cooled, plus nothing at all on the
 * healthy provider (no profiles => the walk dispatches it without consulting
 * cooldowns, exactly as it does live for a provider on an env key).
 */
function storeWithCooledAccounts(params: { until: number; reason: string | undefined }): AuthProfileStore {
  const ids = ["openai:D1", "openai:D2", "openai:D3"];
  const store: AuthProfileStore = {
    version: 1,
    profiles: Object.fromEntries(
      ids.map((id, index) => [
        id,
        // `key` is required for eligibility: without a credential the profile
        // is filtered out of resolveAuthProfileOrder entirely, the cooldown
        // block never runs, and every case here passes or fails for the wrong
        // reason (it did -- the controls failed too, which is how it was found).
        { provider: "openai", type: "api_key", key: `test-key-${index + 1}`, label: `D${index + 1}` },
      ]),
    ) as AuthProfileStore["profiles"],
    usageStats: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          errorCount: 0,
          usageCooldownUntil: params.until,
          ...(params.reason === undefined ? {} : { usageCooldownReason: params.reason }),
        },
      ]),
    ),
  };
  return store;
}

function chainCfg(): PlayerOneConfig {
  return makeCfg({
    agents: {
      defaults: {
        model: {
          primary: `${PRIMARY.provider}/${PRIMARY.model}`,
          fallbacks: [`${SIBLING.provider}/${SIBLING.model}`, `${HEALTHY.provider}/${HEALTHY.model}`],
        },
      },
    },
  } as unknown as Partial<PlayerOneConfig>);
}

async function walk(store: AuthProfileStore) {
  mockedEnsureAuthProfileStore.mockReturnValue(store);
  const run = vi.fn(async (_provider: string, _model: string) => "ok");
  const result = await runWithModelFallback({
    cfg: chainCfg(),
    provider: PRIMARY.provider,
    model: PRIMARY.model,
    run,
  });
  const dispatched = run.mock.calls.map(([provider, model]) => `${provider}/${model}`);
  return { result, run, dispatched };
}

describe("runWithModelFallback – a sibling model cannot escape an account-wide ceiling", () => {
  let realDateNow: () => number;

  beforeEach(async () => {
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const failoverErrorModule = await import("./failover-error.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const modelFallbackFailureModule = await import("./model-fallback-failure.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    FailoverErrorCtor = failoverErrorModule.FailoverError;
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    _probeThrottleInternals = modelFallbackModule._probeThrottleInternals;
    isModelFallbackFailureError = modelFallbackFailureModule.isModelFallbackFailureError;
    resolveCooldownWaitResetAt = modelFallbackFailureModule.resolveCooldownWaitResetAt;
    makeCfg = fixtureModule.makeConnectedModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;

    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    _probeThrottleInternals.lastProbeAttempt.clear();
  });

  afterEach(() => {
    Date.now = realDateNow;
    resetFixture?.();
    vi.restoreAllMocks();
  });

  // THE PIN. Red at head: today the sibling is dispatched because
  // `resolveProfilesUnavailableReason` scores the usage cooldown as
  // `rate_limit`, and the non-primary arm attempts on `rate_limit`.
  it("does not dispatch a same-provider sibling when every account is under a provider-stated window", async () => {
    const { result, dispatched } = await walk(
      storeWithCooledAccounts({ until: WEEK_LIMIT_UNTIL, reason: "weekly-limit" }),
    );

    expect(dispatched).not.toContain(`${SIBLING.provider}/${SIBLING.model}`);
    expect(dispatched).toEqual([`${HEALTHY.provider}/${HEALTHY.model}`]);
    expect(result.result).toBe("ok");
  });

  // The skip must not make the walk lie: the record the sibling leaves behind
  // still names every cooled account and when the first one comes back.
  it("still names every cooled account and its reset in the skipped sibling's record", async () => {
    const { result } = await walk(storeWithCooledAccounts({ until: WEEK_LIMIT_UNTIL, reason: "weekly-limit" }));

    const siblingAttempt = result.attempts.find(
      (attempt) => attempt.provider === SIBLING.provider && attempt.model === SIBLING.model,
    );
    expect(siblingAttempt).toBeDefined();
    expect(siblingAttempt?.reason).toBe("rate_limit");
    for (const label of ["D1", "D2", "D3"]) {
      expect(siblingAttempt?.error).toContain(label);
    }
    expect(siblingAttempt?.error).toContain("usage limits");
    expect(siblingAttempt?.until).toBe(WEEK_LIMIT_UNTIL);
  });

  // CONTROL — passes with the fix reverted. A burst cooldown is our own inferred
  // floor, not a provider statement about the account, and a throttle really can
  // be model-scoped: the sibling hop this module exists for stays alive.
  it("still dispatches the sibling when the cooldown is an inferred rate-limit burst", async () => {
    const { dispatched } = await walk(
      storeWithCooledAccounts({ until: NOW + 60 * 60 * 1000, reason: "rate-limit-burst" }),
    );

    expect(dispatched[0]).toBe(`${SIBLING.provider}/${SIBLING.model}`);
  });

  // CONTROL — fail open. Nobody recorded why the account is cooling, so the walk
  // keeps today's behaviour rather than inventing a skip from a missing reason.
  it("still dispatches the sibling when no cooldown reason was recorded", async () => {
    const { dispatched } = await walk(storeWithCooledAccounts({ until: WEEK_LIMIT_UNTIL, reason: undefined }));

    expect(dispatched[0]).toBe(`${SIBLING.provider}/${SIBLING.model}`);
  });

  it("stamps cooldownReason on a rate-limit-burst probe failure so resolveCooldownWaitResetAt enters waiting instead of failed", async () => {
    const burstUntil = NOW + 60 * 60 * 1000;
    mockedEnsureAuthProfileStore.mockReturnValue(
      storeWithCooledAccounts({ until: burstUntil, reason: "rate-limit-burst" }),
    );
    const singleProviderCfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: `${PRIMARY.provider}/${PRIMARY.model}`,
            fallbacks: [`${SIBLING.provider}/${SIBLING.model}`],
          },
        },
      },
    } as unknown as Partial<PlayerOneConfig>);

    let caught: unknown;
    try {
      await runWithModelFallback({
        cfg: singleProviderCfg,
        provider: PRIMARY.provider,
        model: PRIMARY.model,
        agentDir: "/tmp/burst-wait-test",
        run: async (provider, model) => {
          throw new FailoverErrorCtor(
            "Your OpenAI account (D1) hit its rate limit; it is usable again in about an hour (22:13 UTC).",
            { reason: "rate_limit", provider, model, status: 429 },
          );
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(isModelFallbackFailureError(caught)).toBe(true);
    if (isModelFallbackFailureError(caught)) {
      const siblingAttempt = caught.attempts.find((a) => a.model === SIBLING.model);
      expect(siblingAttempt?.cooldownReason).toBe("rate-limit-burst");
      expect(caught.presentation.reason).toBe("rate_limit");
      expect(resolveCooldownWaitResetAt(caught, NOW)).toBe(burstUntil);
    }
  });
});
