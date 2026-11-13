import { readCompactingEpisodeId } from "../../../gateway/session-activity.js";
import { generateSecureToken } from "../../../infra/secure-random.js";
import { compactionBroadcastKey, readAnnouncedCompactionEpisodeId } from "../../compaction-activity.js";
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
//
// The episode the call opens is the compaction's own: run.ts and the compactor
// under it write every entry under its id (`readCompactionCallSignalEpisodeId`),
// so the chat's `chat.compaction.start` and the durable entries name one
// episode. The id is new per call, so two compactions in one run are two
// episodes.

function callSignalIdPrefix(runId: string): string {
  return `${runId}:cache-call-`;
}

/** A new episode id for one compaction call of the run. */
export function mintCompactionCallSignalId(runId: string): string {
  return `${callSignalIdPrefix(runId)}${Date.now().toString(36)}-${generateSecureToken(4)}`;
}

/**
 * The episode this run's compaction call opened, while the session is still
 * compacting under it: the id the run's compaction, and the compactor under
 * it, write their entries under. Undefined when the call opened none (no call
 * was made, or a request had latched the session's episode first).
 */
export function readCompactionCallSignalEpisodeId(params: { sessionKey?: string; runId: string }): string | undefined {
  const key = params.sessionKey?.trim();
  const holder = key ? readCompactingEpisodeId(key) : undefined;
  return holder?.startsWith(callSignalIdPrefix(params.runId)) ? holder : undefined;
}

/**
 * Shows the compaction as running from the start of the attempt's call. A
 * session already marked compacting, by a request that latched its episode,
 * keeps that episode and its id; only the live start is sent.
 */
export function openCompactionCallSignal(params: { sessionKey?: string; runId: string }): void {
  const key = params.sessionKey?.trim();
  const latched = key ? readCompactingEpisodeId(key) : undefined;
  if (key && latched !== undefined) {
    // Named for the chat: a run that only compacts has no run context of its
    // own to lend the frame one. And by its episode, as the chat's start names it.
    emitCompactionActivity({
      runId: params.runId,
      phase: "start",
      sessionKey: compactionBroadcastKey(key),
      episodeId: readAnnouncedCompactionEpisodeId(key) ?? latched,
    });
    return;
  }
  recordCompactionEdge({
    operationId: mintCompactionCallSignalId(params.runId),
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
  const operationId = readCompactionCallSignalEpisodeId({ sessionKey: key, runId: params.runId });
  if (!key || operationId === undefined) {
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
