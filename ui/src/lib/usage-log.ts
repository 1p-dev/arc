/**
 * Normalise the `usage.log` response at the UI seam.
 *
 * This is the per-call record behind the spend figures: the aggregate ledger
 * answers "what has this key cost", and only this answers "what did it actually
 * send, and when". Kept beside `api-key-usage.ts` for the same reason -- the
 * payload is a contract with the runtime, and coercing it in one place keeps
 * every surface reading the same shape.
 *
 * Rows carry a prompt excerpt but never a completion: the runtime records
 * enough of the request to recognise a call and nothing of the answer.
 */

export type UsageLogOutcome = "ok" | "error" | "aborted";

export type UsageLogEvent = {
  id: number;
  ts: number;
  source: string;
  subjectId: string;
  sessionKey: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  durationMs: number | null;
  outcome: UsageLogOutcome;
  streaming: boolean;
  promptChars: number | null;
  promptMsgs: number | null;
  promptSha: string | null;
  preview: string | null;
};

export type UsageLogResult = {
  events: UsageLogEvent[];
  /** Rows matching the filter, so a surface can say how much more there is. */
  total: number;
  limit: number;
  skip: number;
};

function nonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function outcomeFrom(value: unknown): UsageLogOutcome {
  return value === "error" || value === "aborted" ? value : "ok";
}

export function normaliseUsageLog(payload: unknown): UsageLogResult {
  const p = (payload ?? {}) as Record<string, unknown>;
  const rawEvents = Array.isArray(p.events) ? p.events : [];
  const events = rawEvents
    .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
    .map((row) => {
      const inputTokens = nonNegativeNumber(row.inputTokens);
      const outputTokens = nonNegativeNumber(row.outputTokens);
      return {
        id: nonNegativeNumber(row.id),
        ts: nonNegativeNumber(row.ts),
        source: typeof row.source === "string" ? row.source : "",
        subjectId: typeof row.subjectId === "string" ? row.subjectId : "",
        sessionKey: nullableText(row.sessionKey),
        // A model id is always recorded, but a blank one must still render as a
        // row rather than a gap that reads as a broken record.
        model: typeof row.model === "string" && row.model.trim() ? row.model : "unknown",
        inputTokens,
        outputTokens,
        totalTokens:
          nonNegativeNumber(row.totalTokens) ||
          inputTokens +
            outputTokens +
            nonNegativeNumber(row.cacheReadTokens) +
            nonNegativeNumber(row.cacheWriteTokens),
        costUsd: nonNegativeNumber(row.costUsd),
        durationMs: nullableNumber(row.durationMs),
        outcome: outcomeFrom(row.outcome),
        streaming: row.streaming === true,
        promptChars: nullableNumber(row.promptChars),
        promptMsgs: nullableNumber(row.promptMsgs),
        promptSha: nullableText(row.promptSha),
        preview: nullableText(row.preview),
      };
    });
  return {
    events,
    total: nonNegativeNumber(p.total),
    limit: nonNegativeNumber(p.limit),
    skip: nonNegativeNumber(p.skip),
  };
}
