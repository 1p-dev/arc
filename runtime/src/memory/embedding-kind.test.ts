import { describe, expect, it } from "vitest";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import { defaultEmbeddingModelFor, MEMORY_EMBEDDING_ADAPTERS } from "./embedding-catalogue.js";
import { embeddingKindOrder } from "./embedding-kind.js";

const none: KindStoredLists = { routable: [], notRoutable: [] };

function sources(
  overrides: { stored?: KindStoredLists; providerOrder?: string[]; ignored?: string[] } = {},
): KindSources {
  return {
    stored: () => overrides.stored ?? none,
    providerOrder: () => overrides.providerOrder ?? [],
    ignored: () => new Set(overrides.ignored ?? []),
  };
}

const connected =
  (...providers: string[]) =>
  (provider: string) =>
    providers.includes(provider) ? undefined : "not-connected";

describe("the embeddings list", () => {
  it("has each adapter's leading model first, in the adapter table's order, as memory's own names (gemini, not google)", () => {
    const order = embeddingKindOrder({ cfg: {}, sources: sources(), blockOf: () => undefined });
    expect(order.routable.map((state) => state.row.key)).toEqual(
      MEMORY_EMBEDDING_ADAPTERS.map((adapter) => `${adapter.id}/${defaultEmbeddingModelFor(adapter.id)}`),
    );
    // The other models a provider offers are in the lower list until the operator moves one up.
    expect(order.notRoutable.length).toBeGreaterThan(0);
    expect(order.notRoutable.every((state) => !order.routable.some((up) => up.row.key === state.row.key))).toBe(true);
  });

  it("takes the first row that can serve as the model a new index is built on", () => {
    const order = embeddingKindOrder({ cfg: {}, sources: sources(), blockOf: connected("google", "mistral") });
    expect(order.candidates[0]?.key).toBe(`gemini/${defaultEmbeddingModelFor("gemini")}`);
    expect(order.candidates.map((row) => row.provider)).toEqual(["google", "mistral"]);
  });

  it("follows what the operator placed, and the provider order inside the default order", () => {
    const placed = embeddingKindOrder({
      cfg: {},
      sources: sources({ stored: { routable: [`mistral/${defaultEmbeddingModelFor("mistral")}`], notRoutable: [] } }),
      blockOf: connected("google", "mistral"),
    });
    expect(placed.candidates[0]?.provider).toBe("mistral");
    expect(placed.customised).toBe(true);
    const ordered = embeddingKindOrder({
      cfg: {},
      sources: sources({ providerOrder: ["voyage", "mistral"] }),
      blockOf: connected("mistral", "voyage", "openai"),
    });
    expect(ordered.candidates.map((row) => row.provider)).toEqual(["voyage", "mistral", "openai"]);
  });

  it("puts a local model that is on disk first, as auto always did", () => {
    const order = embeddingKindOrder({
      cfg: {},
      sources: sources(),
      blockOf: connected("openai"),
      localModel: "/models/embed.gguf",
    });
    expect(order.candidates.map((row) => row.key)[0]).toBe("local//models/embed.gguf");
    expect(order.routable[1]?.row.provider).toBe("openai");
  });

  it("keeps a row written by hand (Ollama, a custom connection) once it is placed, and ignores a model the operator ignored", () => {
    const order = embeddingKindOrder({
      cfg: {},
      sources: sources({
        stored: { routable: ["ollama/nomic-embed-text", "my-embedder/bge-m3"], notRoutable: [] },
        ignored: [`openai/${defaultEmbeddingModelFor("openai")}`],
      }),
      blockOf: connected("openai", "google", "my-embedder"),
    });
    expect(order.routable.slice(0, 2).map((state) => state.row.key)).toEqual([
      "ollama/nomic-embed-text",
      "my-embedder/bge-m3",
    ]);
    // Ollama is asked when it embeds, so it is a candidate; the ignored OpenAI model is off.
    expect(order.candidates.map((row) => row.provider)).toContain("ollama");
    expect(order.candidates.map((row) => row.provider)).not.toContain("openai");
  });
});
