import { isSessionCompacting } from "../gateway/session-activity.js";
import { canonicalSessionKeyForBroadcast } from "../gateway/session-utils.lookup.js";
import { emitChatCompactionEnd, emitChatCompactionStart } from "../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  type CompactionAutoCause,
  type CompactionRequestSource,
  type CompactionStatusState,
  isNeedlessCompactionSkip,
} from "./compaction-status.js";

// A chat's compaction, announced to its clients: `chat.compaction.start` when
// an episode opens and `chat.compaction.end` once when it closes, whatever
// started it (the operator, the agent, the trigger, an overflow, idle) and
// however it ends. The chat settings modal's "Compact now" and its list read
// them; the chat refreshes its history on them (ui/src/hooks/useChatSync.ts).
//
// An episode the compaction service latched for a request
// (`requestSessionCompaction`) is held by that request: it may run the call,
// fall back to the separate compactor, and write more than one terminal entry,
// and only the request knows its outcome, so only the request closes it. Any
// other episode opens at its first `requested` or `running` edge (or the
// attempt's call signal) and closes at its first terminal edge; the
// executor's own exit closes one that wrote none.

const log = createSubsystemLogger("compaction/activity");

export type ChatCompactionStartPayload = {
  sessionKey: string;
  episodeId: string;
  /** Who asked, where the opening edge knows: the request's source. */
  requestSource?: CompactionRequestSource;
  /** With `auto`: why the runtime asked. */
  autoCause?: CompactionAutoCause;
};

export type ChatCompactionEndPayload = {
  sessionKey: string;
  /** The id the start named. */
  episodeId: string;
  completed: boolean;
  /** Nothing needed compacting: not a failure to report. */
  benign?: true;
  /** Why it did not complete: the skip or failure reason, else the state it ended in. */
  reason?: string;
};

export type CompactionActivityOutcome = { completed: boolean; benign?: boolean; reason?: string };

/** Pure. What a terminal status edge says of how its episode ended. */
export function compactionEdgeOutcome(state: CompactionStatusState, reason?: string): CompactionActivityOutcome {
  if (state === "completed") {
    return { completed: true };
  }
  return {
    completed: false,
    ...(state === "skipped" && isNeedlessCompactionSkip(reason) ? { benign: true } : {}),
    reason: reason ?? state,
  };
}

type AnnouncedEpisode = { episodeId: string; heldByRequest: boolean; broadcastKey: string };

function announced(): Map<string, AnnouncedEpisode> {
  return resolveGlobalSingleton(
    Symbol.for("g1.compaction.announcedEpisodes"),
    () => new Map<string, AnnouncedEpisode>(),
  );
}

/** The canonical key clients filter on; the key as given where it cannot be resolved. */
function broadcastKeyOf(sessionKey: string): string {
  try {
    return canonicalSessionKeyForBroadcast(sessionKey) ?? sessionKey;
  } catch {
    return sessionKey;
  }
}

function publishEnd(entry: AnnouncedEpisode, outcome: CompactionActivityOutcome): void {
  const payload: ChatCompactionEndPayload = {
    sessionKey: entry.broadcastKey,
    episodeId: entry.episodeId,
    completed: outcome.completed,
    ...(!outcome.completed && outcome.benign ? { benign: true as const } : {}),
    ...(!outcome.completed && outcome.reason ? { reason: outcome.reason } : {}),
  };
  emitChatCompactionEnd(entry.broadcastKey, payload);
}

/**
 * Announces an episode of the session, once. A second open while one is
 * announced is the same compaction going on (the executor's edges after the
 * attempt's call signal, or after the service's latch) and publishes nothing.
 * An announced episode no longer latched, and held by no request, was left
 * open by a path that cleared the latch without a terminal edge: it is closed
 * first, so a new compaction always shows.
 */
export function openCompactionActivity(params: {
  sessionKey: string | undefined;
  episodeId: string;
  heldByRequest?: boolean;
  requestSource?: CompactionRequestSource;
  autoCause?: CompactionAutoCause;
}): void {
  const key = params.sessionKey?.trim();
  if (!key) {
    return;
  }
  const map = announced();
  const existing = map.get(key);
  if (existing) {
    if (existing.heldByRequest || isSessionCompacting(key)) {
      return;
    }
    map.delete(key);
    publishEnd(existing, { completed: false, reason: "interrupted" });
  }
  const broadcastKey = broadcastKeyOf(key);
  map.set(key, { episodeId: params.episodeId, heldByRequest: params.heldByRequest === true, broadcastKey });
  const payload: ChatCompactionStartPayload = {
    sessionKey: broadcastKey,
    episodeId: params.episodeId,
    ...(params.requestSource ? { requestSource: params.requestSource } : {}),
    ...(params.requestSource === "auto" && params.autoCause ? { autoCause: params.autoCause } : {}),
  };
  try {
    emitChatCompactionStart(broadcastKey, payload);
  } catch (error) {
    log.warn(`evt=compaction_activity_start_failed error=${error instanceof Error ? error.name : typeof error}`);
  }
}

/**
 * Closes the session's announced episode, once. `byRequest` is the request
 * that holds it; anything else leaves a held episode open for its request.
 */
export function closeCompactionActivity(params: {
  sessionKey: string | undefined;
  outcome: CompactionActivityOutcome;
  byRequest?: boolean;
  /** Close only the episode announced under this id: an executor's exit closes its own, never another's. */
  episodeId?: string;
}): void {
  const key = params.sessionKey?.trim();
  if (!key) {
    return;
  }
  const map = announced();
  const existing = map.get(key);
  if (
    !existing ||
    (existing.heldByRequest && params.byRequest !== true) ||
    (params.episodeId !== undefined && existing.episodeId !== params.episodeId)
  ) {
    return;
  }
  map.delete(key);
  try {
    publishEnd(existing, params.outcome);
  } catch (error) {
    log.warn(`evt=compaction_activity_end_failed error=${error instanceof Error ? error.name : typeof error}`);
  }
}

export function resetCompactionActivityForTest(): void {
  announced().clear();
}
