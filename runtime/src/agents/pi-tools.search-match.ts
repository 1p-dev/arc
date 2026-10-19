/**
 * How `sandbox_search` matches text, and the budget every match runs under.
 *
 * The tool hands a matcher one file at a time as a list of texts, the file's
 * name first and then its lines, and gets back the indices that matched. Two
 * matchers share that shape: the literal one below, which jailed agents and
 * every chat another party drives get, and the regex one in
 * `pi-tools.search-regex.ts`, which only an unjailed agent's own chats get.
 *
 * The budget is checked between LINES, not only between files: a file can
 * hold half a megabyte of text, and a check between files lets one file run
 * for as long as its lines take. The clock is read directly rather than
 * through a timer, because no timer can fire while this loop holds the
 * thread.
 */

/** The longest line a matcher sees. The rest of a longer line is not searched. */
export const MAX_SEARCH_LINE_CHARS = 4096;

export type SearchBudget = {
  /** The caller's cancel, when it gave one. */
  readonly signal?: AbortSignal;
  /** Milliseconds left before the deadline: zero or less once it has passed. */
  remainingMs(): number;
  /** True once the deadline has passed or the caller has cancelled. */
  spent(): boolean;
};

/** A search's wall-clock budget, measured on `now` from the moment it is made. */
export function createSearchBudget(params: {
  timeoutMs: number;
  now: () => number;
  signal?: AbortSignal;
}): SearchBudget {
  const { now, signal } = params;
  const deadlineAt = now() + params.timeoutMs;
  const remainingMs = () => deadlineAt - now();
  return {
    signal,
    remainingMs,
    spent: () => signal?.aborted === true || remainingMs() <= 0,
  };
}

export type SearchMatchOutcome = {
  /** Indices into the texts the matcher was given, ascending. */
  indices: number[];
  /** True when the budget ran out before every text was matched. */
  stopped: boolean;
};

export type SearchLineMatcher = {
  /** Match `texts` in order, stopping after `maxHits` matches or when the budget runs out. */
  match(texts: readonly string[], maxHits: number): Promise<SearchMatchOutcome>;
  /** Release whatever the matcher holds. Safe to call twice. */
  close(): Promise<void>;
};

/** The part of `line` a matcher sees, and whether anything was cut off. */
export function clipSearchLine(line: string): { text: string; clipped: boolean } {
  if (line.length <= MAX_SEARCH_LINE_CHARS) {
    return { text: line, clipped: false };
  }
  return { text: line.slice(0, MAX_SEARCH_LINE_CHARS), clipped: true };
}

/**
 * Case-insensitive substring matching on this thread. Its cost is linear in
 * the text it reads, so a line costs at most a clipped line's scan.
 */
export function createLiteralLineMatcher(query: string, budget: SearchBudget): SearchLineMatcher {
  const needle = query.toLowerCase();
  return {
    match: async (texts, maxHits) => {
      const indices: number[] = [];
      for (let i = 0; i < texts.length && indices.length < maxHits; i += 1) {
        if (budget.spent()) {
          return { indices, stopped: true };
        }
        if ((texts[i] ?? "").toLowerCase().includes(needle)) {
          indices.push(i);
        }
      }
      return { indices, stopped: false };
    },
    close: async () => {},
  };
}
