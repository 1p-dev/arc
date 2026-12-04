import { readTranscriptTailBranch, type TranscriptBranchReader } from "../sessions/transcript-tail-branch.js";
import type { CompactedSince } from "./compaction-idle-timer.js";

// Whether a session was compacted after its last measured request, read from
// the end of its transcript's active branch. A compaction leaves the stored
// last request as it was, whoever made it (the trigger at a turn's end, "Compact
// now", the separate compactor), so the idle timer asks this before it
// compacts (compaction-idle-timer.ts, judgeIdleCheck).

/** How far back from the leaf the walk goes: past the status entries and any turn a heartbeat left. */
export const IDLE_TRANSCRIPT_WALK_ENTRIES = 256;

type Entry = { id?: unknown; type?: unknown; timestamp?: unknown; parentId?: unknown; message?: unknown };

function asEntry(value: unknown): Entry | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Entry) : undefined;
}

/** The reply's own timestamp, set before its request was sent: what the stored request's start is. */
function assistantTimestamp(entry: Entry): number | undefined {
  if (entry.type !== "message") {
    return undefined;
  }
  const message = asEntry(entry.message) as { role?: unknown; timestamp?: unknown } | undefined;
  return message?.role === "assistant" && typeof message.timestamp === "number" ? message.timestamp : undefined;
}

/** Whether reaching `entry` settles `compactedSinceOnBranch` without walking any further back. */
function stopsCompactedSinceWalk(entry: Entry, startedAt: number): boolean {
  if (entry.type === "compaction") {
    return true;
  }
  const replyAt = assistantTimestamp(entry);
  return replyAt !== undefined && replyAt <= startedAt;
}

/**
 * Pure over the reader. Walks the branch from its leaf: a compaction entry
 * newer than the request answers true; reaching the request's own reply, or
 * an older compaction, answers false. A walk that ends without either (the
 * request's reply is not on the branch, or lies past the walk) answers
 * "unknown", which the timer takes as a skip.
 */
export function compactedSinceOnBranch(
  reader: TranscriptBranchReader,
  startedAt: number,
  maxEntries: number = IDLE_TRANSCRIPT_WALK_ENTRIES,
): CompactedSince {
  let entry = asEntry(reader.getLeafEntry());
  const visited = new Set<string>();
  for (let hops = 0; entry && hops < maxEntries; hops += 1) {
    if (typeof entry.id === "string") {
      if (visited.has(entry.id)) {
        return "unknown";
      }
      visited.add(entry.id);
    }
    if (entry.type === "compaction") {
      const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      return Number.isFinite(at) ? at >= startedAt : "unknown";
    }
    const replyAt = assistantTimestamp(entry);
    if (replyAt !== undefined && replyAt <= startedAt) {
      return false;
    }
    entry = typeof entry.parentId === "string" ? asEntry(reader.getEntry(entry.parentId)) : undefined;
  }
  return "unknown";
}

/**
 * Reads the transcript's end, bounded by the tail reader's byte ceiling, and
 * stops as soon as the branch reaches a compaction or the request's reply
 * (never pre-loading 256 hops past an answer already at the leaf). Answers
 * "unknown" when it cannot be read or the answer lies past the ceiling.
 */
export function readCompactedSinceRequest(params: { transcriptPath: string; startedAt: number }): CompactedSince {
  const read = readTranscriptTailBranch({
    transcriptPath: params.transcriptPath,
    maxEntries: Number.POSITIVE_INFINITY,
    stopWhen: (entry) => stopsCompactedSinceWalk(entry, params.startedAt),
  });
  return "reader" in read ? compactedSinceOnBranch(read.reader, params.startedAt, Number.POSITIVE_INFINITY) : "unknown";
}
