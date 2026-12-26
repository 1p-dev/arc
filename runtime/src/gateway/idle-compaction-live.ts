import { readCompactedSinceRequest } from "../agents/compaction-idle-transcript.js";
import { liveSessionCompactionDeps, requestSessionCompaction } from "../agents/compaction-request.js";
import { hasPendingSessionTurn } from "../agents/pi-embedded-runner/runs.js";
import { isEmbeddedPiRunActive } from "../agents/pi-embedded.js";
import type { BootJobs } from "./boot-jobs.js";
import { runCompactionsRefusedAtRestart } from "./compaction-after-restart.js";
import { readCompactedSinceIndexed } from "./idle-compaction-indexed.js";
import { installIdleCompactionTimer } from "./idle-compaction-running.js";
import {
  countIdleCompaction,
  listRecentIdleSessions,
  loadIdleSessionTurn,
  readIdleSession,
  recordIdleCompactionFailure,
} from "./idle-compaction-session.js";
import { createIdleCompactionTimer, type IdleCompactionTimerDeps } from "./idle-compaction.js";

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
    turnUnderWay: ({ sessionId, sessionKeys }) =>
      isEmbeddedPiRunActive(sessionId) || sessionKeys.some((key) => hasPendingSessionTurn(key)),
    compactedSince: readCompactedSinceRequest,
    compactedSinceIndexed: readCompactedSinceIndexed,
    compact: async (request) => {
      // The turn stored with the request the check was armed for, in the live
      // row's place. Without one there is nothing to repeat, and asking would
      // only open an episode for the service to decline.
      const turn = loadIdleSessionTurn(request.sessionKey);
      if (!turn) {
        return { status: "not_compacted", reason: "no_last_turn" };
      }
      // No fallback: a run that makes no compaction is a skip.
      return await requestSessionCompaction(
        { ...request, turn },
        liveSessionCompactionDeps({ onCompacted: () => countIdleCompaction(request) }),
      );
    },
    listRecentSessions: listRecentIdleSessions,
    onFailure: recordIdleCompactionFailure,
  };
}

/**
 * Starts the gateway's idle timer and arms it again from the store, and asks for the compactions the last process
 * refused as it stopped. Returns what stops the timer.
 */
export function startIdleCompaction(params: { bootJobs: BootJobs }): () => void {
  const timer = createIdleCompactionTimer(liveIdleCompactionDeps());
  const stop = installIdleCompactionTimer(timer);
  params.bootJobs.start("idle-compaction-rearm", async () => {
    await timer.rearmAll();
  });
  params.bootJobs.start("compaction-after-restart", (signal) => runCompactionsRefusedAtRestart(signal));
  return stop;
}
