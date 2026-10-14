import { beforeEach, describe, expect, it, vi } from "vitest";

type DiscoveredModel = { provider?: string; id: string; contextWindow: number };

function mockContextDeps(params: { loadConfig: () => unknown; discoveredModels?: DiscoveredModel[] }) {
  const ensurePlayerOneModelsJson = vi.fn(async () => {});
  vi.doMock("../config/config.js", () => ({
    loadConfig: params.loadConfig,
  }));
  vi.doMock("./models-config.js", () => ({
    ensurePlayerOneModelsJson,
  }));
  vi.doMock("./agent-paths.js", () => ({
    resolvePlayerOneCodingAgentDir: () => "/tmp/player-one-agent",
  }));
  vi.doMock("./pi-model-discovery-runtime.js", () => ({
    discoverAuthStorage: vi.fn(() => ({})),
    discoverModels: vi.fn(() => ({
      getAll: () => params.discoveredModels ?? [],
    })),
  }));
  return { ensurePlayerOneModelsJson };
}

function mockContextModuleDeps(loadConfigImpl: () => unknown) {
  return mockContextDeps({ loadConfig: loadConfigImpl });
}

// Shared mock setup used by multiple tests.
function mockDiscoveryDeps(
  models: DiscoveredModel[],
  configModels?: Record<string, { models: Array<{ id: string; contextWindow: number }> }>,
) {
  mockContextDeps({
    loadConfig: () => ({ models: configModels ? { providers: configModels } : {} }),
    discoveredModels: models,
  });
}

function createContextOverrideConfig(provider: string, model: string, contextWindow: number) {
  return {
    models: {
      providers: {
        [provider]: {
          models: [{ id: model, contextWindow }],
        },
      },
    },
  };
}

async function flushAsyncWarmup() {
  await new Promise((r) => setTimeout(r, 0));
}

async function importResolveContextTokensForModel() {
  const { resolveContextTokensForModel } = await import("./context.js");
  await flushAsyncWarmup();
  return resolveContextTokensForModel;
}

