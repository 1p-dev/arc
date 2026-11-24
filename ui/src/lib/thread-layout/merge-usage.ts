/**
 * Token usage added up across model calls: a reply folded from several rows (`message-converter.ts`) and a turn
 * folded from several replies (`turn-footer.ts`) sum the same way, so there is one implementation.
 */
import type { AssistantUsageBuckets } from "@/lib/message-converter";

export function mergeAssistantUsage(
  previous: AssistantUsageBuckets | undefined,
  next: AssistantUsageBuckets | undefined,
): AssistantUsageBuckets | undefined {
  if (!previous) return next;
  if (!next) return previous;

  const merged: AssistantUsageBuckets = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    if (previous[key] !== undefined || next[key] !== undefined) {
      merged[key] = (previous[key] ?? 0) + (next[key] ?? 0);
    }
  }
  // The count of calls folded in, and the newest call's own buckets: the
  // footer reads the last prompt from them, the sums say what was paid.
  merged.calls = (previous.calls ?? 1) + (next.calls ?? 1);
  // Its own buckets are the last prompt only when the row is one call; a row that sums several (a harness turn's) has
  // no last call of its own, and none is shown.
  if (next.last) {
    merged.last = next.last;
  } else if (next.calls === undefined) {
    merged.last = {
      ...(next.input !== undefined ? { input: next.input } : {}),
      ...(next.cacheRead !== undefined ? { cacheRead: next.cacheRead } : {}),
      ...(next.cacheWrite !== undefined ? { cacheWrite: next.cacheWrite } : {}),
    };
  }
  return merged;
}
