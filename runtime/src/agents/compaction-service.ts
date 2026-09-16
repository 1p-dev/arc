import { isSessionCompacting, markSessionCompacting, readCompactingEpisodeId } from "../gateway/session-activity.js";
import { generateSecureToken } from "../infra/secure-random.js";
import {
  appendCompactionStatusToTranscript,
  isOpenCompactionStatusState,
  type CompactionRequestSource,
  type CompactionStatusState,
} from "./compaction-status.js";

/**
 * The one owner of a compaction episode.
 *
 * Every way a compaction can start -- the composer's `/compact`, a Compact
 * button, the agent's own request, the automatic threshold -- becomes a thin
 * adapter over `requestCompaction`. An adapter translates its input into one
 * call and does nothing else: it never invokes the compactor, never writes a
 * lifecycle entry and never emits a UI signal. That is the whole point. Four
 * paths that each wrote their own chips is what produced a chat showing a
 * floating "Compaction requested" pill, a thinker that should not have been
 * there, and a "Compacting the conversation" pill, none of which agreed with
 * each other or survived a reload.
 *
 * The episode is the unit. One id (`episodeId`, which is the `operationId`
 * every existing consumer already joins on -- locked decision D13) runs from
 * the request to the outcome, and the durable entries under that id ARE the
 * state. The service holds no episode state a reader cannot reconstruct from
 * the transcript; the only in-memory thing is the in-flight latch, and that is
 * an optimisation for idempotency, not a source of truth.
 */

export const COMPACTION_EPISODE_ID_PREFIX = "cmp";

export function mintCompactionEpisodeId(now = Date.now()): string {
  return `${COMPACTION_EPISODE_ID_PREFIX}-${now.toString(36)}-${generateSecureToken(4)}`;
}

export type CompactionRequestDecision =
  /** Nobody was compacting this session: this request owns a new episode. */
  | { action: "start"; episodeId: string }
  /**
   * A compaction is already in flight. The request is ABSORBED into it and
   * reports that episode's id, so a second `/compact` from an impatient person
   * does not stack a rival compaction, does not write a second request entry,
   * and does not tell them nothing happened -- it tells them which episode they
   * joined.
   */
  | { action: "absorb"; episodeId: string | undefined };

/**
 * Pure. No clock, no I/O, no registry: the caller reads the in-flight state and
 * hands it in, so every branch unit-tests without mocks.
 */
export function decideCompactionRequest(params: {
  inFlight: boolean;
  inFlightEpisodeId?: string;
  mintEpisodeId: () => string;
}): CompactionRequestDecision {
  if (params.inFlight) {
    return { action: "absorb", episodeId: params.inFlightEpisodeId };
  }
  return { action: "start", episodeId: params.mintEpisodeId() };
}

export type CompactionRequestInput = {
  sessionKey: string;
  transcriptPath: string;
  source: CompactionRequestSource;
  /** Opaque requester id. Omitted for `auto`, which nobody in particular asked for. */
  requestedBy?: string;
  reason?: string;
  trigger?: string;
  now?: number;
};

export type CompactionRequestRecord = {
  episodeId: string;
  /** False when an episode was already running and this request joined it. */
  started: boolean;
};

/**
 * Write the first durable fact of an episode and latch the session.
 *
 * The latch is taken HERE, at request time, not when the compactor gets round
 * to starting. The window between the two is exactly where a second request
 * would otherwise slip through and start a rival compaction.
 */
export function recordCompactionRequest(params: CompactionRequestInput): CompactionRequestRecord {
  const now = params.now ?? Date.now();
  const decision = decideCompactionRequest({
    inFlight: isSessionCompacting(params.sessionKey, now),
    ...(readCompactingEpisodeId(params.sessionKey, now) !== undefined
      ? { inFlightEpisodeId: readCompactingEpisodeId(params.sessionKey, now) }
      : {}),
    mintEpisodeId: () => mintCompactionEpisodeId(now),
  });

  if (decision.action === "absorb") {
    return { episodeId: decision.episodeId ?? "", started: false };
  }

  markSessionCompacting(params.sessionKey, true, now, decision.episodeId);
  appendCompactionStatusToTranscript({
    transcriptPath: params.transcriptPath,
    sessionKey: params.sessionKey,
    operationId: decision.episodeId,
    state: "requested",
    ...(params.trigger ? { trigger: params.trigger } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
    request: {
      requestSource: params.source,
      requestedAt: new Date(now).toISOString(),
      ...(params.requestedBy ? { requestedBy: params.requestedBy } : {}),
    },
  });
  return { episodeId: decision.episodeId, started: true };
}

/** Release the latch. Always in a `finally`; see session-activity's contract. */
export function releaseCompactionRequest(sessionKey: string): void {
  markSessionCompacting(sessionKey, false);
}

// ----------------------------------------------------------------- boot ----

/**
 * The reason a restart writes onto an episode it interrupted.
 *
 * Kept as a code, not a sentence: the sentence belongs to whichever surface
 * renders it, in whatever language that reader uses.
 */
export const COMPACTION_INTERRUPTED_BY_RESTART = "interrupted_by_restart";

export type CompactionEpisodeEdge = {
  episodeId: string;
  state: CompactionStatusState;
};

export type CompactionReconciliation = {
  episodeId: string;
  state: "failed";
  reason: typeof COMPACTION_INTERRUPTED_BY_RESTART;
};

/**
 * Pure. Decide which episodes a restart has to close.
 *
 * A compaction cannot outlive the process running it, so an episode whose last
 * durable edge is `requested` or `running` after a boot did not survive --
 * nothing is going to write its outcome. Left alone it reads as "compacting"
 * forever, to this client and to every other one, which is precisely the
 * failure that makes a derived-from-entries UI worse than a transient chip
 * rather than better.
 *
 * Takes the edges in transcript order and returns one terminal write per
 * unclosed episode, in first-seen order so the repair is deterministic.
 */
export function reconcileInterruptedCompactions(edges: readonly CompactionEpisodeEdge[]): CompactionReconciliation[] {
  const latestByEpisode = new Map<string, CompactionStatusState>();
  for (const edge of edges) {
    const episodeId = edge.episodeId.trim();
    if (!episodeId) {
      continue;
    }
    latestByEpisode.set(episodeId, edge.state);
  }
  const repairs: CompactionReconciliation[] = [];
  for (const [episodeId, state] of latestByEpisode) {
    if (isOpenCompactionStatusState(state)) {
      repairs.push({ episodeId, state: "failed", reason: COMPACTION_INTERRUPTED_BY_RESTART });
    }
  }
  return repairs;
}

/**
 * Write the repairs. Separated from the decision so the decision stays pure and
 * the write stays one line of I/O.
 */
export function applyCompactionReconciliation(params: {
  transcriptPath: string;
  sessionKey?: string;
  repairs: readonly CompactionReconciliation[];
}): number {
  let written = 0;
  for (const repair of params.repairs) {
    const result = appendCompactionStatusToTranscript({
      transcriptPath: params.transcriptPath,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      operationId: repair.episodeId,
      state: repair.state,
      reason: repair.reason,
    });
    if (result.ok) {
      written += 1;
    }
  }
  return written;
}
