import type { CompactionAutoCause, CompactionRequestSource } from "./compaction-episode";

/**
 * What started a compaction, in words, for the chat's own result (the card and the
 * divider) and for the chat settings modal's list of past compactions. One place,
 * so the two say it the same way.
 *
 * The facts come from three places and any may be missing:
 * - the report list's `startedBy` (task 5.4), which the runtime works out;
 * - the request entry's `requestSource` and, for an automatic one, its
 *   `autoCause` (the start event and the status entries carry them);
 * - nothing, for a compaction made before either was recorded.
 *
 * An older automatic compaction has only the source "auto", and says so.
 */

/** What started a compaction, as the report list gives it. */
export type CompactionStarter = "operator" | "agent" | "trigger" | "idle" | "overflow";

export type CompactionStarterFacts = {
  startedBy?: CompactionStarter;
  requestSource?: CompactionRequestSource;
  autoCause?: CompactionAutoCause;
};

/** The one thing that started it, or "auto" when only the source is known, or null when nothing is. */
export function compactionStarterOf(facts: CompactionStarterFacts): CompactionStarter | "auto" | null {
  if (facts.startedBy) return facts.startedBy;
  switch (facts.requestSource) {
    case "user":
      return "operator";
    case "agent":
      return "agent";
    case "auto":
      return facts.autoCause ?? "auto";
    default:
      return null;
  }
}

/** What started a compaction, in plain words; null when nothing says. */
export function compactionStarterText(facts: CompactionStarterFacts): string | null {
  switch (compactionStarterOf(facts)) {
    case "operator":
      return "You asked for it";
    case "agent":
      return "The agent asked for it";
    case "trigger":
      return "The conversation passed its compaction point";
    case "idle":
      return "Made while the chat was idle";
    case "overflow":
      return "A request did not fit";
    case "auto":
      return "Made automatically";
    default:
      return null;
  }
}
