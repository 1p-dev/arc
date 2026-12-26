import { type CompactedSince, idleAccountChanged } from "../agents/compaction-idle-timer.js";
import { readCompactedSinceRequest } from "../agents/compaction-idle-transcript.js";
import {
  type CompactionRefusedAtRestart,
  forgetCompactionRefusedAtRestart,
  listCompactionsRefusedAtRestart,
  noteCompactionRefusedAtRestart,
} from "../agents/compaction-refused-at-restart.js";
import {
  liveSessionCompactionDeps,
  requestSessionCompaction,
  type SessionCompactionOutcome,
  type SessionCompactionRequest,
} from "../agents/compaction-request.js";
import { offerRunCompaction } from "../agents/pi-embedded-runner/run/agent-compaction-seam.js";
import { resolveActivePoolForContext, sessionRowPoolInput } from "../agents/routing/active-pool.js";
import { sameActivePoolId } from "../agents/routing/live-session-pool.js";
import { loadConfig } from "../config/config.js";
import { getSessionEntry, resolveStorePath } from "../config/sessions.js";
import type { SessionLastRequest } from "../config/sessions/types.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { waitForBootWindowToClear } from "../infra/boot-window.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isGatewayDraining } from "../process/command-queue.js";
import { readSessionProjectIdStrict } from "../projects/pool-read.js";
import { isChatGenerationInTrash } from "../trash/chat-in-trash.js";
import { readCompactedSinceIndexed } from "./idle-compaction-indexed.js";
import { countIdleCompaction, loadIdleSessionTurn, readIdleSession } from "./idle-compaction-session.js";
import type { IdleSessionSnapshot } from "./idle-compaction.js";

/**
 * One pass after a start over the compactions the last process did not make
 * because it was stopping (`agents/compaction-refused-at-restart.ts`).
 *
 * - Off the boot path: after the gateway is ready and quiet, then
 *   `COMPACTION_AFTER_RESTART_DELAY_MS` more, one session at a time.
 * - At most once: the note goes before the compaction is asked for, so one
 *   that takes the gateway down is not asked for at every start.
 * - On the model and account of the session's last reply or not at all, as
 *   idle compacts (`agents/compaction-idle-timer.ts`), and only while that
 *   account and pool are still the session's.
 */

const log = createSubsystemLogger("compaction/after-restart");

export const COMPACTION_AFTER_RESTART_DELAY_MS = 30_000;
/** Noted longer ago than this, it is not made: the resume of a turn has the same limit (`active-runs.ts`). */
export const COMPACTION_AFTER_RESTART_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type CompactionAfterRestartDeps = {
  now: () => number;
  /** Resolves once the gateway has settled after its start. Rejects when it closes first. */
  settle: (signal: AbortSignal) => Promise<void>;
  readSession: (
    sessionKey: string,
  ) => Pick<IdleSessionSnapshot, "sessionId" | "transcriptPath" | "lastRequest" | "account"> | undefined;
  inTrash: (sessionKey: string, sessionId: string) => boolean;
  /** Whether the pool the session's last turn paid from is no longer its pool, or can't be read. */
  poolChanged: (sessionKey: string) => boolean;
  /** Whether the session was compacted at or after `startedAt`; "unknown" when its transcript doesn't say. */
  compactedSince: (session: {
    sessionKey: string;
    sessionId: string;
    transcriptPath: string;
    startedAt: number;
  }) => CompactedSince;
  compact: (request: SessionCompactionRequest, noted: CompactionRefusedAtRestart) => Promise<SessionCompactionOutcome>;
  draining: () => boolean;
};

function poolChangedSinceLastTurn(sessionKey: string): boolean {
  const turn = loadIdleSessionTurn(sessionKey);
  if (!turn) {
    return true;
  }
  const storePath = resolveStorePath(loadConfig().session?.store, { agentId: turn.agentId });
  const now = resolveActivePoolForContext({
    ...sessionRowPoolInput(getSessionEntry(storePath, sessionKey)),
    agentId: turn.agentId,
    projectId: readSessionProjectIdStrict(sessionKey),
  });
  return !now.exists || now.storeUnavailableFenced === true || !sameActivePoolId(turn.poolId, now.poolId);
}

