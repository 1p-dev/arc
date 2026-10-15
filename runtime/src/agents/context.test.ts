import { afterEach, describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { contextWindowCacheKey, lookupCachedContextTokens, MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import {
  applyConfiguredContextWindows,
  applyDiscoveredContextWindows,
  resolveContextTokensForModel,
} from "./context.js";
import { modelKey } from "./model-key.js";
import { createSessionManagerRuntimeRegistry } from "./pi-extensions/session-manager-runtime-registry.js";

afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.clear();
});

describe("applyDiscoveredContextWindows", () => {
  it("stores each provider's window under provider plus id, so one id keeps a window per provider (#589)", () => {
    const cache = new Map<string, number>();
    applyDiscoveredContextWindows({
      cache,
      models: [
        { provider: "github-copilot", id: "gemini-3.1-pro-preview", contextWindow: 128_000 },
        { provider: "google-gemini-cli", id: "gemini-3.1-pro-preview", contextWindow: 1_048_576 },
      ],
    });

    expect(cache.get("github-copilot/gemini-3.1-pro-preview")).toBe(128_000);
    expect(cache.get("google-gemini-cli/gemini-3.1-pro-preview")).toBe(1_048_576);
    expect(cache.has("gemini-3.1-pro-preview")).toBe(false);
  });

  it("keeps an OpenRouter id with a slash under OpenRouter, apart from the upstream provider's own key", () => {
    const cache = new Map<string, number>();
    applyDiscoveredContextWindows({
      cache,
      models: [
        { provider: "openrouter", id: "google/gemini-2.5-pro", contextWindow: 999_000 },
        { provider: "google", id: "gemini-2.5-pro", contextWindow: 2_000_000 },
      ],
    });

    expect(cache.get("openrouter/google/gemini-2.5-pro")).toBe(999_000);
    expect(cache.get("google/gemini-2.5-pro")).toBe(2_000_000);
  });

  it("keeps the smaller window when one provider lists the same id twice", () => {
    const cache = new Map<string, number>();
    applyDiscoveredContextWindows({
      cache,
      models: [
        { provider: "provider-a", id: "twice-listed", contextWindow: 1_048_576 },
        { provider: "provider-a", id: "twice-listed", contextWindow: 128_000 },
      ],
    });

    expect(cache.get("provider-a/twice-listed")).toBe(128_000);
  });
});

describe("applyConfiguredContextWindows", () => {
  it("overrides that provider's discovered window and no other provider's", () => {
    const cache = new Map<string, number>([
      ["openrouter/anthropic/claude-opus-4-6", 1_000_000],
      ["anthropic/claude-opus-4-6", 1_000_000],
    ]);
    applyConfiguredContextWindows({
      cache,
      modelsConfig: {
        providers: {
          openrouter: {
            models: [{ id: "anthropic/claude-opus-4-6", contextWindow: 200_000 }],
          },
        },
      },
    });

    expect(cache.get("openrouter/anthropic/claude-opus-4-6")).toBe(200_000);
    expect(cache.get("anthropic/claude-opus-4-6")).toBe(1_000_000);
  });

  it("writes under the canonical provider id and never under the bare model id", () => {
    const cache = new Map<string, number>([["github-copilot/gemini-3.1-pro-preview", 128_000]]);
    applyConfiguredContextWindows({
      cache,
      modelsConfig: {
        providers: {
          " Google-Gemini-CLI ": {
            models: [{ id: "gemini-3.1-pro-preview", contextWindow: 200_000 }],
          },
        },
      },
    });

    expect(cache.get("google-gemini-cli/gemini-3.1-pro-preview")).toBe(200_000);
    expect(cache.get("github-copilot/gemini-3.1-pro-preview")).toBe(128_000);
    expect(cache.has("gemini-3.1-pro-preview")).toBe(false);
  });

  it("adds config-only model context windows and ignores invalid entries", () => {
    const cache = new Map<string, number>();
    applyConfiguredContextWindows({
      cache,
      modelsConfig: {
        providers: {
          openrouter: {
            models: [
              { id: "custom/model", contextWindow: 150_000 },
              { id: "bad/model", contextWindow: 0 },
              { id: "", contextWindow: 300_000 },
            ],
          },
        },
      },
    });

    expect(cache.get("openrouter/custom/model")).toBe(150_000);
    expect(cache.has("openrouter/bad/model")).toBe(false);
    expect(cache.size).toBe(1);
  });
});

