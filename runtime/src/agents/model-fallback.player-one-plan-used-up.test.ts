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
      [profileId]: { provider: "player-one-provider", type: "api_key", key: "test-plan-key", label: profileId }, // secret-scan-ok: fake key for a test store
    },
    usageStats: {
      [profileId]: { errorCount: 0, usageCooldownUntil: NOW + 3 * 24 * 3_600_000, usageCooldownReason: reason },
    },
  } as AuthProfileStore;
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

  it("keeps the usual card when the plan rests for any other reason", async () => {
    const { error } = await walk(restingStore("weekly-limit"));
    const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
    expect(presentation?.title).not.toBe("Your free Player One AI is used up");
    expect(presentation).not.toHaveProperty("links");
  });

  it("shows paid wording with Upgrade your plan when a paid resting plan has a buyUrl", async () => {
    const { error, run } = await walk(restingStore("plan-limit", "player-one-provider:plan-pro"));
    expect(run).not.toHaveBeenCalled();
    const presentation = (error as { presentation?: Record<string, unknown> }).presentation;
    expect(presentation).toMatchObject({
      title: "Your Player One AI allowance is used up",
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
      title: "Your Player One AI allowance is used up",
      message: "Connect your own AI to carry on now, or buy a plan.",
      action: { label: "Connect your own AI", path: "/admin/accounts" },
      links: [{ label: "Buy a plan", href: "/admin/accounts" }],
    });
  });
});
