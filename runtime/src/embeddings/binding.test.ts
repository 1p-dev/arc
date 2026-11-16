import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { defaultEmbeddingModelFor, embeddingModelRow } from "./catalogue.js";

type Options = { provider: string; model: string; outputDimensionality?: number };
const made = vi.hoisted(() => ({
  requests: [] as Options[],
  /** What the provider access answers: a provider that embeds with this id and model, or none. */
  answer: undefined as undefined | { id: string; model: string } | "none",
  /** A setup fault (a model id the provider refuses). */
  throws: false,
}));

vi.mock("./provider.js", () => ({
  createEmbeddingProvider: async (options: Options) => {
    made.requests.push(options);
    if (made.throws) {
      throw new Error("the provider refused the model id");
    }
    if (made.answer === "none") {
      return {
        provider: null,
        requestedProvider: options.provider,
        unavailable: { reason: "not-connected", provider: options.provider },
        providerUnavailableReason: "not connected",
      };
    }
    const answer = made.answer ?? { id: options.provider, model: options.model };
    return {
      requestedProvider: options.provider,
      provider: { id: answer.id, model: answer.model, embedQuery: async () => [1], embedBatch: async () => [[1]] },
    };
  },
}));

const { loadEmbeddingProvider, sameEmbeddingModel } = await import("./binding.js");

const GEMINI_MODEL = defaultEmbeddingModelFor("gemini") ?? "";
const LENGTHS = embeddingModelRow("gemini", GEMINI_MODEL)?.dimensionOptions ?? [];

const load = (binding: Parameters<typeof loadEmbeddingProvider>[0]["binding"]) =>
  loadEmbeddingProvider({ cfg: {} as PlayerOneConfig, binding });

beforeEach(() => {
  made.requests = [];
  made.answer = undefined;
  made.throws = false;
});

describe("the provider of a vector index", () => {
  it("lets the embeddings list choose for an index that is not built", async () => {
    await load(null);
    expect(made.requests).toEqual([expect.objectContaining({ provider: "auto", model: "" })]);
  });

  it("is the index's own model for an index that is built", async () => {
    const result = await load({ provider: "openai", model: "text-embedding-3-small" });
    expect(made.requests).toEqual([expect.objectContaining({ provider: "openai", model: "text-embedding-3-small" })]);
    expect(result.provider?.model).toBe("text-embedding-3-small");
  });

  it("keeps the vector length the index was built with", async () => {
    expect(LENGTHS.length).toBeGreaterThan(1);
    const [built] = LENGTHS;
    await load({ provider: "gemini", model: GEMINI_MODEL, outputDimensionality: built });
    expect(made.requests.at(-1)?.outputDimensionality).toBe(built);
    // An index built before the length was recorded keeps the length of the vectors it holds.
    await load({ provider: "gemini", model: GEMINI_MODEL, vectorDims: built });
    expect(made.requests.at(-1)?.outputDimensionality).toBe(built);
    // And one that recorded nothing is re-created at the model's own length.
    await load({ provider: "gemini", model: GEMINI_MODEL });
    expect(made.requests.at(-1)?.outputDimensionality).toBeUndefined();
  });

  it("answers no provider, naming the cause, when the model the index is built on cannot serve", async () => {
    made.answer = "none";
    const result = await load({ provider: "openai", model: "text-embedding-3-small" });
    expect(made.requests).toHaveLength(1);
    expect(result.provider).toBeNull();
    expect(result.unavailable).toEqual({
      reason: "index-bound",
      provider: "openai",
      model: "text-embedding-3-small",
      cause: "not-connected",
    });
    expect(result.providerUnavailableReason).toContain("The index is built on text-embedding-3-small");
  });

  it("answers no provider when the provider in hand embeds with another model, as a catalogue id that moved on", async () => {
    made.answer = { id: "openai", model: "text-embedding-3-small-v2" };
    const result = await load({ provider: "openai", model: "text-embedding-3-small" });
    expect(result.provider).toBeNull();
    expect(result.unavailable).toMatchObject({ reason: "index-bound", cause: "model-changed" });
  });

  it("holds the index on a setup fault, instead of throwing or taking another model", async () => {
    made.throws = true;
    const result = await load({ provider: "gemini", model: GEMINI_MODEL });
    expect(result.provider).toBeNull();
    expect(result.providerUnavailableReason).toContain("the provider refused the model id");
    expect(made.requests).toHaveLength(1);
  });

  it("names the provider as the Accounts page does", async () => {
    made.answer = "none";
    const result = await load({ provider: "gemini", model: GEMINI_MODEL });
    expect(result.unavailable).toMatchObject({ provider: "google" });
  });
});

describe("the same embedding model", () => {
  it("matches across the adapter's and the catalogue's spelling of the provider, and only on the same model", () => {
    expect(sameEmbeddingModel({ provider: "gemini", model: "m" }, { provider: "google", model: "m" })).toBe(true);
    expect(sameEmbeddingModel({ provider: "openai", model: "a" }, { provider: "openai", model: "b" })).toBe(false);
    expect(sameEmbeddingModel({ provider: "openai", model: "a" }, { provider: "voyage", model: "a" })).toBe(false);
  });
});

// Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use. Searching an
// index runs by itself, so an index whose account bills and is not allowed for embeddings waits for the operator's OK.
describe("an index whose embedding account waits for the operator's OK", () => {
  const OPENAI_MODEL = defaultEmbeddingModelFor("openai") ?? "";
  const bound = { provider: "openai", model: OPENAI_MODEL };

  it("pauses searching by meaning: no provider, the needs-ok cause, nothing asked of the provider and nothing re-embedded", async () => {
    const result = await loadEmbeddingProvider({
      cfg: {} as PlayerOneConfig,
      binding: bound,
      account: { accountReason: () => "placed_not_routable", accountCanBill: () => true },
    });
    expect(result.provider).toBeNull();
    expect(result.unavailable).toMatchObject({ reason: "index-bound", model: OPENAI_MODEL, cause: "needs-ok" });
    expect(result.providerUnavailableReason).toContain("waits for your OK");
    expect(result.providerUnavailableReason).toContain("Keyword search keeps working");
    expect(made.requests).toEqual([]);
  });

  it("serves as before on a kept-out account that cannot bill, and once the account is allowed for embeddings", async () => {
    const free = await loadEmbeddingProvider({
      cfg: {} as PlayerOneConfig,
      binding: bound,
      account: { accountReason: () => "placed_not_routable", accountCanBill: () => false },
    });
    expect(free.provider).toMatchObject({ id: "openai", model: OPENAI_MODEL });
    const allowed = await loadEmbeddingProvider({
      cfg: {} as PlayerOneConfig,
      binding: bound,
      account: { accountReason: () => undefined, accountCanBill: () => true },
    });
    expect(allowed.provider).toMatchObject({ id: "openai", model: OPENAI_MODEL });
  });
});