// #589: the cache used to be keyed by the bare id, so whichever provider was
// written last answered for every provider serving that id. Ids the curated
// catalogue does not list, so the cache is what answers.
describe("the same model id on two providers (#589)", () => {
  const SMALL = { provider: "provider-small", window: 128_000 };
  const LARGE = { provider: "provider-large", window: 1_050_000 };
  const ID = "player-one-test-shared-model";

  const resolveFor = (provider: string | undefined) =>
    resolveContextTokensForModel({ provider, model: ID, allowAsyncLoad: false });

  for (const order of [
    [SMALL, LARGE],
    [LARGE, SMALL],
  ]) {
    it(`gives each provider its own window when ${order[0]?.provider} is cached first`, () => {
      for (const entry of order) {
        applyDiscoveredContextWindows({
          cache: MODEL_CONTEXT_TOKEN_CACHE,
          models: [{ provider: entry.provider, id: ID, contextWindow: entry.window }],
        });
      }

      expect(resolveFor(SMALL.provider)).toBe(SMALL.window);
      expect(resolveFor(LARGE.provider)).toBe(LARGE.window);
      expect(lookupCachedContextTokens(SMALL.provider, ID)).toBe(SMALL.window);
      expect(lookupCachedContextTokens(LARGE.provider, ID)).toBe(LARGE.window);
      // The id alone could be either window, so it is neither.
      expect(lookupCachedContextTokens(undefined, ID)).toBeUndefined();
      expect(resolveFor(undefined)).toBeUndefined();
    });

    it(`keeps a config override to its own provider when ${order[0]?.provider} is written first`, () => {
      const writes = {
        [SMALL.provider]: () =>
          applyConfiguredContextWindows({
            cache: MODEL_CONTEXT_TOKEN_CACHE,
            modelsConfig: { providers: { [SMALL.provider]: { models: [{ id: ID, contextWindow: SMALL.window }] } } },
          }),
        [LARGE.provider]: () =>
          applyDiscoveredContextWindows({
            cache: MODEL_CONTEXT_TOKEN_CACHE,
            models: [{ provider: LARGE.provider, id: ID, contextWindow: LARGE.window }],
          }),
      };
      for (const entry of order) {
        writes[entry.provider]?.();
      }

      expect(resolveFor(SMALL.provider)).toBe(SMALL.window);
      expect(resolveFor(LARGE.provider)).toBe(LARGE.window);
    });
  }

  it("answers the id alone when one provider knows it, or when every provider gives it the same window", () => {
    applyDiscoveredContextWindows({
      cache: MODEL_CONTEXT_TOKEN_CACHE,
      models: [{ provider: SMALL.provider, id: ID, contextWindow: SMALL.window }],
    });
    expect(lookupCachedContextTokens(undefined, ID)).toBe(SMALL.window);
    // A provider with no window of its own for the id is answered by the one provider that has one.
    expect(resolveFor("provider-unlisted")).toBe(SMALL.window);

    applyDiscoveredContextWindows({
      cache: MODEL_CONTEXT_TOKEN_CACHE,
      models: [{ provider: "provider-same", id: ID, contextWindow: SMALL.window }],
    });
    expect(lookupCachedContextTokens(undefined, ID)).toBe(SMALL.window);

    applyDiscoveredContextWindows({
      cache: MODEL_CONTEXT_TOKEN_CACHE,
      models: [{ provider: LARGE.provider, id: ID, contextWindow: LARGE.window }],
    });
    expect(lookupCachedContextTokens(undefined, ID)).toBeUndefined();
    expect(resolveFor("provider-unlisted")).toBeUndefined();

    MODEL_CONTEXT_TOKEN_CACHE.delete(`${LARGE.provider}/${ID}`);
    expect(lookupCachedContextTokens(undefined, ID)).toBe(SMALL.window);
  });

  it("spells the key with the model identity helper, over the canonical provider id", () => {
    expect(contextWindowCacheKey(" OpenRouter ", "google/gemini-2.5-pro")).toBe(
      modelKey("openrouter", "google/gemini-2.5-pro"),
    );
    expect(contextWindowCacheKey("z.ai", "some-model")).toBe(modelKey("zai", "some-model"));
  });
});

