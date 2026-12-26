import type { PlayerOneConfig } from "../../../config/config.js";
import { resolveStorePath, updateSessionStoreEntry } from "../../../config/sessions.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { isGatewayDraining } from "../../../process/command-queue.js";
import { resolveSessionAgentIds } from "../../agent-scope.js";
import { noteCompactionRefusedAtRestart } from "../../compaction-refused-at-restart.js";
import {
  liveSessionCompactionDeps,
  requestSessionCompaction,
  type CompactionRoute,
  type CompactorFallbackResult,
  type SessionCompactionDeps,
} from "../../compaction-request.js";
import type { CompactionRequestSource } from "../../compaction-status.js";
import { compactEmbeddedPiSession, type CompactEmbeddedPiSessionParams } from "../compact.js";

/**
 * The session's trigger crossed on its turn's last reply
 * (private-repo/1p/plans/session-compaction-strategies/sections/03-the-trigger.md#where-it-compacts).
 *
 * The compaction is a run that only compacts (run/compact-only.ts), asked of
 * the compaction service (agents/compaction-request.ts) as the turn's run
 * ends, so it waits on the session's lane straight behind the turn. The turn's
 * run returns its reply without waiting for the call, so every channel sends
 * the reply as soon as the run returns. The call is seconds behind the turn's
 * last request, on the same route, so the provider still reads that request
 * from its cache. A message sent meanwhile waits on the lane, as it does for
 * any run that only compacts. When that run makes no compaction, the separate
 * compactor makes one, as the turn's own compaction did before it moved here.
 *
 * The same queue takes a compaction the operator or the agent asked for while
 * the turn ran, when the turn ended or aborted before it could serve it at a
 * seam: the request keeps its source, so a press is never lost.
 *
 * A gateway that is stopping refuses the run, or cuts it short. The compaction
 * is then noted and asked for again after the next start
 * (agents/compaction-refused-at-restart.ts).
 */

const log = createSubsystemLogger("compaction/end-of-turn");

export type EndOfTurnCompactionParams = {
  sessionKey: string;
  /** The transcript the turn ran on: the last turn recorded for it is the one repeated. */
  sessionId: string;
  /** The model and account the turn's last reply came from, whose cache holds its request. */
  route: CompactionRoute;
  /** Who asked, for a compaction the turn did not serve; omitted, the session's trigger asked. */
  askedBy?: Exclude<CompactionRequestSource, "auto">;
  /** Pin ids confirmed at the `oc_subagents compact` gate for an agent-asked compaction. */
  confirmedPins?: readonly string[];
  /** The separate compactor for this session, as the turn would have called it. */
  compactor: Omit<CompactEmbeddedPiSessionParams, "operationId" | "requestSource" | "autoCause">;
};

export type EndOfTurnCompactionDeps = {
  request: typeof requestSessionCompaction;
  sessionDeps: typeof liveSessionCompactionDeps;
  compact: (params: CompactEmbeddedPiSessionParams) => Promise<{
    ok: boolean;
    compacted: boolean;
    reason?: string;
    result?: { tokensAfter?: number };
  }>;
  countCompaction: (params: { config: PlayerOneConfig | undefined; sessionKey: string }) => Promise<unknown>;
};

const liveDeps: EndOfTurnCompactionDeps = {
  request: requestSessionCompaction,
  sessionDeps: liveSessionCompactionDeps,
  compact: compactEmbeddedPiSession,
  countCompaction: ({ config, sessionKey }) =>
    updateSessionStoreEntry({
      storePath: resolveStorePath(config?.session?.store, {
        agentId: resolveSessionAgentIds({ sessionKey, config }).sessionAgentId,
      }),
      sessionKey,
      update: async (current) => ({ compactionCount: (current.compactionCount ?? 0) + 1, updatedAt: Date.now() }),
    }),
};

/**
 * Asks for the compaction. The run that only compacts is on the session's
 * lane before this returns. The promise settles with its outcome, logged, and
 * the turn's run must not wait for it: the compaction waits on the lane that
 * run still holds.
 */
export function queueEndOfTurnCompaction(
  params: EndOfTurnCompactionParams,
  deps: EndOfTurnCompactionDeps = liveDeps,
): Promise<void> {
  const origin = params.askedBy
    ? { requestSource: params.askedBy }
    : { requestSource: "auto" as const, autoCause: "trigger" as const };
  const fallback = async (episodeId: string): Promise<CompactorFallbackResult> => {
    const result = await deps.compact({
      ...params.compactor,
      operationId: episodeId,
      ...origin,
      ...(params.confirmedPins?.length ? { confirmedPins: params.confirmedPins } : {}),
    });
    return {
      ok: result.ok,
      compacted: result.ok && result.compacted,
      ...(result.result?.tokensAfter !== undefined ? { tokensAfter: result.result.tokensAfter } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    };
  };
  const sessionDeps: SessionCompactionDeps = {
    ...deps.sessionDeps({
      fallback,
      // A compaction like any other: whatever counts them sees it.
      onCompacted: async () => {
        await deps.countCompaction({ config: params.compactor.config, sessionKey: params.sessionKey });
      },
    }),
    // The turn this compaction follows has ended: it never joins one, and a
    // turn that started since compacts at its own trigger.
    offerToRunningTurn: () => ({ accepted: false, reason: "no_live_run" }),
  };
  const noteIfStopping = () => {
    if (isGatewayDraining()) {
      noteCompactionRefusedAtRestart({
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        source: origin.requestSource,
        ...(params.confirmedPins?.length ? { confirmedPins: params.confirmedPins } : {}),
        refusedAt: Date.now(),
      });
    }
  };
  log.info(
    `evt=compaction_end_of_turn_queued session=${params.sessionKey} source=${origin.requestSource} ` +
      `route=${params.route.provider}/${params.route.model}`,
  );
  return deps
    .request(
      {
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        source: origin.requestSource,
        ...("autoCause" in origin ? { autoCause: origin.autoCause } : {}),
        ...(params.confirmedPins?.length ? { confirmedPins: params.confirmedPins } : {}),
        route: params.route,
      },
      sessionDeps,
    )
    .then((outcome) => {
      log.info(
        `evt=compaction_end_of_turn outcome=${outcome.status} session=${params.sessionKey}` +
          ("by" in outcome ? ` by=${outcome.by}` : "") +
          ("reason" in outcome ? ` reason=${outcome.reason}` : ""),
      );
      // `declined`: the compactor ran and found nothing it could compact, which asking again would not change.
      if (outcome.status === "not_compacted" && !outcome.declined) {
        noteIfStopping();
      }
    })
    .catch((error: unknown) => {
      log.warn(
        `evt=compaction_end_of_turn outcome=failed session=${params.sessionKey} ` +
          `error=${error instanceof Error ? error.name : typeof error}`,
      );
      noteIfStopping();
    });
}
