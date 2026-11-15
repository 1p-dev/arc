import { bm25RankToScore, mergeHybridResults } from "../hybrid.js";

/**
 * The chat strand's two lists made one: the keyword hits and the meaning hits
 * the indexer found inside the same filter, merged by document with weighted
 * scores and then a diversity pass (hybrid.ts and mmr.ts, lifted from the old
 * per-agent index for this). The strand's usual grouping by chat runs after.
 *
 * A keyword hit's score is its bm25 rank made 0 to 1; a meaning hit's is its
 * cosine. The two weigh the same, so a strong keyword match and a strong
 * meaning match sit side by side, and a document both found rises above
 * either. A document only meaning found is returned in `byMeaning`, so the
 * strand marks it, and the ranker and the agent know it matched by meaning.
 */

type Hit = Record<string, unknown>;

/**
 * A meaning hit well below the best one is left out: the nearest units come back
 * however unrelated, and cosines run higher on some models than others, so the
 * cut is relative to the best rather than a number for every model.
 */
export const MEANING_RELATIVE_FLOOR = 0.8;
export const MEANING_WEIGHT = 0.5;
export const KEYWORD_WEIGHT = 0.5;
const MMR_LAMBDA = 0.7;

const idOf = (hit: Hit): string | undefined => (typeof hit.id === "string" && hit.id ? hit.id : undefined);

const snippetOf = (hit: Hit): string => {
  const formatted = hit._formatted as Record<string, unknown> | undefined;
  const body = formatted?.body ?? hit.body ?? hit.title;
  return typeof body === "string" ? body : "";
};

export function mergeKeywordAndMeaningHits(
  keywordHits: Hit[],
  meaningHits: Hit[],
): { hits: Hit[]; byMeaning: Set<string> } {
  if (meaningHits.length === 0) {
    return { hits: keywordHits, byMeaning: new Set() };
  }
  const byId = new Map<string, Hit>();
  const keyword: Parameters<typeof mergeHybridResults>[0]["keyword"] = [];
  keywordHits.forEach((hit, index) => {
    // A row without an id (never from today's indexer) keeps its place under one of its own.
    const id = idOf(hit) ?? `#keyword-${index}`;
    if (byId.has(id)) {
      return;
    }
    byId.set(id, hit);
    // An index has no bm25 rank only when nothing was matched by words; its order is then its rank.
    const rank = typeof hit.score === "number" ? hit.score : undefined;
    const textScore = rank === undefined ? 1 / (2 + index) : bm25RankToScore(rank);
    keyword.push({ id, path: id, startLine: 0, endLine: 0, source: "keyword", snippet: snippetOf(hit), textScore });
  });
  const keywordIds = new Set(byId.keys());
  const scores = meaningHits.map((hit) => (typeof hit.vector_score === "number" ? hit.vector_score : -Infinity));
  const floor = Math.max(...scores) * MEANING_RELATIVE_FLOOR;
  const vector: Parameters<typeof mergeHybridResults>[0]["vector"] = [];
  for (const hit of meaningHits) {
    const id = idOf(hit);
    const score = typeof hit.vector_score === "number" ? hit.vector_score : undefined;
    if (!id || score === undefined || score < floor || vector.some((row) => row.id === id)) {
      continue;
    }
    if (!byId.has(id)) {
      byId.set(id, hit);
    }
    vector.push({
      id,
      path: id,
      startLine: 0,
      endLine: 0,
      source: "meaning",
      snippet: snippetOf(hit),
      vectorScore: Math.max(0, score),
    });
  }
  const merged = mergeHybridResults({
    vector,
    keyword,
    vectorWeight: MEANING_WEIGHT,
    textWeight: KEYWORD_WEIGHT,
    mmr: { enabled: true, lambda: MMR_LAMBDA },
  });
  const hits = merged.flatMap((row) => {
    const hit = byId.get(row.path);
    return hit ? [hit] : [];
  });
  const byMeaning = new Set(vector.map((row) => row.id).filter((id) => !keywordIds.has(id)));
  return { hits, byMeaning };
}
