/** Which row may answer for a refused one: the catalogue's own rows, priced for this file. */
import { afterEach, describe, expect, it, vi } from "vitest";

const prices = vi.hoisted(() => ({ rows: [] as Array<{ id: string; cost?: Record<string, number> }> }));

vi.mock("../../catalog/curated-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../catalog/curated-models.js")>()),
  curatedRowsForProvider: () => prices.rows,
}));

import { kindAccountFacts } from "./kind-sources.js";

const priced = (id: string, price?: number) => ({
  id,
  ...(price === undefined ? {} : { cost: { input: price, output: price, cacheRead: price, cacheWrite: price } }),
});

describe("a row that may answer for one the provider refused", () => {
  afterEach(() => {
    prices.rows = [];
  });

  it("costs no more, and lists its price", () => {
    prices.rows = [priced("asked", 1), priced("same", 1), priced("dearer", 8), priced("zero", 0), priced("unlisted")];
    const { noDearer } = kindAccountFacts({ kind: "image-description" });
    const stands = (id: string, asked = "asked") => noDearer?.({ key: `openai/${id}` }, { key: `openai/${asked}` });
    expect(["same", "dearer", "zero", "unlisted"].map((id) => stands(id))).toEqual([true, false, false, false]);
    // On a plan every row lists 0.
    expect(stands("zero", "zero")).toBe(true);
  });

  it("is asked for images and PDFs alone", () => {
    expect(kindAccountFacts({ kind: "embedding" }).modelRefused).toBeUndefined();
    expect(kindAccountFacts({ kind: "pdf-reading" }).modelRefused).toBeTypeOf("function");
  });
});
