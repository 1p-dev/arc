// A3: a turn that meets a Player One AI plan account still resting on its used-up window ends with the used-up card,
// as the refusal that rested it did, not the generic "rate-limited" card. The double is the store boundary
// (`ensureAuthProfileStore`, and the providers.db read of the plan's buy page); the walk runs real.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

vi.mock("./providers/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./providers/store.js")>();
  return {
    ...actual,
    getProvider: vi.fn((id: string) =>
      id === "player-one-provider"
        ? {
            id,
            type: id,
            enabled: true,
            discovery: false,
            position: 0,
            meta: {
              planCheck: {
                at: 1,
                outcome: "ok",
                plans: [
                  { id: "trial", buyUrl: "https://1p.dev/buy" },
                  { id: "pro", tier: "paid", buyUrl: "https://1p.dev/upgrade" },
                  { id: "plus", tier: "paid" },
                ],
              },
            },
          }
        : undefined,
    ),
  };
});

type ModelFallbackModule = typeof import("./model-fallback.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

const NOW = 1_765_000_000_000;
const PLAN = "player-one-provider:plan-trial";

let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let probeInternals: ModelFallbackModule["_probeThrottleInternals"];
let makeCfg: FixtureModule["makeModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];
let ensureStore: ReturnType<typeof vi.fn>;

function restingStore(reason: string, profileId = PLAN): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [profileId]: { provider: "player-one-provider", type: "api_key", key: "test-plan-key" }, // secret-scan-ok: fake key for a test store
    },
    usageStats: {
      [profileId]: { errorCount: 0, usageCooldownUntil: NOW + 3 * 24 * 3_600_000, usageCooldownReason: reason },
    },
  };
}

async function walk(store: AuthProfileStore) {
  ensureStore.mockReturnValue(store);
  const run = vi.fn(async () => "ok");
  const cfg = makeCfg({
    agents: { defaults: { model: { primary: "player-one-provider/claude-haiku-5-5" } } },
  } as unknown as Partial<PlayerOneConfig>);
  const outcome = await runWithModelFallback({
    cfg,
    provider: "player-one-provider",
    model: "claude-haiku-5-5",
    run,
  }).then(
    (result) => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  );
  return { ...outcome, run };
}