describe("lookupContextTokens", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("returns configured model context window on first lookup", async () => {
    mockContextModuleDeps(() => ({
      models: {
        providers: {
          openrouter: {
            models: [{ id: "anthropic/claude-sonnet", contextWindow: 321_000 }],
          },
        },
      },
    }));

    const { lookupContextTokens } = await import("./context.js");
    expect(lookupContextTokens("openrouter", "anthropic/claude-sonnet")).toBe(321_000);
  });

  it("returns sync config overrides for read-only callers", async () => {
    mockContextModuleDeps(() => ({
      models: {
        providers: {
          openrouter: {
            models: [{ id: "anthropic/claude-sonnet", contextWindow: 321_000 }],
          },
        },
      },
    }));

    const { lookupContextTokens } = await import("./context.js");
    expect(lookupContextTokens("openrouter", "anthropic/claude-sonnet", { allowAsyncLoad: false })).toBe(321_000);
  });

  it("only warms eagerly for real openclaw startup commands that need model metadata", async () => {
    const argvSnapshot = process.argv;
    try {
      for (const scenario of [
        {
          argv: ["node", "1p", "chat"],
          expectedCalls: 1,
        },
        {
          argv: ["node", "1p", "--profile", "--", "config", "validate"],
          expectedCalls: 0,
        },
        {
          argv: ["node", "1p", "logs", "--limit", "5"],
          expectedCalls: 0,
        },
        {
          argv: ["node", "1p", "status", "--json"],
          expectedCalls: 0,
        },
        {
          argv: ["node", "scripts/test-built-plugin-singleton.mjs"],
          expectedCalls: 0,
        },
      ]) {
        vi.resetModules();
        const loadConfigMock = vi.fn(() => ({ models: {} }));
        const { ensurePlayerOneModelsJson } = mockContextModuleDeps(loadConfigMock);
        process.argv = scenario.argv;
        await import("./context.js");
        await flushAsyncWarmup();
        expect(loadConfigMock).toHaveBeenCalledTimes(scenario.expectedCalls);
        expect(ensurePlayerOneModelsJson).toHaveBeenCalledTimes(scenario.expectedCalls);
      }
    } finally {
      process.argv = argvSnapshot;
    }
  });

  it("retries config loading after backoff when an initial load fails", async () => {
    vi.useFakeTimers();
    const loadConfigMock = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("transient");
      })
      .mockImplementation(() => ({
        models: {
          providers: {
            openrouter: {
              models: [{ id: "anthropic/claude-sonnet", contextWindow: 654_321 }],
            },
          },
        },
      }));

    mockContextModuleDeps(loadConfigMock);

    try {
      const { lookupContextTokens } = await import("./context.js");
      expect(lookupContextTokens("openrouter", "anthropic/claude-sonnet")).toBeUndefined();
      expect(loadConfigMock).toHaveBeenCalledTimes(1);
      expect(lookupContextTokens("openrouter", "anthropic/claude-sonnet")).toBeUndefined();
      expect(loadConfigMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(lookupContextTokens("openrouter", "anthropic/claude-sonnet")).toBe(654_321);
      expect(loadConfigMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps each provider's window for an id discovered under several, and gives the bare id neither (#589)", async () => {
    mockDiscoveryDeps([
      { provider: "google-gemini-cli", id: "gemini-3.1-pro-preview", contextWindow: 1_048_576 },
      { provider: "github-copilot", id: "gemini-3.1-pro-preview", contextWindow: 128_000 },
    ]);

    const { lookupContextTokens } = await import("./context.js");
    lookupContextTokens(undefined, "gemini-3.1-pro-preview");
    await flushAsyncWarmup();
    expect(lookupContextTokens("google-gemini-cli", "gemini-3.1-pro-preview")).toBe(1_048_576);
    expect(lookupContextTokens("github-copilot", "gemini-3.1-pro-preview")).toBe(128_000);
    // Either window could be the wrong provider's, so the id alone answers nothing.
    expect(lookupContextTokens(undefined, "gemini-3.1-pro-preview")).toBeUndefined();
  });

  it("resolveContextTokensForModel returns discovery value when provider-qualified entry exists in cache", async () => {
    mockDiscoveryDeps([
      { provider: "github-copilot", id: "gemini-3.1-pro-preview", contextWindow: 128_000 },
      { provider: "google-gemini-cli", id: "gemini-3.1-pro-preview", contextWindow: 1_048_576 },
    ]);

    const { lookupContextTokens, resolveContextTokensForModel } = await import("./context.js");
    lookupContextTokens("google-gemini-cli", "gemini-3.1-pro-preview");
    await flushAsyncWarmup();

    // With provider specified and no config override, the provider's own
    // discovery entry answers.
    const result = resolveContextTokensForModel({
      provider: "google-gemini-cli",
      model: "gemini-3.1-pro-preview",
    });
    expect(result).toBe(1_048_576);
  });

  it("resolveContextTokensForModel returns configured override via direct config scan (beats discovery)", async () => {
    // Config has an explicit contextWindow; resolveContextTokensForModel should
    // return it via direct config scan, preventing collisions with raw discovery
    // entries. Real callers (status.summary.ts etc.) always pass cfg.
    mockDiscoveryDeps([{ provider: "google-gemini-cli", id: "gemini-3.1-pro-preview", contextWindow: 1_048_576 }]);

    const cfg = createContextOverrideConfig("google-gemini-cli", "gemini-3.1-pro-preview", 200_000);
    const resolveContextTokensForModel = await importResolveContextTokensForModel();

    const result = resolveContextTokensForModel({
      cfg: cfg as never,
      provider: "google-gemini-cli",
      model: "gemini-3.1-pro-preview",
    });
    expect(result).toBe(200_000);
  });

  it("resolveContextTokensForModel honors configured overrides when provider keys use mixed case", async () => {
    mockDiscoveryDeps([{ provider: "openrouter", id: "anthropic/claude-sonnet-4-5", contextWindow: 1_048_576 }]);

    const cfg = createContextOverrideConfig(" OpenRouter ", "anthropic/claude-sonnet-4-5", 200_000);
    const resolveContextTokensForModel = await importResolveContextTokensForModel();

    const result = resolveContextTokensForModel({
      cfg: cfg as never,
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4-5",
    });
    expect(result).toBe(200_000);
  });

  it("resolveContextTokensForModel: config direct scan prevents OpenRouter qualified key collision for Google provider", async () => {
    // When provider is explicitly "google" and cfg has a Google contextWindow
    // override, the config direct scan returns it before any cache lookup —
    // so the OpenRouter raw "google/gemini-2.5-pro" qualified entry is never hit.
    // Real callers (status.summary.ts) always pass cfg when provider is explicit.
    mockDiscoveryDeps([{ provider: "openrouter", id: "google/gemini-2.5-pro", contextWindow: 999_000 }]);

    const cfg = createContextOverrideConfig("google", "gemini-2.5-pro", 2_000_000);
    const { lookupContextTokens, resolveContextTokensForModel } = await import("./context.js");
    lookupContextTokens("openrouter", "google/gemini-2.5-pro");
    await flushAsyncWarmup();

    // Google with explicit cfg: config direct scan wins before any cache lookup.
    const googleResult = resolveContextTokensForModel({
      cfg: cfg as never,
      provider: "google",
      model: "gemini-2.5-pro",
    });
    expect(googleResult).toBe(2_000_000);

    // OpenRouter provider with slash model id: its own key, openrouter/google/gemini-2.5-pro.
    const openrouterResult = resolveContextTokensForModel({
      provider: "openrouter",
      model: "google/gemini-2.5-pro",
    });
    expect(openrouterResult).toBe(999_000);
  });

  it("resolveContextTokensForModel prefers exact provider key over alias-normalized match", async () => {
    // When both "bedrock" and "amazon-bedrock" exist as config keys (alias pattern),
    // resolveConfiguredProviderContextWindow must return the exact-key match first,
    // not the first normalized hit — mirroring pi-embedded-runner/model.ts behaviour.
    mockDiscoveryDeps([]);

    const cfg = {
      models: {
        providers: {
          "amazon-bedrock": { models: [{ id: "demo-model", contextWindow: 32_000 }] },
          bedrock: { models: [{ id: "demo-model", contextWindow: 128_000 }] },
        },
      },
    };

    const { resolveContextTokensForModel } = await import("./context.js");
    await flushAsyncWarmup();

    // Exact key "bedrock" wins over the alias-normalized match "amazon-bedrock".
    const aliasResult = resolveContextTokensForModel({
      cfg: cfg as never,
      provider: "bedrock",
      model: "demo-model",
    });
    expect(aliasResult).toBe(128_000);

    // Exact key "amazon-bedrock" wins (no alias lookup needed).
    const canonicalResult = resolveContextTokensForModel({
      cfg: cfg as never,
      provider: "amazon-bedrock",
      model: "demo-model",
    });
    expect(canonicalResult).toBe(32_000);
  });

  it("resolveContextTokensForModel(model-only) does not apply config scan for inferred provider", async () => {
    // status.ts log-usage fallback calls resolveContextTokensForModel({ model })
    // with no provider. When model = "google/gemini-2.5-pro" (OpenRouter ID),
    // resolveProviderModelRef infers provider="google". Without the guard,
    // resolveConfiguredProviderContextWindow would return Google's configured
    // window and misreport context limits for the OpenRouter session.
    mockDiscoveryDeps([{ provider: "openrouter", id: "google/gemini-2.5-pro", contextWindow: 999_000 }]);

    const cfg = createContextOverrideConfig("google", "gemini-2.5-pro", 2_000_000);
    const { lookupContextTokens, resolveContextTokensForModel } = await import("./context.js");
    lookupContextTokens("openrouter", "google/gemini-2.5-pro");
    await flushAsyncWarmup();

    // model-only call (no explicit provider) must NOT apply config direct scan.
    // Falls through to the bare id, which only OpenRouter serves: 999k.
    const modelOnlyResult = resolveContextTokensForModel({
      cfg: cfg as never,
      model: "google/gemini-2.5-pro",
      // no provider
    });
    expect(modelOnlyResult).toBe(999_000);

    // Explicit provider still uses config scan ✓.
    const explicitResult = resolveContextTokensForModel({
      cfg: cfg as never,
      provider: "google",
      model: "gemini-2.5-pro",
    });
    expect(explicitResult).toBe(2_000_000);
  });

  it("resolveContextTokensForModel: the provider's own window beats another provider's for the same id (original #35976 fix)", async () => {
    mockDiscoveryDeps([
      { provider: "github-copilot", id: "gemini-3.1-pro-preview", contextWindow: 128_000 },
      { provider: "google-gemini-cli", id: "gemini-3.1-pro-preview", contextWindow: 1_048_576 },
    ]);

    const { lookupContextTokens, resolveContextTokensForModel } = await import("./context.js");
    lookupContextTokens("google-gemini-cli", "gemini-3.1-pro-preview");
    await flushAsyncWarmup();

    // google-gemini-cli's 1M, not github-copilot's 128k.
    const result = resolveContextTokensForModel({
      provider: "google-gemini-cli",
      model: "gemini-3.1-pro-preview",
    });
    expect(result).toBe(1_048_576);
  });
});
