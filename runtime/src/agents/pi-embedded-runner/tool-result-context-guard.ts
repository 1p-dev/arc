import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { sanitizeToolCallId } from "../tool-call-id.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "../usage.js";
import { log as embeddedLog } from "./logger.js";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  type MessageCharEstimateCache,
  createMessageCharEstimateCache,
  estimateContextChars,
  estimateMessageCharsCached,
  getToolResultText,
  isToolResultMessage,
} from "./tool-result-char-estimator.js";

// The guard is a last-resort safety net under demand-driven compaction
// (private-repo/1p/plans/compaction/sections/02-the-trigger.md), not a budget the chat
// is managed to. Every trim rewrites history deep in the conversation, which
// throws away the provider's prefix cache from that point on, so it trims only
// when the request would really not fit, and then in one step (#783).
//
// Trim when the projected request passes this share of the model's window. The
// remaining tenth is room for the reply and for the estimate's error.
export const CONTEXT_GUARD_TRIM_THRESHOLD_RATIO = 0.9;
// When it trims, trim in one pass down to this share of the threshold (54% of
// the window), so the history changes once and then stays byte-identical while
// the chat grows back, instead of losing one more tool result on every call.
export const CONTEXT_GUARD_TRIM_TARGET_RATIO = 0.6;
// A measured projection this far from the honest estimate is measuring some
// other request (a compaction or a rewrite in between) and is not used.
const MIN_PLAUSIBLE_MEASURED_TO_ESTIMATE = 0.5;
const MAX_PLAUSIBLE_MEASURED_TO_ESTIMATE = 2;
// One tool result may carry up to one character per window token. This is the
// old `2 chars/token x half the window` cap, unchanged.
const SINGLE_TOOL_RESULT_CHARS_PER_WINDOW_TOKEN = 1;
// Bound on sessions whose trim position is remembered.
const MAX_REMEMBERED_TRIM_POSITIONS = 512;

export const CONTEXT_LIMIT_TRUNCATION_NOTICE = "[truncated: output exceeded context limit]";
const CONTEXT_LIMIT_TRUNCATION_SUFFIX = `\n${CONTEXT_LIMIT_TRUNCATION_NOTICE}`;

export const PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER = "[compacted: tool output removed to free context]";

export const PREEMPTIVE_CONTEXT_OVERFLOW_MESSAGE =
  "Preemptive context overflow: estimated context size exceeds safe threshold during tool loop";

export class PreemptiveContextOverflowError extends Error {
  readonly code = "PREEMPTIVE_CONTEXT_OVERFLOW";

  constructor() {
    super(PREEMPTIVE_CONTEXT_OVERFLOW_MESSAGE);
    this.name = "PreemptiveContextOverflowError";
  }
}

export function isPreemptiveContextOverflowError(value: unknown): value is PreemptiveContextOverflowError {
  return (
    value instanceof PreemptiveContextOverflowError ||
    (value !== null &&
      typeof value === "object" &&
      (value as { code?: unknown }).code === "PREEMPTIVE_CONTEXT_OVERFLOW")
  );
}

type GuardableTransformContext = (
  messages: AgentMessage[],
  signal: AbortSignal,
) => AgentMessage[] | Promise<AgentMessage[]>;

type GuardableAgent = object;

type GuardableAgentRecord = {
  transformContext?: GuardableTransformContext;
};

function truncateTextToBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }

  if (maxChars <= 0) {
    return CONTEXT_LIMIT_TRUNCATION_NOTICE;
  }

  const bodyBudget = Math.max(0, maxChars - CONTEXT_LIMIT_TRUNCATION_SUFFIX.length);
  if (bodyBudget <= 0) {
    return CONTEXT_LIMIT_TRUNCATION_NOTICE;
  }

  let cutPoint = bodyBudget;
  const newline = text.lastIndexOf("\n", bodyBudget);
  if (newline > bodyBudget * 0.7) {
    cutPoint = newline;
  }

  return text.slice(0, cutPoint) + CONTEXT_LIMIT_TRUNCATION_SUFFIX;
}

