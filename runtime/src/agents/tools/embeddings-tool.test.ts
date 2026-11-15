import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { KindEmbedder } from "../../embeddings/kind-embedder.js";
import {
  createEmbeddingsTool,
  type EmbeddingsToolDeps,
  MAX_EMBEDDINGS_ITEMS,
  productionEmbeddingsToolDeps,
} from "./embeddings-tool.js";

// Each text's vector is chosen by the test: a word in the text picks a direction, so "near" texts point alike.
const DIRECTIONS: Record<string, number[]> = {
  cat: [1, 0, 0],
  kitten: [0.95, 0.31, 0],
  car: [0, 0, 1],
};
const vectorOf = (text: string): number[] =>
  Object.entries(DIRECTIONS).find(([word]) => text.toLowerCase().includes(word))?.[1] ?? [0, 1, 0];

const EMBEDDER: KindEmbedder = {
  provider: { id: "openai", model: "text-embedding-3-small", embedQuery: async () => [], embedBatch: async () => [] },
  binding: { provider: "openai", model: "text-embedding-3-small" },
  modelKey: "openai/text-embedding-3-small",
  providerName: "openai",
  account: "API",
};

function deps(overrides: Partial<EmbeddingsToolDeps> = {}) {
  const sent: string[][] = [];
  const written: Array<{ root: string; path: string; body: string }> = [];
  const all: EmbeddingsToolDeps = {
    open: async () => ({ ok: true, embedder: EMBEDDER }),
    embedDocuments: async (_embedder, texts) => {
      sent.push(texts);
      return texts.map(vectorOf);
    },
    embedQuery: async (_embedder, text) => vectorOf(text),
    writeVectors: async (root, path, body) => {
      written.push({ root, path, body });
    },
    now: () => new Date("2026-11-15T10:20:30Z"),
    ...overrides,
  };
  return { all, sent, written };
}

async function call(args: Record<string, unknown>, d = deps(), workspaceDir: string | undefined = "/ws/agent") {
  const tool = createEmbeddingsTool({ config: {}, workspaceDir }, d.all);
  const result = await tool.execute("call-1", args, new AbortController().signal, undefined as never);
  return result.details as Record<string, unknown>;
}

