import { readCompactedSinceRequest } from "../agents/compaction-idle-transcript.js";
import { liveSessionCompactionDeps, requestSessionCompaction } from "../agents/compaction-request.js";
import type { BootJobs } from "./boot-jobs.js";
import { countIdleCompaction, listRecentIdleSessions, readIdleSession } from "./idle-compaction-session.js";
import {
  createIdleCompactionTimer,
  installIdleCompactionTimer,
  type IdleCompactionTimerDeps,
} from "./idle-compaction.js";

// The idle timer's live effects (gateway/idle-compaction.ts): the clock, the
// session's row, the end of its transcript and the compaction service. The
// gateway starts it here.

export function liveIdleCompactionDeps(): IdleCompactionTimerDeps {
  return {
    now: () => Date.now(),
    schedule: (run, delayMs) => {
      const timer = setTimeout(run, delayMs);
      // An armed check never keeps the process alive.
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    readSession: readIdleSession,
    compactedSince: readCompactedSinceRequest,
    // No fallback: a run that makes no compaction is a skip.
    compact: (request) =>
      requestSessionCompaction(request, liveSessionCompactionDeps({ onCompacted: () => countIdleCompaction(request) })),
    listRecentSessions: listRecentIdleSessions,
  };
}

/** Starts the gateway's idle timer and arms it again from the store. Returns what stops it. */
export function startIdleCompaction(params: { bootJobs: BootJobs }): () => void {
  const timer = createIdleCompactionTimer(liveIdleCompactionDeps());
  const stop = installIdleCompactionTimer(timer);
  params.bootJobs.start("idle-compaction-rearm", async () => {
    await timer.rearmAll();
  });
  return stop;
}
