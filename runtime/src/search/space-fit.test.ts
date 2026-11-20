import { afterEach, describe, expect, it, vi } from "vitest";
import type { KindEmbedderResult } from "../embeddings/kind-embedder.js";
import { MAX_SEARCH_SOURCES } from "./context-search-scope.js";
import { lexicalFit, orderByFit, type FitCandidate } from "./space-fit.js";
import { orderSpacesByFit, resetSpaceFitForTests, type SpaceFitDeps } from "./space-fit.runtime.js";

// Frank, 2026-11-20: with no source named, the spaces searched are those whose
// descriptions fit the query best, within the fan-out cap, never the first N
// by slug (on mai: 8 of about 70 by slug order, nothing relevant found).

function spaces(count: number, fits: Record<number, string> = {}): FitCandidate[] {
  return Array.from({ length: count }, (_, index) => ({
    sourceId: `fold:s${String(index).padStart(2, "0")}`,
    title: `s${index}`,
    description: fits[index] ?? "Garden notes: plants, soil and watering.",
  }));
}

const embedder = { ok: true, embedder: { modelKey: "test/model" } } as unknown as KindEmbedderResult;

afterEach(() => {
  resetSpaceFitForTests();
});

describe("choosing spaces by how well their descriptions fit", () => {
  it("asks no model and keeps the order when every space fits in the fan-out", async () => {
    const open = vi.fn();
    const candidates = spaces(MAX_SEARCH_SOURCES);
    const order = await orderSpacesByFit("pricing", candidates, {
      open,
      embedQuery: vi.fn(),
      embedDocuments: vi.fn(),
      now: () => 0,
    } as SpaceFitDeps);
    expect(order).toEqual(candidates.map((candidate) => candidate.sourceId));
    expect(open).not.toHaveBeenCalled();
  });

  it("puts the spaces whose descriptions mean the query first, by the embedding model", async () => {
    const candidates = spaces(20, { 17: "Pricing decisions and seat plans.", 19: "What customers pay." });
    const vectorOf = (text: string) => (/pric|pay/i.test(text) ? [1, 0] : [0, 1]);
    const deps: SpaceFitDeps = {
      open: async () => embedder,
      embedQuery: async () => [1, 0],
      embedDocuments: async (_result, texts) => texts.map(vectorOf),
      now: () => 0,
    };
    const order = await orderSpacesByFit("how do we charge", candidates, deps);
    expect(order.slice(0, 2).toSorted()).toEqual(["fold:s17", "fold:s19"]);
  });

  it("embeds each description once, then only the query", async () => {
    const candidates = spaces(12);
    const embedDocuments = vi.fn(async (_result: unknown, texts: string[]) => texts.map(() => [0, 1]));
    const deps: SpaceFitDeps = {
      open: async () => embedder,
      embedQuery: async () => [1, 0],
      embedDocuments,
      now: () => 0,
    };
    await orderSpacesByFit("a", candidates, deps);
    await orderSpacesByFit("b", candidates, deps);
    expect(embedDocuments).toHaveBeenCalledTimes(1);
  });

  it("falls back to shared words when no embedding model can serve", async () => {
    const candidates = spaces(12, { 11: "Pricing decisions for customers." });
    const deps: SpaceFitDeps = {
      open: async () => ({ ok: false, reason: "no model" }),
      embedQuery: vi.fn(),
      embedDocuments: vi.fn(),
      now: () => 0,
    };
    const order = await orderSpacesByFit("pricing decisions", candidates, deps);
    expect(order[0]).toBe("fold:s11");
  });
});

describe("the words fit", () => {
  it("counts the query's words a description holds, in any script that separates words", () => {
    const candidates: FitCandidate[] = [
      { sourceId: "a", title: "Gärten", description: "Notizen über Pflanzen." },
      { sourceId: "b", title: "Preise", description: "Entscheidungen über Preise und Kunden." },
    ];
    const scores = lexicalFit("preise kunden", candidates);
    expect(orderByFit(candidates, scores)).toEqual(["b", "a"]);
  });

  it("keeps registry order among equal fits", () => {
    const candidates = spaces(3);
    expect(orderByFit(candidates, [0, 0, 0])).toEqual(candidates.map((candidate) => candidate.sourceId));
  });
});
