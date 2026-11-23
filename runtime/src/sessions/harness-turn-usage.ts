/**
 * The usage of a coding harness's turn, for the chat's footer: what the turn's model calls added up to, read from the
 * endpoint's call log (`commands/acp-turn-endpoint-usage.ts`) and written on the turn's last reply row.
 *
 * It is a field of its own (`harnessTurnUsage`), not the row's `usage`. A row's `usage` is one model call's, as the
 * runtime reads it everywhere: the agent turn accounting that bills a session turn (`gateway/usage-db/session-turns.ts`),
 * the live session figures and the context a status line gives (the prompt of the last call), the session's cost
 * summaries. A harness turn's calls are already metered where they were made, under the session's endpoint key, and a
 * sum over several calls is no prompt's size, so every one of those readers keeps seeing the zero `usage` a harness row
 * has always had, and none counts the turn twice. Only the chat's footer reads this field, through the usage ledger
 * (`gateway/chat-history-index.ts`) and the chat (`ui/src/lib/message-converter.ts`).
 */

/** What a turn's endpoint calls added up to. */
export type HarnessTurnUsage = {
  /** Billed calls; a turn with none has no usage to show. */
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The call log keeps one cost total, not a cost by bucket. */
  costUsd: number;
};

/** The row's field that holds a turn's usage, which only the chat's footer reads. */
export const HARNESS_TURN_USAGE_FIELD = "harnessTurnUsage";

/**
 * The `usage` of a harness reply row: none, as it has always been. It says `calls: 0`, so the chat, which adds the rows
 * of one reply together and counts each as a model call, counts none for them; the turn's calls are its last row's
 * `harnessTurnUsage`.
 */
export const NO_HARNESS_ROW_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  calls: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

/** The field a turn's last reply row carries. */
export function harnessTurnUsageField(usage: HarnessTurnUsage): { [HARNESS_TURN_USAGE_FIELD]: HarnessTurnUsage } {
  return { [HARNESS_TURN_USAGE_FIELD]: { ...usage } };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The turn usage a stored message carries, or none. Read from a transcript file and sent to the browser, so every
 * number is checked and nothing else of the field is kept: a field that is not made of counts is no usage, whatever
 * else the message holds.
 */
export function readHarnessTurnUsage(message: Record<string, unknown>): HarnessTurnUsage | undefined {
  const raw = message[HARNESS_TURN_USAGE_FIELD];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const fields = raw as Record<string, unknown>;
  const calls = count(fields.calls);
  const input = count(fields.input);
  const output = count(fields.output);
  const cacheRead = count(fields.cacheRead);
  const cacheWrite = count(fields.cacheWrite);
  const costUsd = count(fields.costUsd);
  if (
    calls === undefined ||
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined ||
    costUsd === undefined
  ) {
    return undefined;
  }
  return {
    calls: Math.floor(calls),
    input: Math.floor(input),
    output: Math.floor(output),
    cacheRead: Math.floor(cacheRead),
    cacheWrite: Math.floor(cacheWrite),
    costUsd,
  };
}
