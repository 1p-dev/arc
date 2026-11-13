import { readCompactingEpisodeId } from "../../../gateway/session-activity.js";
import { compactionBroadcastKey } from "../../compaction-activity.js";
import { recordCompactionEdge } from "../../compaction-service.js";
import { emitCompactionActivity } from "../../compaction-status.js";

// The live "compacting" signal for the compaction call a live attempt makes
// itself (private-repo/1p/plans/compaction-cache-reuse/sections/01-the-call.md).
// The call runs before the compaction's own lifecycle starts, so without this
// the chat shows a run at work, not a compaction, for the length of the call.
//
// Only the live signal and the session's in-flight mark are raised: nothing is
// written to the transcript, so channels, which hear of a compaction only from
// its hooks and its durable rows, see one compaction as before. The compaction
// that follows the call ends the signal with its own edges. A turn that never
// reaches one (an abort, a model switch, a compaction that returns before it
// starts) leaves it open, and run.ts closes it.

export function compactionCallSignalId(runId: string): string {
  return `${runId}:cache-call`;
}

/**
 * Shows the compaction as running from the start of the attempt's call. A
 * session already marked compacting, by a request that latched its episode,
 * keeps that episode and its id; only the live start is sent.
 */
export function openCompactionCallSignal(params: { sessionKey?: string; runId: string }): void {
  const key = params.sessionKey?.trim();
  if (key && readCompactingEpisodeId(key) !== undefined) {
    // Named for the chat: a run that only compacts has no run context of its own to lend the frame one.
    emitCompactionActivity({ runId: params.runId, phase: "start", sessionKey: compactionBroadcastKey(key) });
    return;
  }
  recordCompactionEdge({
    operationId: compactionCallSignalId(params.runId),
    state: "running",
    ...(key ? { sessionKey: key } : {}),
    runId: params.runId,
    signalRunId: params.runId,
  });
}

/**
 * Ends the signal the attempt opened when nothing else has: true when it was
 * still this call's. Safe to call at every point a turn can leave from.
 */
export function closeCompactionCallSignalIfOpen(params: {
  sessionKey?: string;
  runId: string;
  aborted: boolean;
}): boolean {
  const key = params.sessionKey?.trim();
  const operationId = compactionCallSignalId(params.runId);
  if (!key || readCompactingEpisodeId(key) !== operationId) {
    return false;
  }
  recordCompactionEdge({
    operationId,
    state: params.aborted ? "cancelled" : "skipped",
    sessionKey: key,
    runId: params.runId,
    signalRunId: params.runId,
  });
  return true;
}