describe("createSessionManagerRuntimeRegistry", () => {
  it("stores, reads, and clears values by object identity", () => {
    const registry = createSessionManagerRuntimeRegistry<{ value: number }>();
    const key = {};
    expect(registry.get(key)).toBeNull();
    registry.set(key, { value: 1 });
    expect(registry.get(key)).toEqual({ value: 1 });
    registry.set(key, null);
    expect(registry.get(key)).toBeNull();
  });

  it("ignores non-object keys", () => {
    const registry = createSessionManagerRuntimeRegistry<{ value: number }>();
    registry.set(null, { value: 1 });
    registry.set(123, { value: 1 });
    expect(registry.get(null)).toBeNull();
    expect(registry.get(123)).toBeNull();
  });
});

describe("resolveContextTokensForModel", () => {
  it("uses provider-qualified catalogue windows without masking config overrides", () => {
    MODEL_CONTEXT_TOKEN_CACHE.set("shared", 16_000);

    expect(
      resolveContextTokensForModel({
        provider: "provider-a",
        model: "shared",
        catalogContextTokens: 32_000,
      }),
    ).toBe(32_000);
    expect(
      resolveContextTokensForModel({
        provider: "provider-b",
        model: "shared",
        catalogContextTokens: 64_000,
      }),
    ).toBe(64_000);
    expect(
      resolveContextTokensForModel({
        cfg: {
          models: {
            providers: {
              "provider-a": {
                models: [{ id: "shared", contextWindow: 48_000 }],
              },
            },
          },
        } as never,
        provider: "provider-a",
        model: "shared",
        catalogContextTokens: 32_000,
      }),
    ).toBe(48_000);
  });

  it("preserves unknown-window behaviour without a catalogue value", () => {
    expect(
      resolveContextTokensForModel({
        provider: "provider-a",
        model: "absent",
        allowAsyncLoad: false,
      }),
    ).toBeUndefined();
  });

  // The context-1m beta and its model prefixes are gone (2026-09-24): every
  // current Claude row with a 1M window serves it natively, so the per-model
  // `context1m` parameter changes nothing. Rows are found by what they are.
  it("answers a curated row's own window, with or without context1m", () => {
    const row = realCatalogue.where(
      "an anthropic row with a 1M window",
      (candidate) => candidate.provider === "anthropic" && (candidate.contextWindow ?? 0) >= 1_000_000,
    );
    const resolve = (params: Record<string, unknown>) =>
      resolveContextTokensForModel({
        cfg: { agents: { defaults: { models: { [row.ref]: { params } } } } },
        provider: row.provider,
        model: row.id,
        fallbackContextTokens: 200_000,
        allowAsyncLoad: false,
      });
    expect(resolve({ context1m: true })).toBe(row.row.contextWindow);
    expect(resolve({})).toBe(row.row.contextWindow);
  });

  it("does not widen an id the catalogue does not know when context1m is set", () => {
    const result = resolveContextTokensForModel({
      cfg: {
        agents: { defaults: { models: { "anthropic/player-one-unlisted-model": { params: { context1m: true } } } } },
      },
      provider: "anthropic",
      model: "player-one-unlisted-model",
      fallbackContextTokens: 200_000,
      allowAsyncLoad: false,
    });
    expect(result).toBe(200_000);
  });
});
