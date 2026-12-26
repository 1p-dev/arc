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
      accountsStamp: () => "same",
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
      accountsStamp: () => "same",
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
      accountsStamp: () => "same",
    };
    await orderSpacesByFit("a", candidates, deps);
    await orderSpacesByFit("b", candidates, deps);
    expect(embedDocuments).toHaveBeenCalledTimes(1);
  });

  it("opens the model again once an account, a provider or a list has changed", async () => {
    let stamp: string | undefined = "a";
    const open = vi.fn(async () => embedder);
    const deps: SpaceFitDeps = {
      open,
      embedQuery: async () => [1, 0],
      embedDocuments: async (_result, texts) => texts.map(() => [0, 1]),
      now: () => 0,
      accountsStamp: () => stamp,
    };
    const candidates = spaces(12);
    await orderSpacesByFit("a", candidates, deps);
    await orderSpacesByFit("b", candidates, deps);
    expect(open).toHaveBeenCalledTimes(1);
    stamp = "b";
    await orderSpacesByFit("c", candidates, deps);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("falls back to shared words when no embedding model can serve", async () => {
    const candidates = spaces(12, { 11: "Pricing decisions for customers." });
    const deps: SpaceFitDeps = {
      open: async () => ({ ok: false, reason: "no model" }),
      embedQuery: vi.fn(),
      embedDocuments: vi.fn(),
      now: () => 0,
      accountsStamp: () => "same",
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

// Frank, 2026-11-20: with no source named, the instance's own spaces rank
// above connected ones of equal fit, so a connected space's description padded
// with common words cannot push them out of the fan-out.
describe("the instance's own spaces among equal fits", () => {
  function padded(count: number): FitCandidate[] {
    return Array.from({ length: count }, (_, index) => ({
      sourceId: `fold:remote${index}`,
      title: `remote ${index}`,
      description: "What how and the for is of: notes about what, how and why, for the team.",
    }));
  }
  const own: FitCandidate = {
    sourceId: "fold:launches",
    title: "Launches",
    description: "Launch plans and dates.",
    own: true,
  };

  it("puts an own space before connected ones that fit a little better, in the same tenth", () => {
    const candidates = [...padded(11), own];
    const scores = [...candidates.slice(0, 11).map(() => 0.58), 0.52];
    expect(orderByFit(candidates, scores)[0]).toBe("fold:launches");
  });

  it("still puts a connected space first when it fits a tenth better", () => {
    const candidates = [{ ...own }, ...padded(1)];
    expect(orderByFit(candidates, [0.52, 0.75])).toEqual(["fold:remote0", "fold:launches"]);
  });

  it("keeps an own space in the fan-out against more padded connected spaces than it holds", async () => {
    const candidates = [...padded(MAX_SEARCH_SOURCES + 4), own];
    const at = (cosine: number) => [cosine, Math.sqrt(1 - cosine * cosine)];
    const deps: SpaceFitDeps = {
      open: async () => embedder,
      embedQuery: async () => [1, 0],
      embedDocuments: async (_result, texts) =>
        texts.map((text) => (text.startsWith("Launches") ? at(0.52) : at(0.58))),
      now: () => 0,
      accountsStamp: () => "same",
    };
    const order = await orderSpacesByFit("when is the launch", candidates, deps);
    expect(order.slice(0, MAX_SEARCH_SOURCES)).toContain("fold:launches");
  });
});
