import { describe, expect, it } from "vitest";
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";
import {
  defaultEmbeddingModelFor,
  embeddingCatalogueProvider,
  embeddingModelRow,
  EMBEDDING_ADAPTERS,
  embeddingAdapter,
  resolveEmbeddingModel,
} from "./catalogue.js";
import { resolveEmbeddingMaxInputTokens } from "./model-limits.js";
import type { EmbeddingProvider } from "./provider.js";

// The embedding models are the catalogue's. Behaviour runs on the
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

describe("the embedding adapter table", () => {
  const catalogueEmbedders = () =>
    bundledCatalogue()
      .providers.filter((entry) => (entry.kinds?.embedding?.models.length ?? 0) > 0)
      .map((entry) => entry.id);

  it("has an adapter for every provider file with an embedding block, and a block for every adapter", () => {
    const adapters = EMBEDDING_ADAPTERS.map((adapter) => adapter.provider).toSorted();
    expect(adapters).toEqual(catalogueEmbedders().toSorted());
  });

  it("keeps the order 'auto' always had, so an install that embedded on one keeps it", () => {
    expect(EMBEDDING_ADAPTERS.map((adapter) => adapter.id)).toEqual([
      "openai",
      "gemini",
      "voyage",
      "mistral",
      "perplexity",
    ]);
  });

  it("can reach every adapter's provider through its connection: a registry entry with an endpoint", () => {
    for (const adapter of EMBEDDING_ADAPTERS) {
      const known = getKnownProvider(adapter.provider);
      expect(known?.baseUrl, adapter.provider).toMatch(/^https:\/\//);
    }
    // Voyage has no plugin and no chat models: its connect card and agent auth are what make it connectable.
    expect(getKnownProvider("voyage")?.card?.auth).toBe("api_key");
    expect(getKnownProvider("voyage")?.agentConnectableAuth).toBe("api_key");
  });

  it("reads the adapters' own ids and the catalogue's, and nothing else, as adapters", () => {
    expect(embeddingAdapter("gemini")?.provider).toBe("google");
    expect(embeddingAdapter("google")?.id).toBe("gemini");
    expect(embeddingAdapter(" Perplexity ")?.id).toBe("perplexity");
    for (const notAnAdapter of ["local", "ollama", "auto", "my-embedder", "anthropic"]) {
      expect(embeddingAdapter(notAnAdapter), notAnAdapter).toBeUndefined();
    }
  });
});

describe("the catalogue provider an adapter reads", () => {
  it("reads Google's file for the gemini adapter, and each other provider's own", () => {
    expect(embeddingCatalogueProvider("gemini")).toBe("google");
    expect(embeddingCatalogueProvider(" OpenAI ")).toBe("openai");
    expect(embeddingCatalogueProvider("voyage")).toBe("voyage");
  });

  it("answers each remote provider's embedding default from the real catalogue", () => {
    for (const [adapterId, catalogueProvider] of [
      ["openai", "openai"],
      ["gemini", "google"],
      ["voyage", "voyage"],
      ["mistral", "mistral"],
      ["perplexity", "perplexity"],
    ] as const) {
      expect(defaultEmbeddingModelFor(adapterId), adapterId).toBe(
        realCatalogue.kindDefault("embedding", catalogueProvider, "embedding").id,
      );
    }
    // A self-hosted provider has no catalogue default.
    expect(defaultEmbeddingModelFor("ollama")).toBeUndefined();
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

  it("takes the provider's default when none is named, and refuses when there is none", () => {
    onFixture(() => {
      expect(resolveEmbeddingModel({ provider: FIXTURE, model: "  ", prefixes: [] })).toBe("embed-text");
      expect(() => resolveEmbeddingModel({ provider: "ollama", model: "", prefixes: ["ollama/"] })).toThrow(
        /No ollama embedding model: .* Admin > Routing & Models > Other Uses > Memory search/,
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

describe("the facts an embedding caller takes from a row", () => {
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
});