const liveDeps: CompactionAfterRestartDeps = {
  now: Date.now,
  settle: async (signal) => {
    await waitForBootWindowToClear();
    await sleepWithAbort(COMPACTION_AFTER_RESTART_DELAY_MS, signal);
  },
  readSession: (sessionKey) => readIdleSession({ sessionKey }),
  inTrash: isChatGenerationInTrash,
  poolChanged: poolChangedSinceLastTurn,
  compactedSince: (session) => {
    const read = readCompactedSinceRequest(session);
    return read === "unknown" ? readCompactedSinceIndexed(session) : read;
  },
  compact: async (request, noted) =>
    await requestSessionCompaction(
      // The turn stored with that last reply, which this process's own record of a later, failed turn is not.
      { ...request, turn: loadIdleSessionTurn(request.sessionKey) },
      {
        ...liveSessionCompactionDeps({ onCompacted: () => countIdleCompaction(noted) }),
        offerToRunningTurn: (sessionKeys) =>
          offerRunCompaction(
            sessionKeys,
            noted.source === "agent" ? "agent_requested" : "user_requested",
            noted.confirmedPins,
          ),
      },
    ),
  draining: isGatewayDraining,
};

/** The last reply to compact after, or why the noted compaction is no longer wanted. */
function judge(
  noted: CompactionRefusedAtRestart,
  deps: CompactionAfterRestartDeps,
): { request: SessionLastRequest } | { skip: string } {
  const { sessionKey, sessionId } = noted;
  if (deps.now() - noted.refusedAt > COMPACTION_AFTER_RESTART_MAX_AGE_MS) {
    return { skip: "too_old" };
  }
  const session = deps.readSession(sessionKey);
  if (session?.sessionId !== sessionId) {
    return { skip: "other_transcript" };
  }
  if (deps.inTrash(sessionKey, sessionId)) {
    return { skip: "in_trash" };
  }
  const request = session.lastRequest;
  if (!request) {
    return { skip: "no_last_request" };
  }
  if (noted.source === "auto" && request.startedAt > noted.refusedAt) {
    return { skip: "newer_turn" };
  }
  if (idleAccountChanged({ request, sessionAccount: session.account })) {
    return { skip: "account_changed" };
  }
  if (deps.poolChanged(sessionKey)) {
    return { skip: "pool_changed" };
  }
  // From the refusal when a turn has run since: a compaction made between the two is the one that was asked for.
  const startedAt = Math.min(request.startedAt, noted.refusedAt);
  const compacted = deps.compactedSince({
    sessionKey,
    sessionId,
    transcriptPath: session.transcriptPath,
    startedAt,
  });
  if (compacted === "unknown") {
    return { skip: "transcript_unread" };
  }
  return compacted ? { skip: "compacted_since" } : { request };
}

/** On the route of the last reply and no other. */
function requestFor(noted: CompactionRefusedAtRestart, last: SessionLastRequest): SessionCompactionRequest {
  return {
    sessionKey: noted.sessionKey,
    sessionId: noted.sessionId,
    source: noted.source,
    // A turn that runs by now compacts at its own trigger, so only a compaction someone asked for joins it.
    ...(noted.source === "auto" ? { autoCause: "trigger" as const, joinRunningTurn: false } : {}),
    ...(noted.confirmedPins?.length ? { confirmedPins: noted.confirmedPins } : {}),
    route: {
      provider: last.provider,
      model: last.model,
      ...(last.authProfileId ? { authProfileId: last.authProfileId } : {}),
    },
    onlyRoute: true,
  };
}

async function askAgain(noted: CompactionRefusedAtRestart, deps: CompactionAfterRestartDeps): Promise<void> {
  const verdict = judge(noted, deps);
  const forgotten = forgetCompactionRefusedAtRestart(noted.sessionKey);
  // One that can't be forgotten would be asked for, and paid for, again at the next start.
  const skip = "skip" in verdict ? verdict.skip : forgotten ? undefined : "note_not_cleared";
  if ("skip" in verdict || skip) {
    log.info(`evt=compaction_after_restart outcome=skipped reason=${skip} session=${noted.sessionKey}`);
    return;
  }
  const outcome = await deps.compact(requestFor(noted, verdict.request), noted);
  log.info(
    `evt=compaction_after_restart outcome=${outcome.status} session=${noted.sessionKey}` +
      ("reason" in outcome ? ` reason=${outcome.reason}` : ""),
  );
  if (outcome.status === "not_compacted" && !outcome.declined && deps.draining()) {
    noteCompactionRefusedAtRestart(noted);
  }
}

export async function runCompactionsRefusedAtRestart(
  signal: AbortSignal,
  deps: CompactionAfterRestartDeps = liveDeps,
): Promise<void> {
  // Only what the last process left: a note made from here on is this process's own.
  const left = listCompactionsRefusedAtRestart();
  if (left.length === 0) {
    return;
  }
  await deps.settle(signal);
  for (const noted of left) {
    if (signal.aborted || deps.draining()) {
      return;
    }
    try {
      await askAgain(noted, deps);
    } catch (error) {
      log.warn(
        `evt=compaction_after_restart outcome=failed session=${noted.sessionKey} ` +
          `error=${error instanceof Error ? error.name : typeof error}`,
      );
    }
  }
}
