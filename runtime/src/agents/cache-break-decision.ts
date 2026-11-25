import { isTypedSystemEntry, readSystemEntryType } from "../sessions/system-entry-reader.js";
import { isRedeliveredContextMessage } from "./system-message-context.js";

/**
 * Did this Anthropic call lose the prompt cache the previous call of its
 * session had written? A pure decision over the two calls' usage, so a test
 * sets every number and instant (A-1125-69, the prompt-cache sweep).
 *
 * Anthropic caches tools -> system -> messages, and the ruling of 2026-09-11
 * keeps everything that changes between turns out of the cached prefix. When
 * something moves it anyway, the only sign is a call that reads far less from
 * the cache than the previous one sent; this names that call. A compaction
 * rewrites the history and breaks the cache by design, so a prompt that shrank
 * is not counted (CACHE_BREAK_SHRUNK_PROMPT_RATIO), and neither is a route that
 * caches nothing; the window is the route's own cache lifetime.
 */

/** Anthropic's default cache lifetime, for a route whose own is unknown: a longer gap expires it, which is no break. */
export const CACHE_BREAK_WINDOW_MS = 5 * 60 * 1000;
/**
 * A previous prompt below this never had a cache worth reading: Anthropic
 * caches nothing under a model's minimum (1024 to 4096 tokens), so a short
 * side call would warn on every turn.
 */
export const CACHE_BREAK_MIN_PREVIOUS_PROMPT_TOKENS = 4096;

export type ModelCallUsage = {
  provider: string;
  model: string;
  /** input + cacheRead + cacheWrite. */
  promptTokens: number;
  cacheRead: number;
  cacheWrite: number;
  /** ms epoch the call started. */
  startedAt: number;
  /** ms epoch the call ended. */
  endedAt: number;
};

export type CacheBreakDecision =
  | { kind: "none" }
  | {
      kind: "break";
      previousPromptTokens: number;
      cacheRead: number;
      cacheWrite: number;
      secondsSincePrevious: number;
    };

/**
 * A prompt that shrank this much since the previous call was compacted or trimmed, which re-writes the cache by design:
 * every compaction path (in a run, between runs, the cache call) ends there, so this needs no hook of its own. A real
 * break re-sends a prompt the same size or bigger.
 */
export const CACHE_BREAK_SHRUNK_PROMPT_RATIO = 0.6;

export function assessCacheBreak(params: {
  previous: ModelCallUsage | undefined;
  current: ModelCallUsage;
  /** Whether the current call went to Anthropic's Messages API. */
  anthropic: boolean;
  /**
   * How long the route keeps a prompt in its cache (`resolvePromptCacheLifetime`): a gap longer than that expired it,
   * and a route that caches nothing ("none", the operator's `cacheRetention`) never breaks. Unknown: the 5 minutes.
   */
  lifetime?: number | "none" | "unknown";
}): CacheBreakDecision {
  const { previous, current } = params;
  if (!params.anthropic || !previous || params.lifetime === "none") {
    return { kind: "none" };
  }
  if (current.promptTokens < previous.promptTokens * CACHE_BREAK_SHRUNK_PROMPT_RATIO) {
    return { kind: "none" };
  }
  if (previous.provider !== current.provider || previous.model !== current.model) {
    return { kind: "none" };
  }
  if (previous.promptTokens < CACHE_BREAK_MIN_PREVIOUS_PROMPT_TOKENS) {
    return { kind: "none" };
  }
  const gapMs = current.startedAt - previous.endedAt;
  const windowMs = typeof params.lifetime === "number" && params.lifetime > 0 ? params.lifetime : CACHE_BREAK_WINDOW_MS;
  if (!Number.isFinite(gapMs) || gapMs > windowMs) {
    return { kind: "none" };
  }
  if (current.cacheRead * 2 >= previous.promptTokens) {
    return { kind: "none" };
  }
  return {
    kind: "break",
    previousPromptTokens: previous.promptTokens, // secret-scan-ok
    cacheRead: current.cacheRead,
    cacheWrite: current.cacheWrite,
    // A call can start before the previous one's end was recorded (a parallel
    // side call); that is no gap at all.
    secondsSincePrevious: Math.max(0, Math.round(gapMs / 1000)),
  };
}

/**
 * The kind of input a message is, as the trigger of the model call after it:
 * `system:<type>` for a system entry, `toolResult:<tool>`, `user`, or
 * `custom:<type>`. Undefined for the runtime's re-delivered context (the
 * trailing context, pinned files, a context notice), which rides along with
 * an input rather than starting a call, and for an assistant message. Never
 * any of the message's content.
 */
export function describeCallTrigger(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || isRedeliveredContextMessage(message)) {
    return undefined;
  }
  const record = message as Record<string, unknown>;
  if (isTypedSystemEntry(message)) {
    return `system:${readSystemEntryType(message) ?? "untyped"}`;
  }
  switch (record.role) {
    case "toolResult":
      return typeof record.toolName === "string" && record.toolName ? `toolResult:${record.toolName}` : "toolResult";
    case "user":
      return "user";
    case "custom":
      return typeof record.customType === "string" && record.customType ? `custom:${record.customType}` : "custom";
    default:
      return undefined;
  }
}
