import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { loadRunOverflowCompactionHarness, overflowBaseRunParams } from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let FailoverErrorCtor: typeof import("../failover-error.js").FailoverError;
let mockedResolveModelAsync: ReturnType<typeof vi.fn>;
let mockedEnsurePlayerOneModelsJson: ReturnType<typeof vi.fn>;
let mockedResolveContextWindowInfo: ReturnType<typeof vi.fn>;
let mockedEvaluateContextWindowGuard: ReturnType<typeof vi.fn>;
let mockedEnsureAuthProfileStore: ReturnType<typeof vi.fn>;
let mockedResolveAuthProfileOrder: ReturnType<typeof vi.fn>;
let mockedSelectAuthProfile: ReturnType<typeof vi.fn>;
let mockedResolveProfilesUnavailableReason: ReturnType<typeof vi.fn>;

describe("runEmbeddedPiAgent per-model router cooldown propagation (T-1209)", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    const failoverMod = await import("../failover-error.js");
    const modelMod = await import("./model.js");
    const modelsConfigMod = await import("../models-config.js");
    const ctxWindowMod = await import("../context-window-guard.js");
    const modelAuthMod = await import("../model-auth.js");
    const authProfilesMod = await import("../auth-profiles.js");
    FailoverErrorCtor = failoverMod.FailoverError;
    mockedResolveModelAsync = vi.mocked(modelMod.resolveModelAsync);
    mockedEnsurePlayerOneModelsJson = vi.mocked(modelsConfigMod.ensurePlayerOneModelsJson);
    mockedResolveContextWindowInfo = vi.mocked(ctxWindowMod.resolveContextWindowInfo);
    mockedEvaluateContextWindowGuard = vi.mocked(ctxWindowMod.evaluateContextWindowGuard);
    mockedEnsureAuthProfileStore = vi.mocked(modelAuthMod.ensureAuthProfileStore);
    mockedResolveAuthProfileOrder = vi.mocked(modelAuthMod.resolveAuthProfileOrder);
    mockedSelectAuthProfile = vi.mocked(authProfilesMod.selectAuthProfile);
    mockedResolveProfilesUnavailableReason = vi.mocked(authProfilesMod.resolveProfilesUnavailableReason);
  });

  beforeEach(() => {
    mockedResolveModelAsync.mockReset();
    mockedResolveModelAsync.mockResolvedValue({
      model: {
        id: "gpt-6.2-astra",
        provider: "cliproxy",
        contextWindow: 200_000,
        api: "openai-responses",
      },
      error: null,
      authStorage: { setRuntimeApiKey: vi.fn() },
      modelRegistry: {},
    });
    mockedEnsurePlayerOneModelsJson.mockReset();
    mockedEnsurePlayerOneModelsJson.mockResolvedValue(undefined);
    mockedResolveContextWindowInfo.mockReset();
    mockedResolveContextWindowInfo.mockReturnValue({ tokens: 200_000, source: "model" });
    mockedEvaluateContextWindowGuard.mockReset();
    mockedEvaluateContextWindowGuard.mockReturnValue({
      tokens: 200_000,
      source: "model",
      shouldWarn: false,
      shouldBlock: false,
    });
    mockedEnsureAuthProfileStore.mockReset();
    mockedResolveAuthProfileOrder.mockReset();
    mockedSelectAuthProfile.mockReset();
    mockedResolveProfilesUnavailableReason.mockReset();
  });

  it("carries retryAfterMs and lets the model-cooldown message stand alone when all candidate profiles are model-cooled", async () => {
    const cooldownMs = 46_186_000;
    const until = Date.now() + cooldownMs;
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "router-test-key", // secret-scan-ok: inert fixture
        },
      },
      accountPlace: { "cliproxy:default": "routable" },
      arcUse: { "cliproxy:default": { allowed: true, by: "operator", at: "2026-12-09T22:00:00Z" } },
      usageStats: {
        "cliproxy:default": {
          modelCooldowns: {
            "gpt-6.2-astra": { until, reason: "usage_limit_reached" },
          },
        },
      },
    };
    mockedEnsureAuthProfileStore.mockReturnValue(store);
    mockedResolveAuthProfileOrder.mockReturnValue(["cliproxy:default"]);
    mockedSelectAuthProfile.mockReturnValue({
      profileId: undefined,
      order: ["cliproxy:default"],
      allInCooldown: true,
    });
    mockedResolveProfilesUnavailableReason.mockReturnValue("rate_limit");

    const cfg = {
      agents: {
        defaults: {
          model: {
            primary: "cliproxy/gpt-6.2-astra",
            fallbacks: ["cliproxy/claude-sonnet-5-5"],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    let caught: unknown;
    try {
      await runEmbeddedPiAgent({
        ...overflowBaseRunParams,
        provider: "cliproxy",
        model: "gpt-6.2-astra",
        authProfileProbe: true,
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        messageChannel: "webchat",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
        config: cfg,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(FailoverErrorCtor);
    if (caught instanceof FailoverErrorCtor) {
      expect(caught.reason).toBe("rate_limit");
      expect(caught.retryAfterMs).toBeGreaterThan(cooldownMs - 5_000);
      expect(caught.retryAfterMs).toBeLessThanOrEqual(cooldownMs + 5_000);
      expect(caught.message).toContain("gpt-6.2-astra");
      expect(caught.message).not.toContain("No available auth profile");
    }
  });
});