function replaceToolResultText(msg: AgentMessage, text: string): AgentMessage {
  const content = (msg as { content?: unknown }).content;
  const replacementContent = typeof content === "string" || content === undefined ? text : [{ type: "text", text }];

  const sourceRecord = msg as unknown as Record<string, unknown>;
  const { details: _details, ...rest } = sourceRecord;
  return {
    ...rest,
    content: replacementContent,
  } as AgentMessage;
}

function copyMessageForProviderContext(msg: AgentMessage): AgentMessage {
  return {
    ...(msg as unknown as Record<string, unknown>),
  } as unknown as AgentMessage;
}

function truncateToolResultToChars(msg: AgentMessage, maxChars: number, cache: MessageCharEstimateCache): AgentMessage {
  if (!isToolResultMessage(msg)) {
    return msg;
  }

  const estimatedChars = estimateMessageCharsCached(msg, cache);
  if (estimatedChars <= maxChars) {
    return msg;
  }

  const rawText = getToolResultText(msg);
  if (!rawText) {
    return replaceToolResultText(msg, CONTEXT_LIMIT_TRUNCATION_NOTICE);
  }

  const truncatedText = truncateTextToBudget(rawText, maxChars);
  return replaceToolResultText(msg, truncatedText);
}

/**
 * Where the guard has trimmed to: every tool result up to and including this
 * one goes out as the placeholder. Remembered per session so that the next
 * call, and the next turn's new attempt, resend exactly the same history bytes
 * rather than re-deciding from scratch.
 */
export type TrimPosition = {
  cutKey: string;
  /** When the cut last moved. A usage measured before it sized a larger request. */
  advancedAt: number;
};

// `null` records that the session has no cut, so a stale durable copy is not
// loaded over a cut this process has already dropped.
const trimPositionsBySession = new Map<string, TrimPosition | null>();

/** Tests only: forget every remembered trim position. */
export function resetToolResultContextGuardStateForTest(): void {
  trimPositionsBySession.clear();
}

/** The cut this process holds for a session, for the attempt to persist when it ends. */
export function rememberedTrimPosition(sessionId: string): TrimPosition | undefined {
  return trimPositionsBySession.get(sessionId) ?? undefined;
}

function rememberTrimPosition(sessionId: string, position: TrimPosition | undefined): void {
  trimPositionsBySession.delete(sessionId);
  trimPositionsBySession.set(sessionId, position ?? null);
  while (trimPositionsBySession.size > MAX_REMEMBERED_TRIM_POSITIONS) {
    const oldest = trimPositionsBySession.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    trimPositionsBySession.delete(oldest);
  }
}

function toolResultCutKey(msg: AgentMessage, index: number): string {
  const record = msg as { toolCallId?: unknown; tool_call_id?: unknown };
  const id =
    typeof record.toolCallId === "string" && record.toolCallId
      ? record.toolCallId
      : typeof record.tool_call_id === "string" && record.tool_call_id
        ? record.tool_call_id
        : undefined;
  // History only grows between compactions, so an index names the same legacy
  // result on every call; a compaction drops the cut either way.
  //
  // The id is keyed in its strict form. A history loaded at the start of a run
  // carries ids already rewritten for strict providers (Anthropic's
  // `toolu_01...` becomes `toolu01...`), while a result made earlier in the
  // same run still has its raw id. Keyed raw, a cut on such a result was lost
  // on the next run and the whole history went out again (#82).
  return id ? `id:${sanitizeToolCallId(id, "strict")}` : `index:${index}`;
}

function findCutIndex(messages: AgentMessage[], cutKey: string): number {
  for (let i = 0; i < messages.length; i++) {
    if (isToolResultMessage(messages[i]) && toolResultCutKey(messages[i], i) === cutKey) {
      return i;
    }
  }
  return -1;
}

/** Replace one tool result with the placeholder when that shrinks it. Returns the characters freed. */
function replaceWithPlaceholder(messages: AgentMessage[], index: number, cache: MessageCharEstimateCache): number {
  const msg = messages[index];
  const before = estimateMessageCharsCached(msg, cache);
  if (before <= PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER.length) {
    return 0;
  }
  const compacted = replaceToolResultText(msg, PREEMPTIVE_TOOL_RESULT_COMPACTION_PLACEHOLDER);
  const after = estimateMessageCharsCached(compacted, cache);
  if (after >= before) {
    return 0;
  }
  messages[index] = compacted;
  return before - after;
}

