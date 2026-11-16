import { postSearchIndexer } from "../search-indexer.js";

/**
 * The gateway's half of the indexer's vector store
 * (`services/search-indexer/src/vector-routes.ts`). The indexer never embeds
 * and holds no provider key: it hands out the chat units still to embed on a
 * model, stores the vectors the gateway sends back, and counts. Each call is
 * null when no indexer is configured.
 */

/** A unit to embed; `textKey` goes back with its vector, so a unit that changed meanwhile stays pending. */
export type VectorUnit = { docId: string; type: string; text: string; textKey?: string };

export type IndexerVectors = {
  pending: (model: string, limit: number) => Promise<{ units: VectorUnit[]; swept: number } | null>;
  upsert: (
    model: string,
    items: Array<{ docId: string; vector: number[]; textKey?: string }>,
  ) => Promise<{ stored: number } | null>;
  /** `lastEmbeddedAt` is when the indexer stored its newest vector on `model` (ISO); absent while it holds none. */
  status: (model: string) => Promise<{ units: number; embedded: number; lastEmbeddedAt?: string } | null>;
};

type Answer = Record<string, unknown> | null;

const STATUS_TIMEOUT_MS = 5_000;

function units(answer: Answer): VectorUnit[] {
  const raw = Array.isArray(answer?.units) ? (answer.units as unknown[]) : [];
  return raw.flatMap((unit) => {
    const row = unit as Record<string, unknown>;
    return typeof row?.docId === "string" && typeof row.text === "string" && row.text.trim()
      ? [
          {
            docId: row.docId,
            type: typeof row.type === "string" ? row.type : "",
            text: row.text,
            ...(typeof row.textKey === "string" ? { textKey: row.textKey } : {}),
          },
        ]
      : [];
  });
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export const indexerVectors: IndexerVectors = {
  pending: async (model, limit) => {
    const answer = await postSearchIndexer<Answer>("/vectors/pending", { model, limit });
    return answer ? { units: units(answer), swept: count(answer.swept) } : null;
  },
  upsert: async (model, items) => {
    const answer = await postSearchIndexer<Answer>("/vectors/upsert", { model, items });
    return answer ? { stored: count(answer.stored) } : null;
  },
  status: async (model) => {
    const answer = await postSearchIndexer<Answer>("/vectors/status", { model }, { timeoutMs: STATUS_TIMEOUT_MS });
    if (!answer) {
      return null;
    }
    const last = typeof answer.lastEmbeddedAt === "string" ? answer.lastEmbeddedAt : "";
    return {
      units: count(answer.units),
      embedded: count(answer.embedded),
      ...(Number.isNaN(Date.parse(last)) ? {} : { lastEmbeddedAt: new Date(last).toISOString() }),
    };
  },
};
