import { describe, expect, it } from "vitest";
import { sanitizeAndNormalizeEmbedding } from "./vectors.js";

const magnitude = (vec: number[]) => Math.sqrt(vec.reduce((sum, value) => sum + value * value, 0));

describe("an embedding vector, sanitized and normalized", () => {
  it("has a magnitude of about 1", () => {
    expect(magnitude(sanitizeAndNormalizeEmbedding([3, 4, 12]))).toBeCloseTo(1, 6);
  });

  it("leaves a zero vector as it is, without dividing by zero", () => {
    expect(sanitizeAndNormalizeEmbedding([0, 0, 0])).toEqual([0, 0, 0]);
  });

  it("reads a non-finite value as zero before normalizing", () => {
    const vec = sanitizeAndNormalizeEmbedding([Number.NaN, Number.POSITIVE_INFINITY, 3, 4]);
    expect(vec.slice(0, 2)).toEqual([0, 0]);
    expect(magnitude(vec)).toBeCloseTo(1, 6);
  });
});