type GuardModel = { provider: string; id: string };

type CalibrationAnchor = {
  /** Index of the assistant message whose usage measured the request before it. */
  index: number;
  promptTokens: number;
  timestamp?: number;
};

function readTimestamp(msg: AgentMessage): number | undefined {
  const value = (msg as { timestamp?: unknown }).timestamp;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The newest provider measurement of this chat on this model: the assistant
 * reply whose usage (`input + cacheRead + cacheWrite`) is the exact size of the
 * request that produced it, in the model's own tokens.
 *
 * None when the newest measured reply came from another model (another
 * tokenizer and prompt), or predates a compaction or branch summary (it sized
 * a history that is no longer sent).
 */
function findCalibrationAnchor(messages: AgentMessage[], model: GuardModel | undefined): CalibrationAnchor | undefined {
  if (!model) {
    return undefined;
  }
  let latestSummaryAt: number | undefined;
  for (const msg of messages) {
    const role = (msg as { role?: unknown }).role;
    if (role === "compactionSummary" || role === "branchSummary") {
      const at = readTimestamp(msg);
      latestSummaryAt = at === undefined ? Number.POSITIVE_INFINITY : Math.max(latestSummaryAt ?? at, at);
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; provider?: unknown; model?: unknown; usage?: unknown };
    if (msg.role !== "assistant") {
      continue;
    }
    const usage =
      msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage) ? (msg.usage as UsageLike) : undefined;
    const promptTokens = derivePromptTokens(normalizeUsage(usage)); // secret-scan-ok -- token count
    if (promptTokens === undefined) {
      // A failed or aborted call measured nothing; an older reply still did.
      continue;
    }
    if (msg.provider !== model.provider || msg.model !== model.id) {
      return undefined;
    }
    const timestamp = readTimestamp(messages[i]);
    if (latestSummaryAt !== undefined && (timestamp === undefined || timestamp <= latestSummaryAt)) {
      return undefined;
    }
    return { index: i, promptTokens, ...(timestamp !== undefined ? { timestamp } : {}) };
  }
  return undefined;
}

type ContextProjection = {
  tokens: number;
  source: "measured" | "estimated";
};

/**
 * The size of the request about to go out, in the model's tokens.
 *
 * Measured when possible: the previous reply's usage is the true size of
 * almost the whole request, so only what was appended since is estimated.
 * Otherwise the honest estimate: the fixed prompt plus the characters that are
 * sent, at the model's characters-per-token ratio.
 */
function projectRequestTokens(params: {
  messages: AgentMessage[];
  cache: MessageCharEstimateCache;
  charsPerToken: number;
  fixedPromptTokens: number;
  anchor: CalibrationAnchor | undefined;
  cutAdvancedAt: number | undefined;
  /** When a cut that can no longer be resent last moved. */
  lostCutAdvancedAt: number | undefined;
}): ContextProjection {
  const { messages, cache, charsPerToken, anchor } = params;
  const estimatedTokens = params.fixedPromptTokens + Math.ceil(estimateContextChars(messages, cache) / charsPerToken); // secret-scan-ok
  const estimated: ContextProjection = { tokens: estimatedTokens, source: "estimated" };
  if (!anchor) {
    return estimated;
  }
  if (
    params.cutAdvancedAt !== undefined &&
    (anchor.timestamp === undefined || anchor.timestamp < params.cutAdvancedAt)
  ) {
    return estimated;
  }
  // A reply measured while a lost cut was in force sized a trimmed request,
  // smaller than the one about to go out by everything the cut had removed.
  // Trusting it once projected 500k for a 1.08M request (#82).
  if (
    params.lostCutAdvancedAt !== undefined &&
    (anchor.timestamp === undefined || anchor.timestamp >= params.lostCutAdvancedAt)
  ) {
    return estimated;
  }
  const appendedTokens = Math.ceil(estimateContextChars(messages.slice(anchor.index), cache) / charsPerToken);
  const measuredTokens = anchor.promptTokens + appendedTokens; // secret-scan-ok -- token count
  const ratio = measuredTokens / Math.max(1, estimatedTokens);
  if (ratio < MIN_PLAUSIBLE_MEASURED_TO_ESTIMATE || ratio > MAX_PLAUSIBLE_MEASURED_TO_ESTIMATE) {
    return estimated;
  }
  return { tokens: measuredTokens, source: "measured" };
}

