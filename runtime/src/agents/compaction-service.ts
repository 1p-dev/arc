import type { Agent } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { isSessionCompacting, markSessionCompacting, readCompactingEpisodeId } from "../gateway/session-activity.js";
import type { AppendSystemEntryResult } from "../gateway/system-entry.js";
import { generateSecureToken } from "../infra/secure-random.js";
import { forgetHydratedRecord } from "../search/hydrate/record.runtime.js";
import type { SessionPin } from "../sessions/session-pins.js";
import {
  closeCompactionActivity,
  type CompactionActivityOutcome,
  compactionBroadcastKey,
  compactionEdgeOutcome,
  openCompactionActivity,
  readAnnouncedCompactionEpisodeId,
} from "./compaction-activity.js";
import {
  appendCompactionStatusToLiveSession,
  appendCompactionStatusToTranscript,
  type CompactionAutoCause,
  type CompactionRequestFacts,
  type CompactionRequestSource,
  type CompactionStatusCompletedDiagnostics,
  type CompactionStatusState,
  emitCompactionActivity,
  isOpenCompactionStatusState,
  readCompactionStatusEdgesFromTranscriptTail,
} from "./compaction-status.js";
import { notifyNativeExecRepoCompaction } from "./exec-repo-nudge-state.js";
import { armPostCompactionHold } from "./pins/post-compaction-hold.js";
import { forgetRepoRulesTold } from "./repo-rules/told.js";
import { forgetInboxWritingGate } from "./tools/operator/inbox-writing-gate.js";

/**
 * The one owner of a compaction episode.
 *
 * Every way a compaction can start -- the composer's `/compact`, a Compact
 * button, the agent's own request, the automatic threshold -- becomes a thin
 * adapter over the service. For a compaction someone asks for, the entry is
 * `requestSessionCompaction` (compaction-request.ts), which records the
 * request here. An adapter translates its input into one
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

export type CompactionRequestRecord = {
  episodeId: string;
  /** False when an episode was already running and this request joined it. */
  started: boolean;
};

/**
 * Latch the session for a new episode, or join the one in flight, and write
 * nothing: the executor writes the episode's `requested` entry with its
 * `running` one (compact.ts).
 *
 * The latch is taken HERE, at request time, not when the compactor gets round
 * to starting. The window between the two is exactly where a second request
 * would otherwise slip through and start a rival compaction.
 *
 * For a request whose compaction call must find the transcript as the last
 * turn left it. A compaction status entry is kept to the newest one in model
 * history (`modelContextLimit: 1`), so a `requested` entry written before the
 * call drops an earlier compaction's entry from the request, and the request
 * no longer matches what the provider holds in its cache.
 */
export function latchCompactionRequest(params: {
  sessionKey: string;
  now?: number;
  /** Who asked, and why the runtime did, for the episode's announced start. */
  origin?: { requestSource: CompactionRequestSource; autoCause?: CompactionAutoCause };
}): CompactionRequestRecord {
  const now = params.now ?? Date.now();
  const inFlightEpisodeId = readCompactingEpisodeId(params.sessionKey, now);
  const decision = decideCompactionRequest({
    inFlight: isSessionCompacting(params.sessionKey, now),
    ...(inFlightEpisodeId !== undefined ? { inFlightEpisodeId } : {}),
    mintEpisodeId: () => mintCompactionEpisodeId(now),
  });
  if (decision.action === "absorb") {
    return { episodeId: decision.episodeId ?? "", started: false };
  }
  markSessionCompacting(params.sessionKey, true, now, decision.episodeId);
  // The chat hears of it now, not when the call that may take minutes has
  // stored its summary; the request that latched it announces its end.
  openCompactionActivity({
    sessionKey: params.sessionKey,
    episodeId: decision.episodeId,
    heldByRequest: true,
    ...params.origin,
  });
  return { episodeId: decision.episodeId, started: true };
}

/**
 * Release the request's latch and announce its episode's end with its
 * outcome. Always in a `finally`; see session-activity's contract. Only the
 * request's own episode: one that outlived its latch must not end the episode
 * a later request started. Without an outcome the request ended by throwing.
 */
export function releaseCompactionRequest(
  sessionKey: string,
  episodeId: string,
  outcome?: CompactionActivityOutcome,
): void {
  markSessionCompacting(sessionKey, false, Date.now(), episodeId);
  closeCompactionActivity({
    sessionKey,
    episodeId,
    outcome: outcome ?? { completed: false, reason: "failed" },
    byRequest: true,
  });
}

// --------------------------------------------------------------- edges ----

/**
 * Where an edge's durable record goes. The executor holds a live session
 * during a direct compaction, and the entry has to land in the agent's own
 * state as well as in the file; every other writer names the transcript.
 */
export type CompactionEdgeWriter =
  | { transcriptPath: string; sessionKey?: string }
  | { sessionManager: SessionManager; agent?: Agent };

export type CompactionEdgeInput = {
  /**
   * Omitted when another layer owns the durable record for this edge: the
   * context engine, or the direct path running underneath an in-run seam. The
   * latch and the live signal still fire; nothing is written.
   */
  writer?: CompactionEdgeWriter;
  /** The session whose in-flight latch this edge opens or closes. */
  sessionKey?: string;
  /** The run the entry names in its data. */
  runId?: string;
  /**
   * The run the LIVE signal names. Omitted, no signal is emitted for this
   * edge: the executor's engine path leaves the signal to the direct path
   * underneath it, so one compaction does not announce itself twice.
   */
  signalRunId?: string;
  operationId: string;
  state: CompactionStatusState;
  trigger?: string;
  reason?: string;
  report?: CompactionStatusCompletedDiagnostics;
  request?: CompactionRequestFacts;
  /** On `completed`: the tools still loaded in the session, names only. */
  loadedTools?: readonly string[];
  /** On `completed`: active `pre-compaction` pins due without a prior reminder turn. */
  duePreCompactionPins?: readonly SessionPin[];
};

