import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import type { RouterManagementAccount } from "./providers/router-provider.types.js";

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");
type RouterViewModule = typeof import("./providers/router-management-view.js");

let mockedEnsureAuthProfileStore: ReturnType<typeof vi.mocked<AuthProfilesModule["ensureAuthProfileStore"]>>;
let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let _probeThrottleInternals: ModelFallbackModule["_probeThrottleInternals"];
let makeCfg: FixtureModule["makeModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];
let setRouterManagementView: RouterViewModule["setRouterManagementView"];
let clearRouterManagementViews: RouterViewModule["clearRouterManagementViews"];

const NOW = 1_796_165_000_000;
const LIMIT_UNTIL = NOW + 2 * 60 * 60 * 1000;

function mgmtAccount(prefix: string, type: string, models: string[], disabled = false): RouterManagementAccount {
  return {
    ref: `ref-${prefix}`,
    type,
    signIn: true,
    disabled,
    unavailable: false,
    requiresSignIn: false,
    quotaBlocked: false,
    cooldowns: [],
    models: models.map((id) => ({ id })),
    prefix,
  };
}

describe("runWithModelFallback – non-serving router accounts never mask a cooled serving account", () => {
  let realDateNow: () => number;

  beforeEach(async () => {
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    const routerViewModule: RouterViewModule = await import("./providers/router-management-view.js");
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    _probeThrottleInternals = modelFallbackModule._probeThrottleInternals;
    makeCfg = fixtureModule.makeModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;
    setRouterManagementView = routerViewModule.setRouterManagementView;
    clearRouterManagementViews = routerViewModule.clearRouterManagementViews;

    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    _probeThrottleInternals.lastProbeAttempt.clear();
  });

  afterEach(() => {
    Date.now = realDateNow;
    clearRouterManagementViews();
    resetFixture();
    vi.restoreAllMocks();
  });

  it("skips cliproxy when a1 (Claude) is at its limit and only non-serving a2 (Antigravity) is healthy", async () => {
    setRouterManagementView("cliproxy", {
      observedAt: NOW,
      accounts: [mgmtAccount("a1", "claude", ["claude-opus-5-5"]), mgmtAccount("a2", "antigravity", ["gemini-4-neon"])],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "key-default" },
        "cliproxy:a1": {
          type: "api_key",
          provider: "cliproxy",
          key: "key-a1",
          metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1" },
        },
        "cliproxy:a2": {
          type: "api_key",
          provider: "cliproxy",
          key: "key-a2",
          metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a2" },
        },
      },
      order: { cliproxy: ["cliproxy:a1", "cliproxy:a2", "cliproxy:default"] },
      // Router's own pooled row is switched off by operator (absent `until` = permanent disable).
      operatorDisabled: {
        "cliproxy:default": { setAt: NOW - 10_000 },
      },
      // a1 is at its usage limit; a2 is healthy but serves only gemini-4-neon.
      usageStats: {
        "cliproxy:a1": {
          errorCount: 1,
          usageCooldownUntil: LIMIT_UNTIL,
          usageCooldownReason: "weekly-limit",
        },
      },
      // Both derived accounts are flat-rate (routable for chat).
      ownerBilling: {
        "cliproxy:a1": { default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" }, models: {} },
        "cliproxy:a2": { default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" }, models: {} },
      },
    };
    mockedEnsureAuthProfileStore.mockReturnValue(store);

    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "cliproxy/claude-opus-5-5",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as unknown as Partial<PlayerOneConfig>);

    const run = vi.fn(async (_provider: string, _model: string) => "ok");
    const result = await runWithModelFallback({
      cfg,
      provider: "cliproxy",
      model: "claude-opus-5-5",
      fallbacksOverride: ["anthropic/claude-haiku-3-5"],
      run,
    });

    expect(result.provider).toBe("anthropic");
    expect(result.model).toBe("claude-haiku-3-5");
    expect(run.mock.calls.map(([p, m]) => `${p}/${m}`)).toEqual(["anthropic/claude-haiku-3-5"]);
  });
});
