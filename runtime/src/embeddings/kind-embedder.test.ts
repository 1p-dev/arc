import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { EmbeddingBinding } from "./binding.js";
import { EMBED_REQUEST_BATCH, embedDocuments, MAX_EMBED_TEXT_CHARS, openKindEmbedder } from "./kind-embedder.js";
import { embeddingModelKey } from "./model-key.js";
import type { EmbeddingProvider, EmbeddingProviderResult } from "./provider.js";
import { rankBySimilarity, similarPairs } from "./vector-math.js";

function provider(overrides: Partial<EmbeddingProvider> = {}): EmbeddingProvider {
  return {
    id: "openai",
    model: "text-embedding-3-small",
    maxInputTokens: 8192,
    embedQuery: async () => [1, 0],
    embedBatch: async (texts) => texts.map(() => [1, 0]),
    ...overrides,
  };
}

function opener(answer: EmbeddingProviderResult) {
  const asked: Array<EmbeddingBinding | null> = [];
  return {
    asked,
    deps: {
      load: async (params: { binding: EmbeddingBinding | null }) => {
        asked.push(params.binding);
        return answer;
      },
    },
  };
}

const cfg = {} as PlayerOneConfig;

describe("the kind embedder", () => {
  it("lets the embeddings list choose when nothing is bound, and records what it chose", async () => {
    const { asked, deps } = opener({ provider: provider(), requestedProvider: "auto" });
    const result = await openKindEmbedder({ cfg, binding: null, agentDir: "/agent" }, deps);
    expect(asked).toEqual([null]);
    expect(result).toMatchObject({
      ok: true,
      embedder: {
        binding: { provider: "openai", model: "text-embedding-3-small" },
        modelKey: "openai/text-embedding-3-small",
        providerName: "openai",
      },
    });
  });

  it("keeps a bound vector length in the key, and names Google as the Accounts page does", async () => {
    const binding = {
      provider: "gemini",
      model: "gemini-embedding-001",
      outputDimensionality: 768,
    };
    const { deps } = opener({
      provider: provider({ id: "gemini", model: "gemini-embedding-001" }),
      requestedProvider: "gemini",
    });
    const result = await openKindEmbedder({ cfg, binding, agentDir: "/agent" }, deps);
    expect(result).toMatchObject({
      ok: true,
      embedder: { modelKey: "gemini/gemini-embedding-001@768", providerName: "google", binding },
    });
  });

  it("answers with the seam's reason when no model can serve", async () => {
    const { deps } = opener({
      provider: null,
      requestedProvider: "auto",
      unavailable: { reason: "no-provider" },
      providerUnavailableReason: "No embedding provider is connected. Connect one on the Accounts page.",
    });
    const result = await openKindEmbedder({ cfg, binding: null, agentDir: "/agent" }, deps);
    expect(result).toEqual({
      ok: false,
      reason: "No embedding provider is connected. Connect one on the Accounts page.",
      unavailable: { reason: "no-provider" },
    });
  });

  it("embeds in requests of a bounded size, in order, each text cut to what the model reads", async () => {
    const sizes: number[] = [];
    const lengths: number[] = [];
    const short = provider({
      maxInputTokens: 2048,
      embedBatch: async (texts) => {
        sizes.push(texts.length);
        lengths.push(...texts.map((text) => text.length));
        return texts.map((text) => [Number(text.slice(0, 3)) || 0, 1]);
      },
    });
    const texts = Array.from(
      { length: EMBED_REQUEST_BATCH + 5 },
      (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(9_000)}`,
    );
    const vectors = await embedDocuments(short, texts);
    expect(sizes).toEqual([EMBED_REQUEST_BATCH, 5]);
    expect(Math.max(...lengths)).toBe(Math.min(MAX_EMBED_TEXT_CHARS, 2048 * 3));
    expect(vectors.map((vector) => vector[0])).toEqual(texts.map((_, i) => i));
  });

  it("refuses an answer with the wrong number of vectors rather than pair a vector with another text", async () => {
    const lossy = provider({ embedBatch: async (texts) => texts.slice(1).map(() => [1, 0]) });
    await expect(embedDocuments(lossy, ["a", "b"])).rejects.toThrow(/1 vectors for 2 texts/);
  });

  it("writes a binding's key with its length only when one was asked for", () => {
    expect(embeddingModelKey({ provider: "voyage", model: "voyage-3.5" })).toBe("voyage/voyage-3.5");
    expect(embeddingModelKey({ provider: "gemini", model: "m", outputDimensionality: 1536 })).toBe("gemini/m@1536");
  });
});

describe("vector math", () => {
  it("ranks by cosine and lists pairs at or above the floor", () => {
    expect(
      rankBySimilarity(
        [1, 0],
        [
          [0, 1],
          [1, 0],
          [1, 1],
        ],
      ).map((row) => row.index),
    ).toEqual([1, 2, 0]);
    expect(
      similarPairs(
        [
          [1, 0],
          [1, 0.01],
          [0, 1],
        ],
        0.99,
      ),
    ).toEqual([{ a: 0, b: 1, score: expect.closeTo(1, 3) }]);
    // A zero vector or vectors of two lengths are never alike.
    expect(
      rankBySimilarity(
        [1, 0],
        [
          [0, 0],
          [1, 0, 0],
        ],
      ).map((row) => row.score),
    ).toEqual([0, 0]);
  });
});
