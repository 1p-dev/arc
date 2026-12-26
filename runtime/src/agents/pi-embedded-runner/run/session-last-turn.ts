import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";

/**
 * What shaped each session's last turn, so a run that only compacts can start
 * as the session's next turn would (run/compact-only.ts).
 *
 * A turn's request is built from its run's parameters: the channel, the
 * sender, the extra system prompt the dispatch path composed, the skills
 * snapshot, the model, the account and the thinking level. The next turn of
 * the same chat is dispatched the same way and repeats them, which is why it
 * reads the previous turn's request from the provider's cache. A run that
 * only compacts takes them from here, so its request is that request too.
 *
 * Kept is everything that shapes the request, and nothing that belongs to one
 * message or one delivery: the prompt, its images and hidden entries, the
 * reply callbacks, the abort signal and the run id. The configuration is not
 * kept either: the run reads the live one, as the next turn would.
 *
 * What is left is plain data (strings, numbers, flags, the skills snapshot the
 * session's record already stores). It is kept here, newest first, for the
 * sessions this process has run, and on the session's row with its last
 * measured request at the end of a run (run/session-last-turn-store.ts), so a
 * run after a restart builds the same request.
 */
export type SessionLastTurn = Omit<RunEmbeddedPiAgentParams, (typeof PER_TURN_FIELDS)[number]>;

/** The fields that belong to one turn's input or delivery, never to the session's shape. */
const PER_TURN_FIELDS = [
  // Read live by the run that repeats the turn.
  "config",
  // The input itself, and the hidden entries written with it.
  "prompt",
  "images",
  "inputSystemEntry",
  "inputSystemEntries",
  "inboundSystemContext",
  "inboundSystemEntries",
  "inboundAttachmentPaths",
  "inboundReadGrants",
  "clientMessageId",
  // This turn's start id, minted by its run and never repeated (`sessions/turn-start-transcript.ts`).
  "turnStartId",
  // This hook turn's producer-stamped source id, belonging strictly to this webhook delivery (T-1210).
  "hookSourceId",
  // Verified inbound primary-operator user message flag: belongs strictly to this turn, never replayed on compaction.
  "primaryOperatorTurn",
  "operatorTypedText",
  "uiResponse",
  "replyToMessage",
  "suppressAssistantDisplay",
  "suppressLifecycleEvents",
  // This run's place in a fallback walk or a retry.
  "isFallbackRetry",
  "retriesOwnModel",
  // Whether this attempt is the operator's own router pick: read from the stored pin each turn, never kept, so no record
  // can grant the router connection after the pin changed.
  "operatorPickedModel",
  "resumeFailedTurn",
  "callerHasFallbacks",
  "callerNamesRule",
  // The account the route named as this turn began: the next turn reads its own route.
  "routeAccount",
  // Whether this run's own model leaves the chat's account as saved: decided for each run.
  "keepSessionAccount",
  "callerHasNextCandidate",
  "acceptsModelSwitch",
  // One answer to one message, on the account a card named.
  "onlyAccountId",
  "preDispatchFallbackTransition",
  "fallbackTransition",
  "allowTransientCooldownProbe",
  // Whether the pools could be read for this turn: read again by what repeats it.
  "poolStoreUnavailableFenced",
  "onModelRefusal",
  "authProfileProbe",
  "discardAbortedTurnWithoutReply",
  "deferAttemptTimeoutLifecycle",
  // This run's identity, lifetime and queue.
  "runId",
  "abortSignal",
  "withdrawSignal",
  "enqueue",
  "timeoutMs",
  "hasRepliedRef",
  "promptDryRun",
  "compactOnly",
  // Delivery and observation.
  "onTurnPersisted",
  "beforeSessionAccess",
  "onProviderPromptTokens",
  "shouldEmitToolResult",
  "shouldEmitToolOutput",
  "onPartialReply",
  "onAssistantMessageStart",
  "onBlockReply",
  "onBlockReplyFlush",
  "blockReplyBreak",
  "blockReplyChunking",
  "onReasoningStream",
  "onReasoningEnd",
  "onToolResult",
  "onAgentEvent",
  "onQueued",
  "onPreCompactionConfirmed",
  "onRunStarted",
] as const satisfies ReadonlyArray<keyof RunEmbeddedPiAgentParams>;

/** Sessions remembered at once; the oldest goes first. */
export const SESSION_LAST_TURN_LIMIT = 512;

const lastTurns = resolveGlobalSingleton(Symbol.for("player-one.sessionLastTurns"), () => ({
  bySessionKey: new Map<string, SessionLastTurn>(),
})).bySessionKey;

/** Pure. The session's shape from one run's parameters. */
export function toSessionLastTurn(params: RunEmbeddedPiAgentParams): SessionLastTurn {
  const shape: Record<string, unknown> = { ...params };
  for (const field of PER_TURN_FIELDS) {
    delete shape[field];
  }
  return shape as SessionLastTurn;
}

/** Whether a run is a turn of its session: not a dry run, a run that only compacts or an account probe. */
export function isSessionTurnRun(params: RunEmbeddedPiAgentParams): boolean {
  return Boolean(
    params.sessionKey?.trim() &&
    !params.promptDryRun &&
    !params.compactOnly &&
    params.authProfileProbe !== true &&
    params.inputSystemEntry?.type !== "pre-compaction-check",
  );
}

/**
 * Whether a turn's shape is the one its session's next turn repeats. A
 * heartbeat's is not: it runs in the agent's main session with a prompt of its
 * own, on a model of its own where one is set (infra/sentry-runner.ts), and
 * the turn after it is the operator's. Recording it would have a run that only
 * compacts, and idle, repeat the heartbeat's request instead of the operator's.
 */
export function isRepeatableSessionTurn(params: RunEmbeddedPiAgentParams): boolean {
  return isSessionTurnRun(params) && params.trigger !== "heartbeat";
}

/** Remembers a turn's shape for its session. Called once per run, as it is dispatched. */
export function recordSessionLastTurn(params: RunEmbeddedPiAgentParams): void {
  if (!isRepeatableSessionTurn(params)) {
    return;
  }
  const key = params.sessionKey!.trim();
  lastTurns.delete(key);
  lastTurns.set(key, toSessionLastTurn(params));
  while (lastTurns.size > SESSION_LAST_TURN_LIMIT) {
    const oldest = lastTurns.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    lastTurns.delete(oldest);
  }
}

/**
 * The newest last turn recorded under any of a session's keys (its canonical
 * key and the spellings its store keeps), or undefined when this process has
 * run none for it.
 */
export function readSessionLastTurn(sessionKeys: readonly string[]): SessionLastTurn | undefined {
  let found: { key: string; turn: SessionLastTurn } | undefined;
  for (const key of lastTurns.keys()) {
    if (sessionKeys.includes(key)) {
      // Map order is insertion order and a record moves to the end, so the last match is the newest.
      found = { key, turn: lastTurns.get(key)! };
    }
  }
  return found?.turn;
}

export function resetSessionLastTurnsForTests(): void {
  lastTurns.clear();
}
