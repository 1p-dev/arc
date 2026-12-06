import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./auth-profiles.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "./providers/virtual-account-adapter.js";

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

function makeVirtualProfile(provider: string, accountRef: string, servedModels: string[]): VirtualAccountCredential {
  return {
    type: "api_key",
    provider,
    accountKind: "subscription",
    key: `key-${accountRef}`,
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: accountRef,
      ref: accountRef,
      label: "CLIProxyAPI",
    },
    servedModels,
    servedKinds: ["chat"],
  };
}

describe("runWithModelFallback – non-serving virtual accounts never mask a cooled serving account", () => {
  let realDateNow: () => number;

  beforeEach(async () => {
    vi.resetModules();
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter({
      id: "cliproxy",
      listAccounts: async () => [],
      nameAccounts: async () => ({ ok: true, results: [] }),
      prepareRequest: () => ({
        baseUrl: "http://127.0.0.1:8317",
        api: "anthropic-messages",
        token: "test-token", // secret-scan-ok: test fixture
        wireModelId: "claude-opus-4-6",
        headers: {},
      }),
      fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Anthropic", windows: [] }),
      classifyError: () => ({
        kind: "upstream_error",
        retryable: false,
        reason: "err",
        trace: { connectionProfileId: "cliproxy:default" },
      }),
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
    clearVirtualAccountAdaptersForTests();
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
        "anthropic:cliproxy:a1": {
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
          models: {},
        },
        "anthropic:cliproxy:a2": {
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
          models: {},
        },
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

  it("preserves route.primary@a8 ahead of @a2 when a session pin cools out, merging siblings and serving neon on healthy a8 instead of skipping to carbon", async () => {
    const { saveAuthProfileStore } = await import("./auth-profiles/store.js");
    const { resolveRoute, resolveRouteFallbacksForTurn, flushRouterCaches } = await import("./routing/router.js");
    const { writeRoutingTable } = await import("./routing/store.js");

    const profileA8 = "google-antigravity:via:cliproxy:a8";
    const profileA2 = "google-antigravity:via:cliproxy:a2";
    const served = ["claude-opus-5-5", "gemini-4-neon-xhigh", "gemini-4-carbon"];
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileA8]: makeVirtualProfile("google-antigravity", "a8", served),
        [profileA2]: makeVirtualProfile("google-antigravity", "a2", served),
      },
      order: { "google-antigravity": [profileA8, profileA2] },
      arcUse: {
        [profileA8]: { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" },
        [profileA2]: { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" },
      },
      usageStats: {
        // a8: ONLY claude-opus-5-5 is model-cooled; Gemini on a8 is healthy and serving!
        [profileA8]: {
          modelCooldowns: {
            "claude-opus-5-5": { until: LIMIT_UNTIL, reason: "model_cooldown" },
          },
        },
        // a2: week-full across the whole account (and opus also cooling).
        [profileA2]: {
          errorCount: 1,
          usageCooldownUntil: LIMIT_UNTIL,
          usageCooldownReason: "weekly-limit",
          modelCooldowns: {
            "claude-opus-5-5": { until: LIMIT_UNTIL, reason: "model_cooldown" },
          },
        },
      },
      ownerBilling: {
        [profileA8]: {
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
          models: {},
        },
        [profileA2]: {
          default: { mode: "flat_rate", by: "operator", at: "2026-12-01T00:00:00Z" },
          models: {},
        },
      },
    };
    mockedEnsureAuthProfileStore.mockReturnValue(store);
    saveAuthProfileStore(store);

    try {
      const cfg = makeCfg({
        agents: { list: [{ id: "arc-manager" }] },
      } as unknown as Partial<PlayerOneConfig>);
      writeRoutingTable({
        rules: [
          {
            id: "agent-arc-manager",
            when: [{ provider: "agent", value: "arc-manager" }],
            use: {
              models: [
                `google-antigravity/gemini-4-neon-xhigh@${profileA8}[high]`,
                `google-antigravity/gemini-4-neon-xhigh@${profileA2}[high]`,
                `google-antigravity/gemini-4-carbon@${profileA8}[high]`,
              ],
            },
          },
        ],
      });
      flushRouterCaches();

      const route = resolveRoute({ cfg, context: { agentId: "arc-manager" } });
      expect(route.source).toBe("rule");
      expect(route.primary).toEqual({ provider: "google-antigravity", model: "gemini-4-neon-xhigh" });
      expect(route.primaryProfileId).toBe(profileA8);

      // Session pin overrides primary to claude-opus-5-5 (unpinned across a8/a2).
      const fallbacksOverride = resolveRouteFallbacksForTurn({
        route,
        primaryProvider: "google-antigravity",
        primaryModel: "claude-opus-5-5",
      });
      expect(fallbacksOverride).toEqual([
        `google-antigravity/gemini-4-neon-xhigh@${profileA8}`,
        `google-antigravity/gemini-4-neon-xhigh@${profileA2}`,
        `google-antigravity/gemini-4-carbon@${profileA8}`,
      ]);

      const run = vi.fn(
        async (_provider: string, _model: string, _options?: { allowedProfileIds?: readonly string[] }) => "served",
      );
      const result = await runWithModelFallback({
        cfg,
        provider: "google-antigravity",
        model: "claude-opus-5-5",
        pickedModel: true,
        fallbacksOverride,
        run,
      });

      // Attempt 1 (claude-opus-5-5) is skipped because it is cooling on both a8 and a2.
      // Attempt 2 (gemini-4-neon-xhigh) merges adjacent router siblings [a8, a2], skips week-full a2,
      // and serves on healthy a8 — NEVER skipping straight to gemini-4-carbon!
      expect(result.provider).toBe("google-antigravity");
      expect(result.model).toBe("gemini-4-neon-xhigh");
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(
        "google-antigravity",
        "gemini-4-neon-xhigh",
        expect.objectContaining({
          allowedProfileIds: [profileA8, profileA2],
        }),
      );
    } finally {
      saveAuthProfileStore({ version: 1, profiles: {} });
    }
  });
});
