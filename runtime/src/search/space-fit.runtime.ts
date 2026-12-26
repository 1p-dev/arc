/**
 * The order an operator search asks memory spaces in when it names none:
 * by meaning, on the instance's embedding model, else by shared words
 * (`space-fit.ts`). Only when there are more spaces than the fan-out takes;
 * otherwise every one is searched and nothing is ranked or embedded.
 *
 * Each description's vector is kept, by model and text, so a search embeds
 * only its query once the spaces have been seen. The whole ranking has a
 * short deadline; past it, or when no embedding model can serve, the words
 * decide, and one line says so (`evt=memory-search-fit`).
 */

import { createHash } from "node:crypto";
import { loadConfig } from "../config/config.js";
import { embeddingAccountsStamp } from "../embeddings/accounts-stamp.js";
import {
  embedDocuments,
  embedQueryText,
  openKindEmbedder,
  type KindEmbedderResult,
} from "../embeddings/kind-embedder.runtime.js";
import { cosineSimilarity } from "../embeddings/vector-math.js";
import { withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { MAX_SEARCH_SOURCES } from "./context-search-scope.js";
import { fitText, lexicalFit, orderByFit, type FitCandidate } from "./space-fit.js";

const log = createSubsystemLogger("memory-search");

/** The longest the ranking is waited for before the words decide. */
export const FIT_DEADLINE_MS = 2_500;

/** The longest an opened embedder is reused, while no account, provider or list changes. */
const OPENED_REUSE_MS = 30_000;

/** Description vectors kept, by model and text; the oldest go first past the cap. */
const VECTOR_CACHE_MAX = 2_000;

export type SpaceFitDeps = {
  open: () => Promise<KindEmbedderResult>;
  embedQuery: (result: Extract<KindEmbedderResult, { ok: true }>, text: string) => Promise<number[]>;
  embedDocuments: (result: Extract<KindEmbedderResult, { ok: true }>, texts: string[]) => Promise<number[][]>;
  now: () => number;
  /** What an opened embedder was judged by; undefined: reuse none (accounts-stamp.ts). */
  accountsStamp: () => string | undefined;
};

let opened: { at: number; stamp?: string; result: KindEmbedderResult } | null = null;
const vectors = new Map<string, number[]>();

const productionDeps: SpaceFitDeps = {
  open: async () => openKindEmbedder({ cfg: loadConfig(), binding: null }),
  embedQuery: (result, text) => embedQueryText(result.embedder.provider, text),
  embedDocuments: (result, texts) => embedDocuments(result.embedder.provider, texts),
  now: Date.now,
  accountsStamp: () => embeddingAccountsStamp(),
};

function vectorKey(model: string, text: string): string {
  return `${model}\u0000${createHash("sha256").update(text).digest("hex")}`;
}

async function meaningScores(
  query: string,
  candidates: readonly FitCandidate[],
  deps: SpaceFitDeps,
): Promise<number[]> {
  const now = deps.now();
  const stamp = deps.accountsStamp();
  if (!opened || stamp === undefined || opened.stamp !== stamp || now - opened.at > OPENED_REUSE_MS) {
    opened = { at: now, stamp, result: await deps.open() };
  }
  const result = opened.result;
  if (!result.ok) {
    throw new Error("no embedding model can serve");
  }
  const model = result.embedder.modelKey;
  const texts = candidates.map(fitText);
  const missing = [...new Set(texts.filter((text) => !vectors.has(vectorKey(model, text))))];
  const [queryVector, made] = await Promise.all([
    deps.embedQuery(result, query),
    missing.length > 0 ? deps.embedDocuments(result, missing) : Promise.resolve([]),
  ]);
  missing.forEach((text, index) => vectors.set(vectorKey(model, text), made[index]));
  while (vectors.size > VECTOR_CACHE_MAX) {
    vectors.delete(vectors.keys().next().value as string);
  }
  return texts.map((text) => cosineSimilarity(queryVector, vectors.get(vectorKey(model, text)) ?? []));
}

/**
 * The candidates' source ids in the order to search them. Fewer than the
 * fan-out takes: as they are. More: best fit to the query first.
 */
export async function orderSpacesByFit(
  query: string,
  candidates: readonly FitCandidate[],
  deps: SpaceFitDeps = productionDeps,
): Promise<string[]> {
  if (candidates.length <= MAX_SEARCH_SOURCES || !query.trim()) {
    return candidates.map((candidate) => candidate.sourceId);
  }
  try {
    const scores = await withTimeout(() => meaningScores(query, candidates, deps), {
      timeoutMs: FIT_DEADLINE_MS,
      label: "choosing memory spaces by their descriptions",
    });
    log.debug(`evt=memory-search-fit method=meaning spaces=${candidates.length} queryLen=${query.length}`);
    return orderByFit(candidates, scores);
  } catch (error) {
    log.info(
      `evt=memory-search-fit method=words spaces=${candidates.length} queryLen=${query.length} reason=${error instanceof Error ? error.name : "failed"}`,
    );
    return orderByFit(candidates, lexicalFit(query, candidates));
  }
}

/** For tests: forget the opened embedder and the kept vectors. */
export function resetSpaceFitForTests(): void {
  opened = null;
  vectors.clear();
}
