/** Pure vector helpers for the embeddings tool and meaning search. */

/** Cosine similarity of two vectors of one model; 0 for a zero or mismatched pair. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** The items' indexes, nearest the query first, each with its cosine similarity. */
export function rankBySimilarity(
  query: readonly number[],
  items: readonly (readonly number[])[],
): Array<{ index: number; score: number }> {
  return items
    .map((vector, index) => ({ index, score: cosineSimilarity(query, vector) }))
    .toSorted((a, b) => b.score - a.score);
}

/** Every pair of items at or above `minScore`, the most alike first. */
export function similarPairs(
  items: readonly (readonly number[])[],
  minScore: number,
): Array<{ a: number; b: number; score: number }> {
  const pairs: Array<{ a: number; b: number; score: number }> = [];
  for (let a = 0; a < items.length; a++) {
    for (let b = a + 1; b < items.length; b++) {
      const score = cosineSimilarity(items[a], items[b]);
      if (score >= minScore) {
        pairs.push({ a, b, score });
      }
    }
  }
  return pairs.toSorted((x, y) => y.score - x.score);
}