describe("the embeddings tool", () => {
  it("ranks items by meaning and names the model, its provider and the account that billed it", async () => {
    const details = await call({ action: "similar", query: "a cat", items: ["my car", "a kitten", "the cat sat"] });
    expect(details).toMatchObject({
      status: "ok",
      model: "text-embedding-3-small",
      provider: "openai",
      account: "API",
    });
    const ranked = details.ranked as Array<{ index: number; score: number; text: string }>;
    expect(ranked.map((row) => row.index)).toEqual([2, 1, 0]);
    expect(ranked[0]).toMatchObject({ score: 1, text: "the cat sat" });
  });

  it("finds the pairs above the floor, the most alike first", async () => {
    const details = await call({ action: "pairs", items: ["cat", "car", "kitten", "my cat"], floor: 0.9 });
    expect(details.floor).toBe(0.9);
    expect(details.pairs).toEqual([
      { a: 0, b: 3, score: 1 },
      { a: 0, b: 2, score: 0.9507 },
      { a: 2, b: 3, score: 0.9507 },
    ]);
  });

  it("answers small vectors inline and writes large ones to a file it names in the workspace", async () => {
    const small = await call({ action: "embed", items: ["cat", "car"] });
    expect(small).toMatchObject({ dimensions: 3, count: 2, vectors: [DIRECTIONS.cat, DIRECTIONS.car] });

    const d = deps({
      embedDocuments: async (_e, texts) => texts.map(() => Array.from({ length: 1536 }, () => 0.123456789)),
    });
    const large = await call({ action: "embed", items: ["one", "two"] }, d);
    expect(large).toMatchObject({ dimensions: 1536, count: 2 });
    expect(large).not.toHaveProperty("vectors");
    expect(d.written).toHaveLength(1);
    expect(d.written[0].root).toBe("/ws/agent");
    expect(d.written[0].path).toBe(large.file);
    expect(d.written[0].path).toMatch(/^embeddings\/embeddings-20261115T102030-[0-9a-f]{6}\.json$/);
    const stored = JSON.parse(d.written[0].body) as { model: string; vectors: number[][] };
    expect(stored.model).toBe("text-embedding-3-small");
    expect(stored.vectors[1][0]).toBe(0.123457);
  });

  it("sends nothing and says where to fix it when no embedding model can serve", async () => {
    const d = deps({ open: async () => ({ ok: false, reason: "No embedding provider is connected. Connect one." }) });
    const details = await call({ action: "pairs", items: ["a", "b"] }, d);
    expect(details).toMatchObject({ status: "error", error: "No embedding provider is connected. Connect one." });
    expect(d.sent).toEqual([]);
  });

  it("strikes a key out of the provider's failure", async () => {
    const planted = ["sk", "abcdef0123456789abcdef"].join("-");
    const d = deps({
      embedDocuments: async () => {
        throw new Error(`openai embeddings failed: 401 https://api.openai.com/v1/embeddings?key=${planted}`);
      },
    });
    const details = await call({ action: "embed", items: ["a"] }, d);
    expect(details.status).toBe("error");
    expect(String(details.error)).not.toContain(planted);
  });

  it("takes no path from the caller and refuses what is not its own", async () => {
    await expect(call({ action: "embed", items: ["a"], path: "../../etc/passwd" })).resolves.toMatchObject({
      status: "ok",
    });
    await expect(call({ action: "pairs", items: ["a"], query: "q" })).rejects.toThrow(/similar only/);
    await expect(call({ action: "similar", items: ["a"] })).rejects.toThrow(/needs query/);
    await expect(call({ action: "similar", items: ["a"], query: "q", floor: 0.5 })).rejects.toThrow(/pairs only/);
    await expect(call({ action: "pairs", items: ["a", ""] })).rejects.toThrow(/items\[1\]/);
    const tooMany = Array.from({ length: MAX_EMBEDDINGS_ITEMS + 1 }, (_, i) => `t${i}`);
    await expect(call({ action: "embed", items: tooMany })).rejects.toThrow(/at most 256/);
  });

  it("cuts each text at 8,000 characters before it is sent", async () => {
    const d = deps();
    await call({ action: "embed", items: ["x".repeat(9_000)] }, d);
    expect(d.sent[0][0]).toHaveLength(8_000);
  });

  it("is called embeddings and says it costs a little and searches nothing", () => {
    const tool = createEmbeddingsTool({}, deps().all);
    expect(tool.name).toBe("embeddings");
    expect(tool.description).toContain("costs a little");
    expect(tool.description).toContain("context_search");
  });
});

describe("the embeddings tool's file", () => {
  it("is never written through a link out of the workspace", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "embeddings-tool-"));
    const workspace = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(workspace, "embeddings"));
    try {
      const { all } = deps({
        // Long enough to go to a file, not inline.
        embedDocuments: async (_e, texts) => texts.map(() => Array.from({ length: 1536 }, () => 0.123456)),
      });
      // The production writer: only the model is the test's.
      const { writeVectors: _test, ...model } = all;
      const tool = createEmbeddingsTool(
        { config: {}, workspaceDir: workspace },
        { ...model, writeVectors: productionEmbeddingsToolDeps.writeVectors },
      );
      const result = await tool.execute(
        "call-1",
        { action: "embed", items: ["a", "b"] },
        new AbortController().signal,
        undefined as never,
      );
      const details = result.details as Record<string, unknown>;
      // Read together, so a failure shows where the file went and what the tool said.
      expect({ outside: fs.readdirSync(outside), status: details.status, details }).toMatchObject({
        outside: [],
        status: "error",
      });
      expect(String(details.error)).toContain("could not be written");
      expect(fs.readdirSync(workspace)).toEqual(["embeddings"]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