type GuardTrim = {
  replaced: number;
  freedChars: number;
  freedTokens: number;
  projection: ContextProjection;
  projectedAfterTokens: number;
};

function createBoundedProviderContext(params: {
  messages: AgentMessage[];
  maxSingleToolResultChars: number;
  trimThresholdTokens: number;
  trimTargetTokens: number;
  charsPerToken: number;
  fixedPromptTokens: number;
  model: GuardModel | undefined;
  position: TrimPosition | undefined;
  now: () => number;
  estimateCache: MessageCharEstimateCache;
}): { messages: AgentMessage[]; position: TrimPosition | undefined; trim?: GuardTrim } {
  const { maxSingleToolResultChars, estimateCache, charsPerToken } = params;
  const messages = params.messages.map(copyMessageForProviderContext);

  // Ensure each tool result has an upper bound before considering total context usage.
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!isToolResultMessage(message)) {
      continue;
    }
    const truncated = truncateToolResultToChars(message, maxSingleToolResultChars, estimateCache);
    messages[i] = truncated;
  }

  // Resend the trims already made, byte for byte, so the cached prefix holds.
  let position = params.position;
  let cutIndex = -1;
  let lostCutAdvancedAt: number | undefined;
  if (position) {
    cutIndex = findCutIndex(messages, position.cutKey);
    if (cutIndex < 0) {
      // The trimmed results are gone (compacted away): nothing to resend.
      lostCutAdvancedAt = position.advancedAt;
      position = undefined;
    }
    for (let i = 0; i <= cutIndex; i++) {
      if (isToolResultMessage(messages[i])) {
        replaceWithPlaceholder(messages, i, estimateCache);
      }
    }
  }

  const projection = projectRequestTokens({
    messages,
    cache: estimateCache,
    charsPerToken,
    fixedPromptTokens: params.fixedPromptTokens,
    anchor: findCalibrationAnchor(messages, params.model),
    cutAdvancedAt: position?.advancedAt,
    lostCutAdvancedAt,
  });
  if (projection.tokens <= params.trimThresholdTokens) {
    return { messages, position };
  }

  // Over the threshold: trim oldest-first, in one pass, down to the target.
  let freedChars = 0;
  let replaced = 0;
  let newCutIndex = cutIndex;
  for (let i = cutIndex + 1; i < messages.length; i++) {
    if (!isToolResultMessage(messages[i])) {
      continue;
    }
    const freed = replaceWithPlaceholder(messages, i, estimateCache);
    newCutIndex = i;
    if (freed > 0) {
      freedChars += freed;
      replaced += 1;
    }
    if (projection.tokens - Math.ceil(freedChars / charsPerToken) <= params.trimTargetTokens) {
      break;
    }
  }
  if (replaced === 0) {
    // Only results too small to shrink were left: nothing was rewritten.
    return { messages, position };
  }
  position = { cutKey: toolResultCutKey(messages[newCutIndex], newCutIndex), advancedAt: params.now() };
  const freedTokens = Math.ceil(freedChars / charsPerToken);
  return {
    messages,
    position,
    trim: {
      replaced,
      freedChars,
      freedTokens,
      projection,
      projectedAfterTokens: Math.max(0, projection.tokens - freedTokens),
    },
  };
}

