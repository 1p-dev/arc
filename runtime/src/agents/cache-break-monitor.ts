import { createSubsystemLogger, type SubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { assessCacheBreak, describeCallTrigger, type ModelCallUsage } from "./cache-break-decision.js";
import { normalizeUsage, type UsageLike } from "./usage.js";

/**
 * The effects half of the cache-break warning: the previous call of each
 * session, and the one `evt=cache-break` line when `assessCacheBreak` says a
 * call lost the cache. Fed by the embedded runner's `message_end` handler,
 * which sees every input before a call and every assistant message after one.
 */

export const CACHE_BREAK_EVENT = "cache-break";
/** Sessions remembered at once; the least recently seen goes first. */
export const CACHE_BREAK_MAX_SESSIONS = 512;

type SessionCacheState = {
  last?: ModelCallUsage;
  /** The kind of the newest input since the last call. */
  trigger?: string;
  /** The route's cache lifetime, set by the run (`run/attempt.ts`). */
  lifetime?: number | "none" | "unknown";
};

// On a global singleton: the shipped bundle is code-split, and a module
// evaluated twice would give each copy half the sessions.
const sessions = resolveGlobalSingleton(
  Symbol.for("player-one.agents.cache-break-monitor.sessions"),
  () => new Map<string, SessionCacheState>(),
);

let log: SubsystemLogger | undefined;
function logger(): SubsystemLogger {
  log ??= createSubsystemLogger(CACHE_BREAK_EVENT);
  return log;
}

/** Re-inserts the session as the newest, then drops the oldest past the cap. */
function touch(sessionKey: string): SessionCacheState {
  const state = sessions.get(sessionKey) ?? {};
  sessions.delete(sessionKey);
  sessions.set(sessionKey, state);
  while (sessions.size > CACHE_BREAK_MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    sessions.delete(oldest);
  }
  return state;
}

/** A non-assistant message ended: remember its kind as the next call's trigger. */
/** The run tells the monitor how long its route keeps a prompt in the cache (`resolvePromptCacheLifetime`). */
export function noteCacheLifetime(sessionKey: string | undefined, lifetime: number | "none" | "unknown"): void {
  if (!sessionKey) {
    return;
  }
  touch(sessionKey).lifetime = lifetime;
}

export function noteCacheBreakInput(sessionKey: string | undefined, message: unknown): void {
  const trigger = sessionKey ? describeCallTrigger(message) : undefined;
  if (!sessionKey || !trigger) {
    return;
  }
  touch(sessionKey).trigger = trigger;
}

type AssistantLike = {
  api?: unknown;
  provider?: unknown;
  model?: unknown;
  usage?: unknown;
  timestamp?: unknown;
};

/** An assistant message ended: compare its usage with the session's previous call. */
export function observeModelCallUsage(params: {
  sessionKey: string | undefined;
  message: unknown;
  now?: () => number;
}): void {
  if (!params.sessionKey || !params.message || typeof params.message !== "object") {
    return;
  }
  const message = params.message as AssistantLike;
  const usage = normalizeUsage(message.usage as UsageLike | undefined);
  const input = usage?.input ?? 0;
  const cacheRead = usage?.cacheRead ?? 0;
  const cacheWrite = usage?.cacheWrite ?? 0;
  const promptTokens = input + cacheRead + cacheWrite;
  if (promptTokens <= 0) {
    // A failed call with no usage: keep the previous call to compare against.
    return;
  }
  const endedAt = (params.now ?? Date.now)();
  const startedAt =
    typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : endedAt;
  const current: ModelCallUsage = {
    provider: typeof message.provider === "string" ? message.provider : "",
    model: typeof message.model === "string" ? message.model : "",
    promptTokens,
    cacheRead,
    cacheWrite,
    startedAt,
    endedAt,
  };
  const state = touch(params.sessionKey);
  const decision = assessCacheBreak({
    previous: state.last,
    current,
    anthropic: message.api === "anthropic-messages",
    ...(state.lifetime !== undefined ? { lifetime: state.lifetime } : {}),
  });
  const trigger = state.trigger ?? "unknown";
  state.last = current;
  state.trigger = undefined;
  if (decision.kind !== "break") {
    return;
  }
  logger().warn(
    `evt=${CACHE_BREAK_EVENT} session=${params.sessionKey} model=${current.provider}/${current.model}` +
      ` prevPromptTokens=${decision.previousPromptTokens} cacheRead=${decision.cacheRead}` +
      ` cacheWrite=${decision.cacheWrite} sinceS=${decision.secondsSincePrevious} trigger=${trigger}`,
  );
}

export const __testing = {
  reset(): void {
    sessions.clear();
    log = undefined;
  },
  /** Only the `warn` a test reads; the rest of the logger is never called here. */
  setLoggerForTest(logger: Pick<SubsystemLogger, "warn">): void {
    log = { ...createSubsystemLogger(CACHE_BREAK_EVENT), warn: logger.warn };
  },
  sessionCount(): number {
    return sessions.size;
  },
};
