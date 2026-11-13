// How long a compaction may take, in one module of constants with no
// imports: the in-flight latch (gateway/session-activity.ts) reads them, and a
// test that doubles the safety-timeout runner must not take them away.

/** The separate compactor's default deadline; the configuration can set another (`resolveCompactionTimeoutMs`). */
export const EMBEDDED_COMPACTION_TIMEOUT_MS = 900_000;

/** How long a run that only compacts may take: one call, retried at most three times (agents/compaction-request.ts). */
export const COMPACT_ONLY_TIMEOUT_MS = 10 * 60_000;

/**
 * The longest a requested compaction runs by default: the run that only
 * compacts, then the separate compactor as its fallback, each to its own
 * deadline. The in-flight latch (gateway/session-activity.ts) outlives it.
 */
export const LONGEST_REQUESTED_COMPACTION_MS = COMPACT_ONLY_TIMEOUT_MS + EMBEDDED_COMPACTION_TIMEOUT_MS;