export function installToolResultContextGuard(params: {
  agent: GuardableAgent;
  contextWindowTokens: number;
  /** The model the requests go to. Only its own usage calibrates the size. */
  model?: GuardModel;
  /** That model's characters per token (`resolveCompactionCharsPerToken`). */
  charsPerToken?: number;
  /** System prompt and tool schemas in tokens, for the estimate used before any measurement exists. */
  fixedPromptTokens?: () => number;
  /** Remembers the trim position across attempts, so a new turn resends the same history bytes. */
  sessionId?: string;
  /**
   * The cut the session's transcript last recorded, read when this process
   * holds none for the session: after a gateway restart, the cut is resent
   * rather than the whole history.
   */
  loadPersistedPosition?: () => TrimPosition | undefined;
  /** Compatibility only. This guard no longer preempts provider overflow confirmation. */
  allowProviderOverflowConfirmation?: () => boolean;
  onContextEstimate?: (estimate: {
    messages: AgentMessage[];
    estimatedContextChars: number;
    estimateCache: MessageCharEstimateCache;
  }) => void;
  now?: () => number;
  logger?: { warn: (message: string) => void };
}): () => void {
  const contextWindowTokens = Math.max(1, Math.floor(params.contextWindowTokens));
  const trimThresholdTokens = Math.max(1, Math.floor(contextWindowTokens * CONTEXT_GUARD_TRIM_THRESHOLD_RATIO));
  const trimTargetTokens = Math.max(1, Math.floor(trimThresholdTokens * CONTEXT_GUARD_TRIM_TARGET_RATIO));
  const maxSingleToolResultChars = Math.max(
    1_024,
    Math.floor(contextWindowTokens * SINGLE_TOOL_RESULT_CHARS_PER_WINDOW_TOKEN),
  );
  const charsPerToken =
    typeof params.charsPerToken === "number" && Number.isFinite(params.charsPerToken) && params.charsPerToken > 0
      ? params.charsPerToken
      : CHARS_PER_TOKEN_ESTIMATE;
  const now = params.now ?? Date.now;
  const logger = params.logger ?? embeddedLog;
  const sessionId = params.sessionId?.trim() || undefined;
  if (sessionId && params.loadPersistedPosition && !trimPositionsBySession.has(sessionId)) {
    rememberTrimPosition(sessionId, params.loadPersistedPosition());
  }
  // Without a session the position lives only as long as this attempt.
  let localPosition: TrimPosition | undefined;
  // Agent.transformContext is private in pi-coding-agent, so access it via a
  // narrow runtime view to keep callsites type-safe while preserving behavior.
  const mutableAgent = params.agent as GuardableAgentRecord;
  const originalTransformContext = mutableAgent.transformContext;
  const estimateCache = createMessageCharEstimateCache();

  mutableAgent.transformContext = (async (messages: AgentMessage[], signal: AbortSignal) => {
    const transformed = originalTransformContext
      ? await originalTransformContext.call(mutableAgent, messages, signal)
      : messages;

    const transformedMessages = Array.isArray(transformed) ? transformed : messages;
    const previousPosition = sessionId ? rememberedTrimPosition(sessionId) : localPosition;
    const bounded = createBoundedProviderContext({
      messages: transformedMessages,
      maxSingleToolResultChars,
      trimThresholdTokens,
      trimTargetTokens,
      charsPerToken,
      fixedPromptTokens: Math.max(0, Math.floor(params.fixedPromptTokens?.() ?? 0)),
      model: params.model,
      position: previousPosition,
      now,
      estimateCache,
    });
    if (bounded.position !== previousPosition) {
      if (sessionId) {
        rememberTrimPosition(sessionId, bounded.position);
      } else {
        localPosition = bounded.position;
      }
    }
    const trim = bounded.trim;
    if (trim) {
      logger.warn(
        `[context-guard] trimmed ${trim.replaced} old tool result(s) to placeholders, freeing ${trim.freedChars} chars (~${trim.freedTokens} tokens): ` +
          `request ~${trim.projection.tokens} tokens (${trim.projection.source}) > threshold ${trimThresholdTokens} of a ${contextWindowTokens}-token window, ` +
          `now ~${trim.projectedAfterTokens} (target ${trimTargetTokens}); ` +
          `model=${params.model ? `${params.model.provider}/${params.model.id}` : "unknown"} session=${sessionId ?? "none"}`,
      );
    }
    const contextMessages = bounded.messages;

    const estimatedContextChars = estimateContextChars(contextMessages, estimateCache);
    params.onContextEstimate?.({
      messages: contextMessages,
      estimatedContextChars,
      estimateCache,
    });

    return contextMessages;
  }) as GuardableTransformContext;

  return () => {
    mutableAgent.transformContext = originalTransformContext;
  };
}
