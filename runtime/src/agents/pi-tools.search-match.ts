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
 * thread. Anything the search awaits (the bridge's listing and reads, the
 * regex worker) runs through `within`, so the deadline ends the wait too.
 */
import { TimeoutError, withTimeout } from "../infra/timeout.js";

/** The longest line a matcher sees. The rest of a longer line is not searched. */
export const MAX_SEARCH_LINE_CHARS = 4096;

export type SearchBudget = {
  /** The caller's cancel, when it gave one. */
  readonly signal?: AbortSignal;
  /** Milliseconds left before the deadline: zero or less once it has passed. */
  remainingMs(): number;
  /** True once the deadline has passed or the caller has cancelled. */
  spent(): boolean;
  /**
   * Await `work` for no longer than the budget has left. Rejects with a
   * TimeoutError at the deadline, or the caller's reason on a cancel, even when
   * the work ignores the signal it is handed.
   */
  within<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T>;
};

/** A search's wall-clock budget, measured on `now` from the moment it is made. */
export function createSearchBudget(params: {
  timeoutMs: number;
  now: () => number;
  signal?: AbortSignal;
}): SearchBudget {
  const { now, signal } = params;
  const deadlineAt = now() + params.timeoutMs;
  // Set when `within`'s own deadline fires. Its timer runs on the monotonic
  // clock and `now` is another (Date.now by default), so the timer can fire
  // while `now` still reads a moment short of `deadlineAt`: measured at 1 in
  // 300 searches idle and 4 in 300 under CPU load. The budget was then not
  // spent, so a listing the deadline cut short read as a failed listing
  // (ok: false) and a read it cut short as a finished scan with no timedOut,
  // which is how the deadline tests went red on the NAS battery runners.
  let expired = false;
  const remainingMs = () => (expired ? 0 : deadlineAt - now());
  return {
    signal,
    remainingMs,
    spent: () => signal?.aborted === true || remainingMs() <= 0,
    within: async (work) => {
      let handed: AbortSignal | undefined;
      try {
        return await withTimeout(
          (deadline) => {
            handed = deadline;
            return work(deadline);
          },
          { timeoutMs: remainingMs(), signal, label: "sandbox_search" },
        );
      } catch (err) {
        if (handed?.aborted && TimeoutError.is(handed.reason)) {
          expired = true;
        }
        throw err;
      }
    },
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
