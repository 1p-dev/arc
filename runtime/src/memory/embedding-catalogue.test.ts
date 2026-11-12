import { describe, expect, it } from "vitest";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";
import {
  defaultEmbeddingModelFor,
  embeddingCatalogueProvider,
  embeddingModelRow,
  MEMORY_EMBEDDING_ADAPTERS,
  memoryEmbeddingAdapter,
  resolveEmbeddingModel,
} from "./embedding-catalogue.js";
import { resolveEmbeddingMaxInputTokens } from "./embedding-model-limits.js";
import type { EmbeddingProvider } from "./embeddings.js";
import { supportsMemoryMultimodalEmbeddings } from "./multimodal.js";

// Memory search's embedding models are the catalogue's. Behaviour runs on the
// fixture (the player-one-fixture-l6 provider's embedding block); the gemini-to-google
// mapping and the real providers' defaults run on the real catalogue, by role.

const FIXTURE = "player-one-fixture-l6";

function onFixture(run: () => void): void {
  const restore = installFixtureCatalogue();
  try {
    run();
  } finally {
    restore();
  }
}

describe("memory's embedding adapter table", () => {
  const catalogueEmbedders = () =>
    bundledCatalogue()
      .providers.filter((entry) => (entry.kinds?.embedding?.models.length ?? 0) > 0)
      .map((entry) => entry.id);

  it("has an adapter for every provider file with an embedding block, and a block for every adapter", () => {
    const adapters = MEMORY_EMBEDDING_ADAPTERS.map((adapter) => adapter.provider).toSorted();
    expect(adapters).toEqual(catalogueEmbedders().toSorted());
  });

  it("keeps the order 'auto' always had, so an install that embedded on one keeps it", () => {
    expect(MEMORY_EMBEDDING_ADAPTERS.map((adapter) => adapter.id)).toEqual([
      "openai",
      "gemini",
      "voyage",
      "mistral",
      "perplexity",
    ]);
  });

  it("can reach every adapter's provider through its connection: a registry entry with an endpoint", () => {
    for (const adapter of MEMORY_EMBEDDING_ADAPTERS) {
      const known = getKnownProvider(adapter.provider);
      expect(known?.baseUrl, adapter.provider).toMatch(/^https:\/\//);
    }
    // Voyage has no plugin and no chat models: its connect card and agent auth are what make it connectable.
    expect(getKnownProvider("voyage")?.card?.auth).toBe("api_key");
    expect(getKnownProvider("voyage")?.agentConnectableAuth).toBe("api_key");
  });

  it("reads memory's own ids and the catalogue's, and nothing else, as adapters", () => {
    expect(memoryEmbeddingAdapter("gemini")?.provider).toBe("google");
    expect(memoryEmbeddingAdapter("google")?.id).toBe("gemini");
    expect(memoryEmbeddingAdapter(" Perplexity ")?.id).toBe("perplexity");
    for (const notAnAdapter of ["local", "ollama", "auto", "my-embedder", "anthropic"]) {
      expect(memoryEmbeddingAdapter(notAnAdapter), notAnAdapter).toBeUndefined();
    }
  });
});

describe("the catalogue provider memory reads", () => {
  it("reads Google's file for memory's gemini provider, and each other provider's own", () => {
    expect(embeddingCatalogueProvider("gemini")).toBe("google");
    expect(embeddingCatalogueProvider(" OpenAI ")).toBe("openai");
    expect(embeddingCatalogueProvider("voyage")).toBe("voyage");
  });

  it("answers each remote provider's embedding default from the real catalogue", () => {
    for (const [memoryProvider, catalogueProvider] of [
      ["openai", "openai"],
      ["gemini", "google"],
      ["voyage", "voyage"],
      ["mistral", "mistral"],
      ["perplexity", "perplexity"],
    ] as const) {
      expect(defaultEmbeddingModelFor(memoryProvider), memoryProvider).toBe(
        realCatalogue.kindDefault("embedding", catalogueProvider, "embedding").id,
      );
    }
    // Self-hosted and local providers have no catalogue default.
    expect(defaultEmbeddingModelFor("ollama")).toBeUndefined();
    expect(defaultEmbeddingModelFor("local")).toBeUndefined();
  });
});

describe("resolveEmbeddingModel, on the fixture", () => {
  it("strips a provider prefix, and sends a spelling as its row and a superseded id as its successor", () => {
    onFixture(() => {
      const resolve = (model: string) => resolveEmbeddingModel({ provider: FIXTURE, model, prefixes: ["fixture/"] });
      expect(resolve("fixture/embed-multi")).toBe("embed-multi");
      expect(resolve("embed-text-v1")).toBe("embed-text");
      expect(resolve("embed-old")).toBe("embed-text");
      expect(resolve("custom-embed-model")).toBe("custom-embed-model");
    });
  });

  it("takes the provider's default when none is configured, and refuses when there is none", () => {
    onFixture(() => {
      expect(resolveEmbeddingModel({ provider: FIXTURE, model: "  ", prefixes: [] })).toBe("embed-text");
      expect(() => resolveEmbeddingModel({ provider: "ollama", model: "", prefixes: ["ollama/"] })).toThrow(
        /No ollama embedding model: .* set agents\.defaults\.memorySearch\.model/,
      );
    });
  });

  it("finds a row by id, other id or dated snapshot", () => {
    onFixture(() => {
      expect(embeddingModelRow(FIXTURE, "embed-text-v1")?.id).toBe("embed-text");
      expect(embeddingModelRow(FIXTURE, "embed-multi-2026-01-15")?.id).toBe("embed-multi");
      expect(embeddingModelRow(FIXTURE, "embed-old")).toBeUndefined();
    });
  });
});

describe("the facts memory takes from a row", () => {
  const provider = (id: string, model: string) => ({ id, model }) as EmbeddingProvider;

  it("limits a chunk to the row's input tokens, and falls back for a model it does not list", () => {
    onFixture(() => {
      expect(resolveEmbeddingMaxInputTokens(provider(FIXTURE, "embed-multi"))).toBe(8192);
      expect(resolveEmbeddingMaxInputTokens(provider(FIXTURE, "embed-text"))).toBe(8000);
    });
    const voyage = realCatalogue.kindDefault("embedding", "voyage", "embedding");
    expect(resolveEmbeddingMaxInputTokens(provider("voyage", voyage.id))).toBe(voyage.row.maxInputTokens);
    expect(resolveEmbeddingMaxInputTokens(provider("gemini", "custom-embedding-model"))).toBe(2048);
  });

  it("allows multimodal memory only on a Gemini row that embeds every chosen medium", () => {
    const multimodal = realCatalogue
      .kindRows("embedding", "google")
      .find((row) => row.row.input.includes("image") && row.row.input.includes("audio"));
    expect(multimodal).toBeDefined();
    const model = multimodal?.id ?? "";
    expect(supportsMemoryMultimodalEmbeddings({ provider: "gemini", model })).toBe(true);
    expect(supportsMemoryMultimodalEmbeddings({ provider: "gemini", model: `models/${model}` })).toBe(true);
    expect(supportsMemoryMultimodalEmbeddings({ provider: "gemini", model, modalities: ["image"] })).toBe(true);
    const textOnly = realCatalogue.kindDefault("embedding", "google", "embedding").id;
    expect(supportsMemoryMultimodalEmbeddings({ provider: "gemini", model: textOnly })).toBe(false);
    // Only the Gemini adapter sends inline media.
    expect(supportsMemoryMultimodalEmbeddings({ provider: "openai", model })).toBe(false);
  });
});
