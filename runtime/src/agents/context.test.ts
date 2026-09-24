import { afterEach, describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import {
  applyConfiguredContextWindows,
  applyDiscoveredContextWindows,
  resolveContextTokensForModel,
} from "./context.js";
import { createSessionManagerRuntimeRegistry } from "./pi-extensions/session-manager-runtime-registry.js";

afterEach(() => {
  MODEL_CONTEXT_TOKEN_CACHE.clear();
});

describe("applyDiscoveredContextWindows", () => {
  it("keeps the smallest context window when the same bare model id appears under multiple providers", () => {
    const cache = new Map<string, number>();
    applyDiscoveredContextWindows({
      cache,
      models: [
        { id: "gemini-3.1-pro-preview", contextWindow: 128_000 },
        { id: "gemini-3.1-pro-preview", contextWindow: 1_048_576 },
      ],
    });

    // Keep the conservative (minimum) value: this cache feeds runtime paths such
    // as flush thresholds and session persistence, not just /status display.
    // Callers with a known provider should use resolveContextTokensForModel which
    // tries the provider-qualified key first.
    expect(cache.get("gemini-3.1-pro-preview")).toBe(128_000);
  });

  it("stores provider-qualified entries independently", () => {
    const cache = new Map<string, number>();
    applyDiscoveredContextWindows({
      cache,
      models: [
        { id: "github-copilot/gemini-3.1-pro-preview", contextWindow: 128_000 },
        { id: "google-gemini-cli/gemini-3.1-pro-preview", contextWindow: 1_048_576 },
      ],
    });

    expect(cache.get("github-copilot/gemini-3.1-pro-preview")).toBe(128_000);
    expect(cache.get("google-gemini-cli/gemini-3.1-pro-preview")).toBe(1_048_576);
  });
});

describe("applyConfiguredContextWindows", () => {
  it("writes bare model id to cache; does not touch raw provider-qualified discovery entries", () => {
    // Discovery stored a provider-qualified entry; config override goes into the
    // bare key only. resolveContextTokensForModel now scans config directly, so
    // there is no need (and no benefit) to also write a synthetic qualified key.
    const cache = new Map<string, number>([["openrouter/anthropic/claude-opus-4-6", 1_000_000]]);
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

    expect(cache.get("anthropic/claude-opus-4-6")).toBe(200_000);
    // Discovery entry is untouched — no synthetic write that could corrupt
    // an unrelated provider's raw slash-containing model ID.
    expect(cache.get("openrouter/anthropic/claude-opus-4-6")).toBe(1_000_000);
  });

  it("does not write synthetic provider-qualified keys; only bare model ids go into cache", () => {
    // applyConfiguredContextWindows must NOT write "google-gemini-cli/gemini-3.1-pro-preview"
    // into the cache — that keyspace is reserved for raw discovery model IDs and
    // a synthetic write would overwrite unrelated entries (e.g. OpenRouter's
    // "google/gemini-2.5-pro" being clobbered by a Google provider config).
    const cache = new Map<string, number>();
    cache.set("google-gemini-cli/gemini-3.1-pro-preview", 1_048_576); // discovery entry
    applyConfiguredContextWindows({
      cache,
      modelsConfig: {
        providers: {
          "google-gemini-cli": {
            models: [{ id: "gemini-3.1-pro-preview", contextWindow: 200_000 }],
          },
        },
      },
    });

    // Bare key is written.
    expect(cache.get("gemini-3.1-pro-preview")).toBe(200_000);
    // Discovery entry is NOT overwritten.
    expect(cache.get("google-gemini-cli/gemini-3.1-pro-preview")).toBe(1_048_576);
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

    expect(cache.get("custom/model")).toBe(150_000);
    expect(cache.has("bad/model")).toBe(false);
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
      cfg: { agents: { defaults: { models: { "anthropic/easy-unlisted-model": { params: { context1m: true } } } } } },
      provider: "anthropic",
      model: "easy-unlisted-model",
      fallbackContextTokens: 200_000,
      allowAsyncLoad: false,
    });
    expect(result).toBe(200_000);
  });
});
