import { describe, expect, it } from "vitest";
import { recommendedModelForProvider } from "../catalog/curated-models.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import {
  mergeProviderModels,
  mergeProviders,
  mergeWithExistingProviderSecrets,
  pruneRetiredCuratedSnapshots,
  type PrunedModelRow,
  type ExistingProviderConfig,
} from "./models-config.merge.js";
import type { ProviderConfig } from "./models-config.providers.js";

describe("models-config merge helpers", () => {
  const preservedApiKey = "AGENT_KEY"; // pragma: allowlist secret

  it("refreshes implicit model metadata while preserving explicit reasoning overrides", () => {
    const merged = mergeProviderModels(
      {
        api: "openai-responses",
        models: [
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            input: ["text"],
            reasoning: true,
            contextWindow: 1_000_000,
            maxTokens: 100_000,
          },
        ],
      } as ProviderConfig,
      {
        api: "openai-responses",
        models: [
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            input: ["image"],
            reasoning: false,
            contextWindow: 2_000_000,
            maxTokens: 200_000,
          },
        ],
      } as ProviderConfig,
    );

    expect(merged.models).toEqual([
      expect.objectContaining({
        id: "gpt-5.4",
        input: ["text"],
        reasoning: false,
        contextWindow: 2_000_000,
        maxTokens: 200_000,
      }),
    ]);
  });

  it("merges explicit providers onto trimmed keys", () => {
    const merged = mergeProviders({
      explicit: {
        " custom ": {
          api: "openai-responses",
          models: [] as ProviderConfig["models"],
        } as ProviderConfig,
      },
    });

    expect(merged).toEqual({
      custom: expect.objectContaining({ api: "openai-responses" }),
    });
  });

  it("preserves implicit provider headers when explicit config adds extra headers", () => {
    const merged = mergeProviderModels(
      {
        baseUrl: "https://api.example.com",
        api: "anthropic-messages",
        headers: { "User-Agent": "claude-code/0.1.0" },
        models: [
          {
            id: "kimi-code",
            name: "Kimi Code",
            input: ["text", "image"],
            reasoning: true,
          },
        ],
      } as unknown as ProviderConfig,
      {
        baseUrl: "https://api.example.com",
        api: "anthropic-messages",
        headers: { "X-Kimi-Tenant": "tenant-a" },
        models: [
          {
            id: "kimi-code",
            name: "Kimi Code",
            input: ["text", "image"],
            reasoning: true,
          },
        ],
      } as unknown as ProviderConfig,
    );

    expect(merged.headers).toEqual({
      "User-Agent": "claude-code/0.1.0",
      "X-Kimi-Tenant": "tenant-a",
    });
  });

  it("replaces stale baseUrl when model api surface changes", () => {
    const merged = mergeWithExistingProviderSecrets({
      nextProviders: {
        custom: {
          baseUrl: "https://config.example/v1",
          models: [{ id: "model", api: "openai-responses" }],
        } as ProviderConfig,
      },
      existingProviders: {
        custom: {
          baseUrl: "https://agent.example/v1",
          apiKey: preservedApiKey,
          models: [{ id: "model", api: "openai-completions" }],
        } as ExistingProviderConfig,
      },
      secretRefManagedProviders: new Set<string>(),
      explicitBaseUrlProviders: new Set<string>(),
    });

    expect(merged.custom).toEqual(expect.objectContaining({ baseUrl: "https://config.example/v1" }));
    // A literal key left in models.json is never carried forward: a key is the connection's (one-provider-connection, phase 7).
    expect(merged.custom).not.toHaveProperty("apiKey");
  });

  it("drops a literal key and a variable's name from a provider entry config no longer names, and keeps a local marker", () => {
    const merged = mergeWithExistingProviderSecrets({
      nextProviders: {},
      existingProviders: {
        stale: { baseUrl: "https://stale.example/v1", apiKey: preservedApiKey, models: [] } as ExistingProviderConfig, // secret-scan-ok: inert fixture
        named: {
          baseUrl: "https://named.example/v1",
          apiKey: "OPENAI_API_KEY", // secret-scan-ok: no literal key
          models: [],
        } as ExistingProviderConfig, // secret-scan-ok: env name marker, no key
        local: {
          baseUrl: "http://127.0.0.1:8080/v1",
          apiKey: CUSTOM_LOCAL_AUTH_MARKER, // secret-scan-ok: a marker, no key
          models: [],
        } as ExistingProviderConfig,
      },
      secretRefManagedProviders: new Set<string>(),
      explicitBaseUrlProviders: new Set<string>(),
    });
    expect(merged.stale).not.toHaveProperty("apiKey");
    // pi reads the variable a name points at, and an environment key never calls a provider.
    expect(merged.named).not.toHaveProperty("apiKey");
    expect(merged.local?.apiKey).toBe(CUSTOM_LOCAL_AUTH_MARKER);
  });

  it("does not preserve stale plaintext apiKey when next entry is a marker", () => {
    const merged = mergeWithExistingProviderSecrets({
      nextProviders: {
        custom: {
          apiKey: "OPENAI_API_KEY", // pragma: allowlist secret
          models: [{ id: "model", api: "openai-responses" }],
        } as ProviderConfig,
      },
      existingProviders: {
        custom: {
          apiKey: preservedApiKey,
          models: [{ id: "model", api: "openai-responses" }],
        } as ExistingProviderConfig,
      },
      secretRefManagedProviders: new Set<string>(),
      explicitBaseUrlProviders: new Set<string>(),
    });

    expect(merged.custom?.apiKey).toBe("OPENAI_API_KEY"); // pragma: allowlist secret
  });
});