describe("a turn while a Player One AI plan rests on its used-up window", () => {
  let realDateNow: () => number;

  beforeEach(async () => {
    vi.resetModules();
    const auth = await import("./auth-profiles.js");
    const modelFallback = await import("./model-fallback.js");
    const fixture: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    ensureStore = vi.mocked(auth.ensureAuthProfileStore) as unknown as ReturnType<typeof vi.fn>;
    runWithModelFallback = modelFallback.runWithModelFallback;
    probeInternals = modelFallback._probeThrottleInternals;
    makeCfg = fixture.makeModelFallbackCfg;
    resetFixture = fixture.resetModelFallbackFixture;
    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    probeInternals.lastProbeAttempt.clear();
  });

  afterEach(() => {
    Date.now = realDateNow;
    resetFixture?.();
    vi.restoreAllMocks();
  });

  it("ends with the used-up card and the plan's buy page, sending nothing", async () => {
    const { error, run } = await walk(restingStore("plan-limit"));
    expect(run).not.toHaveBeenCalled();
    const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
    expect(presentation).toMatchObject({
      title: "Your free Player One AI is used up",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Buy a plan", href: "https://1p.dev/buy" }],
    });
  });

  it("ends with the used-up card after meter sync at 100% (window-limit or meter reason), sending nothing", async () => {
    const { usageMeterStrategy } = await import("./cooldown/strategies/usage-meter.js");
    const meterDecision = usageMeterStrategy.evaluate({
      providerId: "player-one-provider",
      providerType: "player-one-provider",
      now: NOW,
      usage: {
        provider: "player-one-provider",
        displayName: "Player One",
        usageKind: "cpa-key-billing",
        windows: [{ label: "Trial allowance", usedPercent: 100, resetAt: NOW + 3 * 24 * 3_600_000 }],
      },
    });
    expect(meterDecision).not.toBeNull();

    for (const reason of [meterDecision!.reason, "meter", "weekly-limit"]) {
      const { error, run } = await walk(restingStore(reason));
      expect(run, `reason=${reason}`).not.toHaveBeenCalled();
      const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
      expect(presentation, `reason=${reason}`).toMatchObject({
        title: "Your free Player One AI is used up",
        message: "Connect your own AI to carry on now, or buy a plan.",
        action: { label: "Connect your own AI", path: "/admin/accounts" },
        links: [{ label: "Buy a plan", href: "https://1p.dev/buy" }],
      });
    }
  });

  it("shows the used-up card without a year-2312 reset date across the real one-off meter-at-100% then 429 sequence", async () => {
    const { parseCpaKeyBillingSubscription } = await import("../../extensions/player-one-provider/usage.js");
    const { readPlayerOneProviderAccountLimit } = await import("../../extensions/player-one-provider/refusal.js");
    const { usageMeterStrategy, usageSnapshotShowsAvailableCapacity } =
      await import("./cooldown/strategies/usage-meter.js");

    // 1. Meter read at 100% on a one-off ~285-year trial window omits the fake 2312 resetAt.
    const parsedMaxed = parseCpaKeyBillingSubscription({
      subscription: {
        name: "Player One AI trial",
        unlimited: false,
        blocked: true,
        retry_at: "2312-02-14T06:01:37Z",
        windows: [
          {
            id: "w-trial",
            name: "Trial allowance",
            period_seconds: 9_000_000_000,
            started: true,
            blocked: true,
            start_at: "2026-12-02T06:01:37Z",
            end_at: "2312-02-14T06:01:37Z",
            dimensions: [
              {
                metric: "amount",
                currency: "USD",
                limit: 0.05,
                used: 0.05,
                remaining: 0,
                used_percent: 100,
                blocked: true,
              },
            ],
          },
        ],
      },
    });
    expect(parsedMaxed?.windows[0]?.resetAt).toBeUndefined();
    expect(
      usageMeterStrategy.evaluate({
        providerId: "player-one-provider",
        providerType: "player-one-provider",
        now: NOW,
        usage: {
          provider: "player-one-provider",
          displayName: "Player One",
          usageKind: "cpa-key-billing",
          windows: parsedMaxed!.windows,
        },
      }),
    ).toBeNull();

    // 2. Next turn hits a 429 with "Quota resets at 2312-02-14T06:01:37Z" -> capped at 31 days with plan-limit.
    const limit = readPlayerOneProviderAccountLimit({
      status: 429,
      headers: new Headers(),
      body: JSON.stringify({
        error: {
          type: "rate_limit_error",
          code: "rate_limit_exceeded",
          message: 'API key subscription quota exhausted: "trial" 100% of $0.05. Quota resets at 2312-02-14T06:01:37Z.',
        },
      }),
      now: NOW,
    });
    expect(limit?.kind).toBe("account");
    if (limit?.kind !== "account") {
      throw new Error("expected account limit");
    }
    expect(limit.until).toBe(NOW + 31 * 24 * 3_600_000);

    // 3. Subsequent turn while resting shows Frank's card and never leaks year 2312 anywhere.
    const store = restingStore(limit.reason);
    const planStats = store.usageStats?.[PLAN];
    if (!planStats) {
      throw new Error("expected plan usage stats");
    }
    planStats.usageCooldownUntil = limit.until;
    const { error, run } = await walk(store);
    expect(run).not.toHaveBeenCalled();
    const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
    expect(presentation).toMatchObject({
      title: "Your free Player One AI is used up",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Buy a plan", href: "https://1p.dev/buy" }],
    });
    expect(JSON.stringify(presentation)).not.toContain("2312");
    expect(JSON.stringify(presentation)).not.toContain("104166");

    // 4. When the one-off allowance is later topped up (< 100%), meter reports capacity available so cooldown clears.
    const parsedToppedUp = parseCpaKeyBillingSubscription({
      subscription: {
        name: "Player One AI trial",
        unlimited: false,
        blocked: false,
        windows: [
          {
            id: "w-trial",
            name: "Trial allowance",
            period_seconds: 9_000_000_000,
            started: true,
            blocked: false,
            start_at: "2026-12-02T06:01:37Z",
            end_at: "2312-02-14T06:01:37Z",
            dimensions: [
              {
                metric: "amount",
                currency: "USD",
                limit: 3,
                used: 0.05,
                remaining: 2.95,
                used_percent: 1.67,
                blocked: false,
              },
            ],
          },
        ],
      },
    });
    expect(
      usageSnapshotShowsAvailableCapacity(
        {
          provider: "player-one-provider",
          displayName: "Player One",
          usageKind: "cpa-key-billing",
          windows: parsedToppedUp!.windows,
        },
        NOW,
      ),
    ).toBe(true);
  });

  /** A walk whose first model the runner refused, for unreadable settings, and whose second is the resting plan. */
  async function refusedBeforeRestingPlan(busy: boolean) {
    const { arcRefusalOf, ArcRunRefusedError } = await import("./harness-permissions/index.js");
    const { settingsBusyError } = await import("./settings-busy-error.js");
    const verdict = {
      allowed: false,
      code: "harness_settings_unreadable",
      agentId: "main",
      error: "Could not read main's harness settings.",
      readFailed: true,
    } as const;
    const store = restingStore("plan-limit");
    store.profiles["openai:key"] = { provider: "openai", type: "api_key", key: "test-openai" }; // secret-scan-ok: fake key for a test store
    store.accountPlace = { "openai:key": "routable", [PLAN]: "routable" };
    ensureStore.mockReturnValue(store);
    const run = vi.fn(async () => {
      throw new ArcRunRefusedError(verdict, busy ? settingsBusyError(true) : undefined);
    });
    const error: unknown = await runWithModelFallback({
      cfg: makeCfg({
        agents: { defaults: { model: { primary: "openai/gpt-5.5" } } },
      } as unknown as Partial<PlayerOneConfig>),
      provider: "openai",
      model: "gpt-5.5",
      fallbacksOverride: ["player-one-provider/claude-haiku-5-5"],
      run,
    }).catch((caught: unknown) => caught);
    expect(run).toHaveBeenCalledTimes(1);
    const { attempts, presentation } = error as {
      attempts: Array<{ provider: string }>;
      presentation: Record<string, unknown>;
    };
    expect(attempts.map((attempt) => attempt.provider)).toEqual(["openai", "player-one-provider"]);
    // A scheduled job reads the verdict from the walk's error, and is tried again.
    expect(arcRefusalOf(error)).toEqual(verdict);
    return presentation;
  }

  it("keeps the busy database's sentence when the model before the resting plan stopped on it", async () => {
    const presentation = await refusedBeforeRestingPlan(true);
    expect(presentation).toMatchObject({
      title: "Arc's database was busy, so this agent's settings couldn't be read",
      message: "Nothing was started. Send your message again.",
      sentenceOnly: true,
    });
    expect(presentation).not.toHaveProperty("links");
  });

  it("keeps the used-up card, and the refusal behind it, when the settings could not be read for another reason", async () => {
    expect(await refusedBeforeRestingPlan(false)).toMatchObject({
      title: "Your free Player One AI is used up",
      links: [{ label: "Buy a plan", href: "https://1p.dev/buy" }],
    });
  });

  it("keeps the usual card when the plan rests for a transient rate-limit burst", async () => {
    const { error } = await walk(restingStore("rate-limit-burst"));
    const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
    expect(presentation?.title).not.toBe("Your free Player One AI is used up");
    expect(presentation).not.toHaveProperty("links");
  });

  it("shows paid wording with Upgrade your plan when a paid resting plan has a buyUrl", async () => {
    const { error, run } = await walk(restingStore("plan-limit", "player-one-provider:plan-pro"));
    expect(run).not.toHaveBeenCalled();
    const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
    expect(presentation).toMatchObject({
      title: "Your Player One plan allowance is used up",
      message: "Connect your own AI to carry on now, or upgrade your plan.",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Upgrade your plan", href: "https://1p.dev/upgrade" }],
    });
  });

  it("shows paid wording with Buy a plan when a paid resting plan has no buyUrl", async () => {
    const { error, run } = await walk(restingStore("plan-limit", "player-one-provider:plan-plus"));
    expect(run).not.toHaveBeenCalled();
    const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
    expect(presentation).toMatchObject({
      title: "Your Player One plan allowance is used up",
      message: "Connect your own AI to carry on now, or buy a plan.",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Buy a plan", href: "/admin/accounts" }],
    });
  });
});
