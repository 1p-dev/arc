import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./auth-profiles.js";
import { registerVirtualAccountAdapter, resetVirtualAccountAdaptersForTests } from "./providers/virtual-account-adapter.js";

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

let mockedEnsureAuthProfileStore: ReturnType<typeof vi.mocked<AuthProfilesModule["ensureAuthProfileStore"]>>;
let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let _probeThrottleInternals: ModelFallbackModule["_probeThrottleInternals"];
let makeCfg: FixtureModule["makeModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];

const NOW = 1_796_165_000_000;
const LIMIT_UNTIL = NOW + 2 * 60 * 60 * 1000;

function makeVirtualProfile(
  provider: string,
  accountRef: string,
  servedModels: string[],
): VirtualAccountCredential {
  return {
    type: "api_key",
    provider,
    key: `key-${accountRef}`,
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      accountRef,
      prefix: accountRef,
    },
    servedModels,
    servedKinds: ["chat"],
  };
}

describe("runWithModelFallback – non-serving virtual accounts never mask a cooled serving account", () => {
  let realDateNow: () => number;

  beforeEach(async () => {
    vi.resetModules();
    resetVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      displayName: "CLIProxyAPI",
      sync: async () => ({ accounts: [], connectionHealthy: true }),
      prepareRequest: () => ({}),
      classifyError: () => ({ kind: "unknown" }),
      connectionHealth: () => ({ healthy: true }),
    });
    const authProfilesModule = await import("./auth-profiles.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    _probeThrottleInternals = modelFallbackModule._probeThrottleInternals;
    makeCfg = fixtureModule.makeModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;

    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    _probeThrottleInternals.lastProbeAttempt.clear();
  });

  afterEach(() => {
    Date.now = realDateNow;
    resetVirtualAccountAdaptersForTests();
    resetFixture();
    vi.restoreAllMocks();
  });

  it("skips a model when its serving virtual account is at its limit and only a non-serving virtual account is healthy", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:cliproxy:a1": makeVirtualProfile("anthropic", "a1", ["claude-opus-4-6"]),
        "anthropic:cliproxy:a2": makeVirtualProfile("anthropic", "a2", ["claude-haiku-3-5"]),
        "openai:default": { type: "api_key", provider: "openai", key: "key-openai" },
      },
      order: { anthropic: ["anthropic:cliproxy:a1", "anthropic:cliproxy:a2"] },
      usageStats: {
        "anthropic:cliproxy:a1": {
          errorCount: 1,
          usageCooldownUntil: LIMIT_UNTIL,
          usageCooldownReason: "weekly-limit",
        },
      },
      ownerBilling: {
        "anthropic:cliproxy:a1": { default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" }, models: {} },
        "anthropic:cliproxy:a2": { default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" }, models: {} },
      },
    };
    mockedEnsureAuthProfileStore.mockReturnValue(store);

    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "anthropic/claude-opus-4-6",
            fallbacks: ["openai/gpt-5.4"],
          },
        },
      },
    } as unknown as Partial<PlayerOneConfig>);

    const run = vi.fn(async (_provider: string, _model: string) => "ok");
    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-4-6",
      fallbacksOverride: ["openai/gpt-5.4"],
      run,
    });

    expect(result.provider).toBe("openai");
    expect(result.model).toBe("gpt-5.4");
    expect(run.mock.calls.map(([p, m]) => `${p}/${m}`)).toEqual(["openai/gpt-5.4"]);
  });
});