describe("pruneRetiredCuratedSnapshots", () => {
  // Derived, never pinned: the "still curated" id is whatever the catalogue
  // currently recommends for xai, so a routine promotion cannot land here.
  const liveXaiId = recommendedModelForProvider("xai")!;
  // Guaranteed uncurated without pinning a real retired id: no provider will
  // ever curate this string.
  const retiredXaiId = "grok-retired-fixture";
  const injected = (id: string) => ({
    id,
    name: id,
    input: ["text"],
    reasoning: true,
    contextWindow: 100_000,
    maxTokens: 10_000,
    // The injector's fingerprint: catalogue-only picker copy on a provider row.
    releasedAt: "2026-05-06",
    tagline: "copied from the catalogue",
  });

  it("drops an injected row whose id the catalogue has retired", () => {
    const pruned = pruneRetiredCuratedSnapshots("xai", {
      api: "openai-completions",
      models: [injected(retiredXaiId), injected(liveXaiId)],
    } as ProviderConfig);
    expect(pruned.models?.map((model) => model.id)).toEqual([liveXaiId]);
  });

  it("keeps an operator-authored row even when its id is uncurated", () => {
    // No fingerprint means a human wrote it; an unknown id is not a reason to
    // delete the operator's own row.
    const operatorRow = { id: retiredXaiId, name: "mine", input: ["text"], reasoning: false };
    const entry = { api: "openai-completions", models: [operatorRow] } as ProviderConfig;
    expect(pruneRetiredCuratedSnapshots("xai", entry)).toBe(entry);
  });

  it("never touches a provider the catalogue does not curate", () => {
    // Custom providers live here; a fingerprinted retired-looking row on one
    // is still the operator's business.
    const entry = {
      api: "openai-completions",
      models: [injected("anything-at-all")],
    } as ProviderConfig;
    expect(pruneRetiredCuratedSnapshots("my-custom-provider", entry)).toBe(entry);
  });

  it("returns the same object when nothing is pruned, so the plan can noop", () => {
    const entry = { api: "openai-completions", models: [injected(liveXaiId)] } as ProviderConfig;
    expect(pruneRetiredCuratedSnapshots("xai", entry)).toBe(entry);
  });

  it("applies only to blocks the merge carries forward, not ones config redefines", () => {
    const stale = { api: "openai-completions", models: [injected(retiredXaiId)] } as ExistingProviderConfig;
    // Absent from config: carried forward, so pruned.
    const carried = mergeWithExistingProviderSecrets({
      nextProviders: {},
      existingProviders: { xai: stale },
      secretRefManagedProviders: new Set(),
      explicitBaseUrlProviders: new Set(),
    });
    expect(carried.xai?.models).toEqual([]);
    // Present in config: replaced outright by the fresh entry, prune not involved.
    const fresh = {
      api: "openai-completions",
      baseUrl: "https://api.x.ai/v1",
      models: [] as ProviderConfig["models"],
    } as ProviderConfig;
    const replaced = mergeWithExistingProviderSecrets({
      nextProviders: { xai: fresh },
      existingProviders: { xai: stale },
      secretRefManagedProviders: new Set(),
      explicitBaseUrlProviders: new Set(),
    });
    expect(replaced.xai).toEqual(expect.objectContaining({ models: [] }));
  });
});

describe("prune collector", () => {
  it("reports every dropped row as provider/id so the write log can name them", () => {
    const liveXaiId = recommendedModelForProvider("xai")!;
    const stale = {
      api: "openai-completions",
      models: [
        { id: "grok-retired-a", name: "a", input: ["text"], reasoning: true, releasedAt: "2026-05-06" },
        { id: liveXaiId, name: "live", input: ["text"], reasoning: true, tagline: "still curated" },
        { id: "grok-retired-b", name: "b", input: ["text"], reasoning: true, tagline: "injected" },
        { id: "operator-row", name: "mine", input: ["text"], reasoning: false },
      ],
    } as ExistingProviderConfig;
    const prunedRows: PrunedModelRow[] = [];
    mergeWithExistingProviderSecrets({
      nextProviders: {},
      existingProviders: { xai: stale },
      secretRefManagedProviders: new Set(),
      explicitBaseUrlProviders: new Set(),
      prunedRows,
    });
    // Exactly the two injected-and-retired rows, in file order; the live id and
    // the operator's own row are not reported because they were not dropped.
    expect(prunedRows).toEqual([
      { provider: "xai", id: "grok-retired-a" },
      { provider: "xai", id: "grok-retired-b" },
    ]);
  });
});
