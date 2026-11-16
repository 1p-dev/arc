import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import { defaultEmbeddingModelFor, EMBEDDING_ADAPTERS } from "./catalogue.js";
import { embeddingKindOrder } from "./kind.js";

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
  it("has each adapter's leading model first, in the adapter table's order, as the adapters' own names (gemini, not google)", () => {
    const order = embeddingKindOrder({ cfg: {}, sources: sources(), blockOf: () => undefined });
    expect(order.routable.map((state) => state.row.key)).toEqual(
      EMBEDDING_ADAPTERS.map((adapter) => `${adapter.id}/${defaultEmbeddingModelFor(adapter.id)}`),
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

  it("keeps a row written by hand that is held only by its off switch, turned off", () => {
    const order = embeddingKindOrder({
      cfg: {},
      sources: sources({ stored: { routable: [], notRoutable: [], off: ["ollama/nomic-embed-text"] } }),
      blockOf: connected("openai"),
    });
    expect(order.off.map((state) => state.row.key)).toEqual(["ollama/nomic-embed-text"]);
    expect(order.candidates.map((row) => row.provider)).not.toContain("ollama");
  });
});

// Frank, 2026-11-14: no automatic part uses a non-routable model by its own choice. Embeddings can bill.
describe("a key kept out of embeddings", () => {
  const openaiLead = `openai/${defaultEmbeddingModelFor("openai")}`;
  const store = {
    version: 1,
    profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture-key" } }, // secret-scan-ok: inert fixture
    accountKindPlaces: { "openai:default": { places: { embedding: "not_routable" } } },
  } as unknown as AuthProfileStore;

  it("is never the model a new index is built on: its provider is in the lower list, and the next row is first", () => {
    const order = embeddingKindOrder({
      cfg: {},
      sources: sources(),
      blockOf: connected("openai", "google"),
      authStore: store,
    });
    expect(order.candidates.map((row) => row.provider)).toEqual(["google"]);
    expect(order.notRoutable.find((state) => state.row.key === openaiLead)).toMatchObject({
      kept: { drop: "account_not_routable" },
      decidedBy: "account",
    });
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use.
  it("never builds on it when only the model is allowed, and builds on it once the key is allowed for embeddings", () => {
    const allowed = sources({ stored: { routable: [], notRoutable: [], allowed: [openaiLead] } });
    const held = embeddingKindOrder({
      cfg: {},
      sources: allowed,
      blockOf: connected("openai", "google"),
      authStore: store,
    });
    expect(held.candidates.map((row) => row.provider)).toEqual(["google"]);
    expect(held.notRoutable.find((state) => state.row.key === openaiLead)).toMatchObject({ needsOk: true });
    const placed = {
      ...store,
      accountKindPlaces: { "openai:default": { places: { embedding: "routable" } } },
    } as unknown as AuthProfileStore;
    const order = embeddingKindOrder({
      cfg: {},
      sources: allowed,
      blockOf: connected("openai", "google"),
      authStore: placed,
    });
    expect(order.candidates[0]?.key).toBe(openaiLead);
  });
});
