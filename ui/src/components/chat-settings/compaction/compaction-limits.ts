/**
 * The ranges the writer accepts and the values a setting starts from when the
 * person switches its form. They are copies of
 * `runtime/src/config/compaction-settings.ts` (the UI cannot import runtime
 * code), pinned by `ui/src/test/chat-settings-compaction-limits.test.ts`, which
 * fails when either side moves.
 */
export type WholeRange = { readonly min: number; readonly max: number };

export const TRIGGER_PERCENT_RANGE: WholeRange = { min: 1, max: 100 };
export const SUMMARY_PERCENT_RANGE: WholeRange = { min: 1, max: 50 };
export const SUMMARY_TOKENS_RANGE: WholeRange = { min: 1, max: 1_000_000 };
export const IDLE_PERCENT_RANGE: WholeRange = { min: 1, max: 100 };

/** The built-in defaults, used as the first value of a form the person switches to. */
export const STARTING_TRIGGER_PERCENT = 95;
export const STARTING_SUMMARY_TOKENS = 10_000;
// 5% of a 200,000-token window is the 10,000 tokens the default asks for, so switching to a share keeps the size.
export const STARTING_SUMMARY_PERCENT = 5;
export const STARTING_IDLE_PERCENT = 60;
