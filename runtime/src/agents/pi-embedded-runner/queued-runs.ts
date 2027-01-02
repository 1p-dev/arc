import { emitAgentEvent, QUEUED_LIFECYCLE_PHASE } from "../../infra/agent-events.js";
import type { LaneQueuedInfo } from "../../process/command-queue.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveSessionLane } from "./lanes.js";

/**
 * Runs waiting in a command lane before they start.
 *
 * A run is registered as active only once it starts, so a turn that waits on
 * its session's lane or on a busy global lane was invisible: its session read
 * as `done`, and a wait on it expired with no reason. Protocol test 3 (mai,
 * 2026-11-16): an accepted message to a finished manager waited 91 s, 8 s on
 * its own session lane and 82 s on `main` behind four writer runs, and nothing
 * said so. A run waiting in a lane is recorded here and says so once per lane
 * in a `queued` lifecycle event. The record names the lane it last waited in
 * and is forgotten when the run starts (its first lifecycle start) or ends, so
 * the time between leaving the lane and starting, a turn slot or the run's own
 * preparation, still reads as queued rather than done.
 */

/** Where a waiting run stands: the lane it waits in, what is ahead of it and running there, and since when. */
export type QueuedRunState = {
  lane: string;
  queuedAhead: number;
  activeCount: number;
  queuedAt: number;
};

type QueuedRunRecord = QueuedRunState & {
  sessionKey?: string;
  sessionId?: string;
  /** The run's own stop: once it aborts, the run does no work, though its record stays until it ends. */
  stopSignal?: AbortSignal;
  current: LaneQueuedInfo["current"];
};

export const QUEUED_RUNS = resolveGlobalSingleton(
  Symbol.for("player-one.queuedEmbeddedRuns"),
  () => new Map<string, QueuedRunRecord>(),
);

/** A run could not start at once in `lane`: record it and say so in one lifecycle event. */
export function noteRunQueued(params: {
  runId: string;
  sessionKey?: string;
  sessionId?: string;
  lane: string;
  info: LaneQueuedInfo;
  stopSignal?: AbortSignal;
  now?: number;
}): void {
  const queuedAt = params.now ?? Date.now();
  const sessionKey = params.sessionKey?.trim() || undefined;
  const sessionId = params.sessionId?.trim() || undefined;
  QUEUED_RUNS.set(params.runId, {
    lane: params.lane,
    queuedAhead: params.info.queuedAhead,
    activeCount: params.info.activeCount,
    queuedAt,
    current: params.info.current,
    ...(sessionKey ? { sessionKey } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(params.stopSignal ? { stopSignal: params.stopSignal } : {}),
  });
  emitAgentEvent({
    runId: params.runId,
    ...(sessionKey ? { sessionKey } : {}),
    stream: "lifecycle",
    data: {
      phase: QUEUED_LIFECYCLE_PHASE,
      lane: params.lane,
      queuedAhead: params.info.queuedAhead,
      activeCount: params.info.activeCount,
      queuedAt,
    },
  });
}

/** The run started, or ended without starting. */
export function clearRunQueued(runId: string): void {
  QUEUED_RUNS.delete(runId);
}

/**
 * Where a waiting run stands now, or undefined when it has not waited or has
 * started. Read live from the lane while the run is in its queue; once it has
 * left the queue nothing in that lane is ahead of it, and the running count is
 * the one it was queued with.
 */
export function readQueuedRun(runId: string): QueuedRunState | undefined {
  const record = QUEUED_RUNS.get(runId);
  if (!record) {
    return undefined;
  }
  const now = record.current();
  return {
    lane: record.lane,
    queuedAhead: now?.queuedAhead ?? 0,
    activeCount: now?.activeCount ?? record.activeCount,
    queuedAt: record.queuedAt,
  };
}

/** Whether `runId` is still waiting in `sessionKey`'s own lane queue (not preparing or on a global lane). */
export function isRunQueuedInSessionLane(runId: string, sessionKey: string): boolean {
  const record = QUEUED_RUNS.get(runId);
  const cleaned = sessionKey.trim();
  if (!record || !cleaned) {
    return false;
  }
  return record.lane === resolveSessionLane(cleaned) && record.current() !== undefined;
}

/** Is a run for this session waiting in a lane? Matched by session key or by session id. */
export function isSessionRunQueued(params: { sessionKey?: string; sessionId?: string }): boolean {
  return hasQueuedRun(params, () => true);
}

/** Is a run for this session waiting in a lane that was not stopped: one that works once its lane is free? */
export function hasUncutRunQueued(params: { sessionKey?: string; sessionId?: string }): boolean {
  return hasQueuedRun(params, (record) => record.stopSignal?.aborted !== true);
}

function hasQueuedRun(
  params: { sessionKey?: string; sessionId?: string },
  counts: (record: QueuedRunRecord) => boolean,
): boolean {
  const sessionKey = params.sessionKey?.trim();
  const sessionId = params.sessionId?.trim();
  if (!sessionKey && !sessionId) {
    return false;
  }
  for (const record of QUEUED_RUNS.values()) {
    const isSessions =
      (sessionKey && record.sessionKey === sessionKey) || (sessionId && record.sessionId === sessionId);
    if (isSessions && counts(record)) {
      return true;
    }
  }
  return false;
}

export function resetQueuedRunsForTest(): void {
  QUEUED_RUNS.clear();
}
