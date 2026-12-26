import { isCliProxyRouterTrace } from "../../agents/providers/cliproxy-trace.js";
import {
  normaliseServedModelName,
  readInternalServedAccount,
  readInternalServedModel,
} from "../../agents/providers/served-model-capture.js";
import { resolveTurnPoolIdOfSession } from "../../agents/routing/session-pool-scope.js";
import { readHeldTurnUseContextOfSession } from "../../agents/turn-origin.js";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import { normalizeUsage, type UsageLike } from "../../agents/usage.js";
import { engramSleepSlugFromSessionKey, resolveEngramSleepRoutingProject } from "../../engram/sleep-routing-project.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { recordUsageEvent } from "./store.js";

// Agent turns, recorded into the same store as raw proxy calls (#430 layer 2).
//
// Until this existed the store only knew about external API keys, so the Usage
// page still had to re-parse every session transcript on disk to answer what an
// agent had spent. One event per persisted assistant message puts both kinds of
// traffic in one indexed place.
//
// Every turn is keyed by its transcript message id ALONE -- not by the session
// key, which is spelled differently by the live path (the store key) and the
// backfill (reconstructed from the file). Message ids are generated per entry
// and survive compaction rewrites, so the same key also stops a turn counting
// twice when both a live file and its archived generation hold it, and lets
// the same function serve live recording and historical import.

/** The parts of a transcript assistant message this needs. Loosely typed on purpose: it arrives as JSON. */
type TranscriptMessage = {
  role?: unknown;
  model?: unknown;
  responseModel?: unknown;
  responseId?: unknown;
  usage?: unknown;
  content?: unknown;
  timestamp?: unknown;
  routerTrace?: unknown;
  provider?: unknown;
};

function readCostTotal(usage: unknown): number {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
    return 0;
  }
  const cost = (usage as { cost?: unknown }).cost;
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) {
    return 0;
  }
  const total = (cost as { total?: unknown }).total;
  return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : 0;
}

function countToolCalls(content: unknown): number {
  if (!Array.isArray(content)) {
    return 0;
  }
  let count = 0;
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall") {
      count += 1;
    }
  }
  return count;
}

function readTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function resolveSleepRoutingProjectId(sessionKey: string): string | undefined {
  if (!engramSleepSlugFromSessionKey(sessionKey)) {
    return undefined;
  }
  try {
    const routing = resolveEngramSleepRoutingProject(sessionKey);
    return routing.kind === "project" ? routing.projectId : undefined;
  } catch {
    return undefined;
  }
}

function poolOfTurn(input: SessionTurnInput, sessionKey: string): { poolId?: string } {
  // The session's own run before the ambient scope: a run launched from inside another session's turn (an Engram sleep
  // the coordinator starts on that turn's event) runs in a scope that keeps the launching turn's pool. A backfill of an
  // older day is not the turn that is running now.
  const heldPoolId = input.now === undefined ? readHeldTurnUseContextOfSession(sessionKey)?.poolId : undefined;
  const knownPoolId = input.poolId?.trim() || heldPoolId || currentTurnUseScope()?.poolId;
  if (knownPoolId) {
    return { poolId: knownPoolId };
  }
  if (input.now !== undefined) {
    return {};
  }
  const projectId = resolveSleepRoutingProjectId(sessionKey);
  const poolId = resolveTurnPoolIdOfSession({
    sessionKey,
    ...(projectId ? { projectId } : {}),
  });
  return poolId ? { poolId } : {};
}

export type SessionTurnInput = {
  sessionKey: string;
  /** Durable transcript message id; doubles as the idempotency key. */
  messageId: string;
  message: unknown;
  channel?: string;
  /** The pool the turn was paid from, when the caller knows it; else its run's, the scope's, the session's own now. */
  poolId?: string;
  /** Overrides the message's own timestamp, for backfill from a known day. */
  now?: number;
};

/**
 * Record one completed agent turn, or do nothing.
 *
 * Returns false for anything that is not a billable assistant turn -- a user
 * message, a tool result, an assistant message the provider reported no usage
 * for -- and for a turn already recorded under this message id, so callers can
 * subscribe to every transcript update without filtering, and the backfill's
 * "turns recorded" count stays honest against live recording.
 */
export function recordSessionTurn(input: SessionTurnInput): boolean {
  const sessionKey = input.sessionKey.trim();
  const messageId = input.messageId.trim();
  if (!sessionKey || !messageId) {
    return false;
  }
  const message = input.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return false;
  }

  const typed = message as TranscriptMessage;
  if (typed.role !== "assistant") {
    return false;
  }

  const usage = normalizeUsage(typed.usage as UsageLike | undefined);
  const costUsd = readCostTotal(typed.usage);
  if (!usage && costUsd === 0) {
    return false;
  }

  const input_ = usage?.input ?? 0;
  const output = usage?.output ?? 0;
  const cacheRead = usage?.cacheRead ?? 0;
  const cacheWrite = usage?.cacheWrite ?? 0;
  // A turn that reports no tokens and no cost is not spend; recording it would
  // inflate the call count with entries nobody was billed for.
  if (input_ + output + cacheRead + cacheWrite === 0 && costUsd === 0) {
    return false;
  }

  const model = typeof typed.model === "string" && typed.model.trim() ? typed.model.trim() : "";
  if (!model) {
    return false;
  }

  // Spend is attributed to the agent that did the work. A session key without an
  // agent segment falls back to the key itself, so nothing is silently dropped.
  const agentId = parseAgentSessionKey(sessionKey)?.agentId?.trim() || sessionKey;
  // Internal served model (for Player One AI plan turns, kept off the message
  // object so it never reaches transcripts or clients), else responseModel
  // (for unmasked turns such as a customer's cliproxy router), else model.
  const servedModel = readInternalServedModel(typed) ?? normaliseServedModelName(typed.responseModel) ?? model;

  return recordUsageEvent({
    source: "session-turn",
    subjectId: agentId,
    sessionKey,
    model,
    servedModel,
    channel: input.channel,
    tokens: { input: input_, output, cacheRead, cacheWrite, costUsd },
    toolCalls: countToolCalls(typed.content),
    eventKey: `turn:${messageId}`,
    // Which router account served it (plan B-5c). The transcript is JSON from
    // disk, so the shape is checked again here and anything else is dropped.
    routerTrace: isCliProxyRouterTrace(typed.routerTrace)
      ? { authIndex: typed.routerTrace.authIndex, requestId: typed.routerTrace.requestId }
      : undefined,
    // The router the trace's auth index belongs to: an auth index is only unique within one router.
    ...(typeof typed.provider === "string" && typed.provider.trim() ? { routerProvider: typed.provider } : {}),
    // Which pool paid: given, else the one the session's running turn holds, else the turn's scope, else (a live turn
    // only: a backfill of an older day would label it with today's pool) the one the session's chat resolves now.
    ...poolOfTurn(input, sessionKey),
    // Which Arc account served it: kept in process memory beside the message, never on it, and stored hashed. A
    // backfill from disk, a harness turn and a turn on no Arc account have none.
    accountProfileId: readInternalServedAccount(typed),
    now: input.now ?? readTimestamp(typed.timestamp),
  });
}
