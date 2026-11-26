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

/**
 * A turn's usage as a harness that is not routed through Arc's endpoint reports it in its `session/prompt` answer
 * (`result.usage`), or none: Antigravity CLI alone, which runs on the person's own sign-in on its paired computer, so
 * the endpoint's call log never sees its calls (`acp/harness-client/turn.ts` reads it for that harness only). Seen on
 * agy 1.5.18: `{ inputTokens, outputTokens, thoughtTokens, cachedReadTokens, cachedWriteTokens, totalTokens }`, e.g.
 * `{ 10146, 33, 28, 0, 0, 10179 }`.
 *
 * Nothing is counted twice. The row has no field for thinking, and the report's own total says where its thoughts and
 * cache reads already are: in that sample the total is input plus output, so the 28 thought tokens are inside the 33
 * output ones, and are added to output only when the total counts them apart. Cache reads are taken out of the input
 * (Arc's input is the uncached prompt, as Gemini counts its cached tokens inside the prompt's) unless the total counts
 * them apart too. The report names no calls and no cost: the turn counts as one call, and the person's own sign-in
 * costs Arc nothing.
 */
export function harnessTurnUsageFromPromptResult(raw: unknown): HarnessTurnUsage | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const fields = raw as Record<string, unknown>;
  const reportedInput = count(fields.inputTokens);
  const reportedOutput = count(fields.outputTokens);
  if (reportedInput === undefined && reportedOutput === undefined) {
    return undefined;
  }
  const input = Math.floor(reportedInput ?? 0);
  const output = Math.floor(reportedOutput ?? 0);
  const thoughts = Math.floor(count(fields.thoughtTokens) ?? 0);
  const cacheRead = Math.floor(count(fields.cachedReadTokens) ?? 0);
  const cacheWrite = Math.floor(count(fields.cachedWriteTokens) ?? 0);
  const total = count(fields.totalTokens);
  const thoughtsApart = thoughts > 0 && total !== undefined && total === input + output + thoughts;
  const outputAll = output + (thoughtsApart ? thoughts : 0);
  const cacheApart =
    cacheRead + cacheWrite > 0 && total !== undefined && total === input + outputAll + cacheRead + cacheWrite;
  const uncachedInput = cacheApart ? input : Math.max(0, input - cacheRead);
  if (uncachedInput + outputAll + cacheRead + cacheWrite === 0) {
    return undefined;
  }
  return { calls: 1, input: uncachedInput, output: outputAll, cacheRead, cacheWrite, costUsd: 0 };
}
