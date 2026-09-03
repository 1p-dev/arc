/**
 * Normalise the `usage.apiKeys` response at the UI seam.
 *
 * This is per-key spend through the raw LLM endpoints: calls that go straight
 * to a model and create no session, so they appear in none of the session-based
 * usage figures. Kept beside the gateway-client-usage normaliser for the same
 * reason -- the payload is a contract with the runtime, and coercing it in one
 * place keeps every surface reading the same shape.
 */

export type ApiKeyUsageTotals = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
};

export type ApiKeyUsageEntry = {
  id: string;
  name: string;
  keyPrefix: string | null;
  revokedAt: number | null;
  /** Authenticated requests, which include calls that never completed. */
  useCount: number;
  totals: ApiKeyUsageTotals;
  byModel: Array<{ model: string } & ApiKeyUsageTotals>;
  byDay: Array<{ day: string } & ApiKeyUsageTotals>;
};

export type ApiKeyUsageResult = {
  startMs: number;
  endMs: number;
  keys: ApiKeyUsageEntry[];
};

export function emptyApiKeyUsageTotals(): ApiKeyUsageTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function totalsFrom(raw: unknown): ApiKeyUsageTotals {
  const t = (raw ?? {}) as Record<string, unknown>;
  return {
    calls: nonNegativeNumber(t.calls),
    inputTokens: nonNegativeNumber(t.inputTokens),
    outputTokens: nonNegativeNumber(t.outputTokens),
    cacheReadTokens: nonNegativeNumber(t.cacheReadTokens),
    cacheWriteTokens: nonNegativeNumber(t.cacheWriteTokens),
    totalTokens: nonNegativeNumber(t.totalTokens),
    costUsd: nonNegativeNumber(t.costUsd),
  };
}

export function normaliseApiKeyUsage(payload: unknown): ApiKeyUsageResult {
  const p = (payload ?? {}) as Record<string, unknown>;
  const rawKeys = Array.isArray(p.keys) ? p.keys : [];
  const keys = rawKeys
    .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    .map((k) => {
      const byModel = Array.isArray(k.byModel) ? k.byModel : [];
      const byDay = Array.isArray(k.byDay) ? k.byDay : [];
      return {
        id: typeof k.id === "string" ? k.id : "",
        // A key row can outlive the key itself; the runtime labels those, and an
        // unlabelled one must still be visible rather than becoming a blank row.
        name: typeof k.name === "string" && k.name.trim() ? k.name : "(unnamed key)",
        keyPrefix: typeof k.keyPrefix === "string" ? k.keyPrefix : null,
        revokedAt: typeof k.revokedAt === "number" ? k.revokedAt : null,
        useCount: nonNegativeNumber(k.useCount),
        totals: totalsFrom(k.totals),
        byModel: byModel
          .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
          .map((row) => ({
            model: typeof row.model === "string" ? row.model : "unknown",
            ...totalsFrom(row),
          })),
        byDay: byDay
          .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
          .map((row) => ({
            day: typeof row.day === "string" ? row.day : "",
            ...totalsFrom(row),
          })),
      };
    })
    .filter((entry) => entry.id !== "");
  return {
    startMs: nonNegativeNumber(p.startMs),
    endMs: nonNegativeNumber(p.endMs),
    keys,
  };
}