/**
 * One edge of an episode, in the one order that is safe: the durable entry
 * first, the in-flight latch second, the live signal last.
 *
 * A client that receives the end signal goes to the transcript for the
 * outcome. Emitting before writing, as the in-run seams did until 2026-09-16,
 * sent it there before the `completed` row existed, and it read a compaction
 * still in progress with an end already announced. Every writer now passes
 * through here, so the order is decided once.
 */
export function recordCompactionEdge(params: CompactionEdgeInput): AppendSystemEntryResult {
  const entry = {
    operationId: params.operationId,
    state: params.state,
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.trigger ? { trigger: params.trigger } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
    ...(params.report ? { report: params.report } : {}),
    ...(params.request ? { request: params.request } : {}),
    ...(params.loadedTools ? { loadedTools: params.loadedTools } : {}),
    ...(params.duePreCompactionPins ? { duePreCompactionPins: params.duePreCompactionPins } : {}),
  };
  let result: AppendSystemEntryResult = { ok: true };
  if (params.writer) {
    result =
      "sessionManager" in params.writer
        ? appendCompactionStatusToLiveSession({
            ...entry,
            sessionManager: params.writer.sessionManager,
            ...(params.writer.agent ? { agent: params.writer.agent } : {}),
          })
        : appendCompactionStatusToTranscript({
            ...entry,
            transcriptPath: params.writer.transcriptPath,
            ...(params.writer.sessionKey ? { sessionKey: params.writer.sessionKey } : {}),
          });
  }
  // The episode the chat's card is named by, read before a terminal edge
  // closes it, for the live frame below.
  const announcedBefore = readAnnouncedCompactionEpisodeId(params.sessionKey);
  // The request path latched at `requested`; `running` re-marks the same
  // episode (the clock and the id survive), and every terminal edge clears.
  if (params.state === "running") {
    markSessionCompacting(params.sessionKey, true, Date.now(), params.operationId);
  } else if (!isOpenCompactionStatusState(params.state)) {
    markSessionCompacting(params.sessionKey, false, Date.now(), params.operationId);
  }
  // Announced to the chat after the durable entry, so a client that reads the
  // transcript on the signal finds it: the first open edge starts an episode
  // nothing has announced, and the first terminal edge ends one no request holds.
  if (isOpenCompactionStatusState(params.state)) {
    openCompactionActivity({
      sessionKey: params.sessionKey,
      episodeId: params.operationId,
      ...(params.request ? { requestSource: params.request.requestSource } : {}),
      ...(params.request?.autoCause ? { autoCause: params.request.autoCause } : {}),
    });
  } else {
    closeCompactionActivity({
      sessionKey: params.sessionKey,
      outcome: compactionEdgeOutcome(params.state, params.reason),
    });
  }
  // The window just lost the skill bodies and note spans a hydrated search
  // inlined, and the compaction count only moves when the run ends: clear the
  // session's record now, so a search later in this run inlines them again
  // (search/hydrate/record.runtime.ts). Idempotent, so an edge recorded twice
  // for one compaction (an engine path over the direct one) clears once.
  if (params.state === "completed") {
    void forgetHydratedRecord(params.sessionKey);
    forgetRepoRulesTold(params.sessionKey);
    forgetInboxWritingGate(params.sessionKey);
    notifyNativeExecRepoCompaction(params.sessionKey);
    void armPostCompactionHold({ sessionKey: params.sessionKey, operationId: params.operationId }).catch(
      () => undefined,
    );
  }
  if (params.signalRunId && params.state !== "requested") {
    // Named for the chat, so its tab hears the frame whatever run carries it.
    const signalSessionKey = params.sessionKey?.trim() ? compactionBroadcastKey(params.sessionKey.trim()) : undefined;
    // Named as the chat's start names it, so a tab that hears the frame first
    // names the same card: the episode announced for the chat, else this edge's.
    const episodeId =
      (params.state === "running" ? readAnnouncedCompactionEpisodeId(params.sessionKey) : announcedBefore) ??
      params.operationId;
    emitCompactionActivity({
      runId: params.signalRunId,
      ...(params.state === "running"
        ? { phase: "start" as const }
        : { phase: "end" as const, completed: params.state === "completed" }),
      ...(signalSessionKey ? { sessionKey: signalSessionKey } : {}),
      episodeId,
    });
  }
  return result;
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

/**
 * Read, decide, write -- for one session, at boot.
 *
 * The call site is the gateway's stale active-run repair
 * (`recoverInterruptedRuns`), so this runs only for the sessions that repair
 * already walks: the ones a previous process left a run marker for. There is no
 * store-wide scan, and a session that shut down cleanly is never opened.
 *
 * Returns the number of repair entries written.
 */
export function reconcileInterruptedCompactionsForSession(params: {
  sessionKey: string;
  transcriptPath: string;
}): number {
  const edges = readCompactionStatusEdgesFromTranscriptTail(params.transcriptPath).map((edge) => ({
    episodeId: edge.operationId,
    state: edge.state,
  }));
  const repairs = reconcileInterruptedCompactions(edges);
  if (repairs.length === 0) {
    return 0;
  }
  return applyCompactionReconciliation({
    transcriptPath: params.transcriptPath,
    sessionKey: params.sessionKey,
    repairs,
  });
}
