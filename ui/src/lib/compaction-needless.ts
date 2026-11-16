/**
 * Which skipped or declined compactions mean that nothing needed compacting, as against ones that could not reduce the
 * thread (a refusal): one copy of the runtime's rule, for everything in the UI that words the difference. The chat's
 * card ("Compaction not needed" against "Compaction not possible") and the settings modal's "Compact now" ("There was
 * nothing to compact yet" against a failure to try again) read it from here, so the two cannot disagree.
 *
 * The runtime is the source (`isNeedlessCompactionSkip`, runtime/src/agents/compaction-status.ts) and marks what it
 * writes: a skipped status entry carries `needless` (true or false) and the end of an episode carries `benign`, and a
 * mark is read first. This rule is for what has no mark: an entry written before the runtime marked them, or an end that
 * gives only a reason. A test reads the runtime's source and fails when this copy and the runtime's differ.
 */

/** The reasons that mean nothing needed compacting, as the runtime lists them (compared lower-cased and trimmed). */
export const NEEDLESS_SKIP_REASONS: ReadonlySet<string> = new Set([
  "no real conversation messages",
  "no_real_history",
  "nothing to compact",
  "nothing_to_compact",
]);

/** The same said in a context engine's own words, found anywhere in a reason (compared lower-cased). */
export const NEEDLESS_SKIP_PHRASES: readonly string[] = ["nothing to compact", "already compacted", "below threshold"];

/**
 * Whether a skip's reason means nothing needed compacting. No reason is one that does, as in the runtime: a skip that
 * says nothing is a skip with nothing to refuse. Case is not told apart.
 */
export function isNeedlessCompactionSkip(reason: string | null | undefined): boolean {
  if (reason === undefined || reason === null) return true;
  const text = reason.trim().toLowerCase();
  return NEEDLESS_SKIP_REASONS.has(text) || NEEDLESS_SKIP_PHRASES.some((phrase) => text.includes(phrase));
}

/**
 * Whether a skipped or declined compaction was needless: the mark the runtime wrote, when it is a boolean, whichever way
 * it says; else the reason's own rule above.
 */
export function readNeedless(mark: unknown, reason: string | null | undefined): boolean {
  return typeof mark === "boolean" ? mark : isNeedlessCompactionSkip(reason);
}
