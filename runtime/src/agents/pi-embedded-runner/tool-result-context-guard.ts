import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { toolResultNotesForModel } from "../../sessions/tool-result-note.js";
import {
  type MessageCharEstimateCache,
  createMessageCharEstimateCache,
  estimateContextChars,
  estimateMessageCharsCached,
  getToolResultText,
  isToolResultMessage,
} from "./tool-result-char-estimator.js";

// The guard caps one tool result that is too large for the model's window, and
// reports the size of the request about to go out. It replaces nothing else: a
// request that does not fit is refused by the provider and compacted
// (private-repo/1p/plans/compaction/sections/02-the-trigger.md).
//
// It used to swap old tool results for a placeholder once a request passed 90%
// of the window. Each swap rewrote history deep in the conversation, which threw
// away the provider's prefix cache from that point on and left the agent without
// those results and without a summary of them (#783, #82). The operator removed
// it on 2026-11-11; do not bring it back as a way to make a request fit.
//
// One tool result may carry up to one character per window token. The cap reads
// only the result and the window, so a capped result goes out as the same bytes
// on every call and the cached prefix holds.
const SINGLE_TOOL_RESULT_CHARS_PER_WINDOW_TOKEN = 1;

export const CONTEXT_LIMIT_TRUNCATION_NOTICE = "[truncated: output exceeded context limit]";
const CONTEXT_LIMIT_TRUNCATION_SUFFIX = `\n${CONTEXT_LIMIT_TRUNCATION_NOTICE}`;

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

/** Copies the messages for the provider and caps each tool result that is too large for the window. */
function capToolResultsForProvider(params: {
  messages: AgentMessage[];
  maxSingleToolResultChars: number;
  estimateCache: MessageCharEstimateCache;
}): AgentMessage[] {
  return params.messages.map((message) => {
    const copy = copyMessageForProviderContext(message);
    return isToolResultMessage(copy)
      ? truncateToolResultToChars(copy, params.maxSingleToolResultChars, params.estimateCache)
      : copy;
  });
}

export function installToolResultContextGuard(params: {
  agent: GuardableAgent;
  contextWindowTokens: number;
  /** Compatibility only. This guard no longer preempts provider overflow confirmation. */
  allowProviderOverflowConfirmation?: () => boolean;
  onContextEstimate?: (estimate: {
    messages: AgentMessage[];
    estimatedContextChars: number;
    estimateCache: MessageCharEstimateCache;
  }) => void;
}): () => void {
  const contextWindowTokens = Math.max(1, Math.floor(params.contextWindowTokens));
  const maxSingleToolResultChars = Math.max(
    1_024,
    Math.floor(contextWindowTokens * SINGLE_TOOL_RESULT_CHARS_PER_WINDOW_TOKEN),
  );
  // Agent.transformContext is private in pi-coding-agent, so access it via a
  // narrow runtime view to keep callsites type-safe while preserving behavior.
  const mutableAgent = params.agent as GuardableAgentRecord;
  const originalTransformContext = mutableAgent.transformContext;
  const estimateCache = createMessageCharEstimateCache();

  mutableAgent.transformContext = (async (messages: AgentMessage[], signal: AbortSignal) => {
    const transformed = originalTransformContext
      ? await originalTransformContext.call(mutableAgent, messages, signal)
      : messages;

    const contextMessages = capToolResultsForProvider({
      // Before the cap, as a replay has them (`sanitizeSessionHistory`).
      messages: toolResultNotesForModel(Array.isArray(transformed) ? transformed : messages),
      maxSingleToolResultChars,
      estimateCache,
    });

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
