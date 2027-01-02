import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { readChatTraceClientId, traceChat } from "../logging/chat-trace.js";
import type { PluginHookBeforeMessageWriteEvent, PluginHookBeforeMessageWriteResult } from "../plugins/types.js";
import { redactRunNoticeMessage, redactRunNoticeUrlInText } from "../run-notice/redact.js";
import { readStampedTurnNo } from "../sessions/external-user-input.js";
import { isAssistantMessageHidden } from "../sessions/message-display.js";
import { buildTeamChatTranscriptMessage, extractTeamChatMessageDescriptors } from "../sessions/team-chat.js";
import { carryToolResultNote } from "../sessions/tool-result-note.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import {
  readDisplayedMidTurnText,
  readMidTurnClientMessageId,
  readMidTurnInputProvenance,
  readMidTurnReplyToMessageFlag,
  readMidTurnTeamChatRecord,
} from "../sessions/transcript-records.js";
import { getSessionTranscriptSeqForEntry, installSessionTranscriptSeqTracker } from "../sessions/transcript-seq.js";
import { stampExternalUserCustomMessageTurn, stampExternalUserMessageTurn } from "../sessions/turn-stamping.js";
import { stampTurnStartOnCustomMessageDetails, stampTurnStartOnMessage } from "../sessions/turn-start-stamp.js";
import { stripTelephonyPinTag } from "../voice/telephony/spoken-stream.js";
import { HARD_MAX_TOOL_RESULT_CHARS, truncateToolResultMessage } from "./pi-embedded-runner/tool-result-truncation.js";
import { carryInternalServedModel } from "./providers/served-model-capture.js";
import { redactSensitiveToolResult } from "./sensitive-tool-result.js";
import { createPendingToolCallState } from "./session-tool-result-state.js";
import { makeMissingToolResult, sanitizeToolCallInputs } from "./session-transcript-repair.js";
import { extractToolCallsFromAssistant, extractToolResultId } from "./tool-call-id.js";
import { capToolCallInputSize } from "./tool-call-input-bounds.js";

const GUARD_TRUNCATION_SUFFIX =
  "\n\n⚠️ [Content truncated during persistence — original exceeded size limit. " +
  "Use offset/limit parameters or request specific sections for large content.]";
const RAW_APPEND_MESSAGE = Symbol("player-one.session.rawAppendMessage");
const RAW_APPEND_CUSTOM_MESSAGE = Symbol("player-one.session.rawAppendCustomMessage");
const RAW_APPEND_COMPACTION = Symbol("player-one.session.rawAppendCompaction");

type SessionManagerWithRawAppend = SessionManager & {
  [RAW_APPEND_MESSAGE]?: SessionManager["appendMessage"];
  [RAW_APPEND_CUSTOM_MESSAGE]?: SessionManager["appendCustomMessageEntry"];
  [RAW_APPEND_COMPACTION]?: SessionManager["appendCompaction"];
};

function stripPinTagFromAssistantMessage(message: AgentMessage): AgentMessage {
  const raw = message as { content?: unknown };
  if (typeof raw.content === "string") {
    const cleaned = stripTelephonyPinTag(raw.content);
    return cleaned === raw.content ? message : ({ ...message, content: cleaned } as AgentMessage);
  }
  if (!Array.isArray(raw.content)) {
    return message;
  }
  let changed = false;
  const nextContent = raw.content.map((block) => {
    if (!block || typeof block !== "object") {
      return block;
    }
    const typed = block as { type?: unknown; text?: unknown };
    if (typed.type !== "text" || typeof typed.text !== "string") {
      return block;
    }
    const cleaned = stripTelephonyPinTag(typed.text);
    if (cleaned === typed.text) {
      return block;
    }
    changed = true;
    return { ...block, text: cleaned };
  });
  return changed ? ({ ...message, content: nextContent } as AgentMessage) : message;
}

/**
 * Truncate oversized text content blocks in a tool result message.
 * Returns the original message if under the limit, or a new message with
 * truncated text blocks otherwise.
 */
function capToolResultSize(msg: AgentMessage): AgentMessage {
  if ((msg as { role?: string }).role !== "toolResult") {
    return msg;
  }
  return truncateToolResultMessage(msg, HARD_MAX_TOOL_RESULT_CHARS, {
    suffix: GUARD_TRUNCATION_SUFFIX,
    minKeepChars: 2_000,
  });
}

function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizePersistedToolResultName(message: AgentMessage, fallbackName?: string): AgentMessage {
  if ((message as { role?: unknown }).role !== "toolResult") {
    return message;
  }
  const toolResult = message as Extract<AgentMessage, { role: "toolResult" }>;
  const rawToolName = (toolResult as { toolName?: unknown }).toolName;
  const normalizedToolName = trimNonEmptyString(rawToolName);
  if (normalizedToolName) {
    if (rawToolName === normalizedToolName) {
      return toolResult;
    }
    return { ...toolResult, toolName: normalizedToolName };
  }

  const normalizedFallback = trimNonEmptyString(fallbackName);
  if (normalizedFallback) {
    return { ...toolResult, toolName: normalizedFallback };
  }

  if (typeof rawToolName === "string") {
    return { ...toolResult, toolName: "unknown" };
  }
  return toolResult;
}

function stripAssistantTextBlocksForPersistence(message: AgentMessage): AgentMessage {
  if ((message as { role?: unknown }).role !== "assistant") {
    return message;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return message;
  }
  const filtered = content.filter(
    (block) => !(block && typeof block === "object" && (block as { type?: unknown }).type === "text"),
  );
  if (filtered.length === content.length) {
    return message;
  }
  return {
    ...(message as unknown as Record<string, unknown>),
    content: filtered,
  } as unknown as AgentMessage;
}

/**
 * Return the unguarded appendMessage implementation for a session manager.
 */
export function getRawSessionAppendMessage(sessionManager: SessionManager): SessionManager["appendMessage"] {
  const rawAppend = (sessionManager as SessionManagerWithRawAppend)[RAW_APPEND_MESSAGE];
  return rawAppend ?? sessionManager.appendMessage.bind(sessionManager);
}

/**
 * Return the unguarded appendCustomMessageEntry implementation for a session manager.
 */
export function getRawSessionAppendCustomMessage(
  sessionManager: SessionManager,
): SessionManager["appendCustomMessageEntry"] {
  const rawAppend = (sessionManager as SessionManagerWithRawAppend)[RAW_APPEND_CUSTOM_MESSAGE];
  return rawAppend ?? sessionManager.appendCustomMessageEntry.bind(sessionManager);
}

export function installSessionToolResultGuard(
  sessionManager: SessionManager,
  opts?: {
    /** Optional session key for transcript update broadcasts. */
    sessionKey?: string;
    /**
     * The active run's runtime-minted turn-start id, stamped on user, assistant,
     * and steered custom messages (never on tool results).
     */
    turnStartId?: string;
    /**
     * Optional transform applied to any message before persistence.
     */
    transformMessageForPersistence?: (message: AgentMessage) => AgentMessage;
    /**
     * Optional, synchronous transform applied to toolResult messages *before* they are
     * persisted to the session transcript.
     */
    transformToolResultForPersistence?: (
      message: AgentMessage,
      meta: { toolCallId?: string; toolName?: string; isSynthetic?: boolean },
    ) => AgentMessage;
    /**
     * Whether to synthesize missing tool results to satisfy strict providers.
     * Defaults to true.
     */
    allowSyntheticToolResults?: boolean;
    /**
     * Omit assistant text from JSONL persistence (used by hidden
     * `pre-compaction-check` turns): text-only closing assistant rows are not
     * persisted, and `text` blocks are stripped from tool-calling assistant
     * rows while preserving `toolCall` blocks for tool-result pairing.
     */
    omitAssistantTextPersistence?: boolean;
    /**
     * Synchronous hook invoked before any message is written to the session JSONL.
     * If the hook returns { block: true }, the message is silently dropped.
     * If it returns { message }, the modified message is written instead.
     */
    beforeMessageWriteHook?: (
      event: PluginHookBeforeMessageWriteEvent,
    ) => PluginHookBeforeMessageWriteResult | undefined;
    /**
     * Runs only after a real tool result has been appended to the transcript.
     * Callback failures never roll back or hide the persisted result.
     */
    onToolResultPersisted?: (event: { message: AgentMessage; toolCallId?: string; toolName?: string }) => void;
  },
): {
  flushPendingToolResults: () => void;
  clearPendingToolResults: () => void;
  getPendingIds: () => string[];
} {
  installSessionTranscriptSeqTracker(sessionManager);
  const originalAppend = getRawSessionAppendMessage(sessionManager);
  const managerWithRawAppend = sessionManager as SessionManagerWithRawAppend;
  managerWithRawAppend[RAW_APPEND_MESSAGE] = originalAppend;
  const originalAppendCustomMessage =
    managerWithRawAppend[RAW_APPEND_CUSTOM_MESSAGE] ?? sessionManager.appendCustomMessageEntry.bind(sessionManager);
  managerWithRawAppend[RAW_APPEND_CUSTOM_MESSAGE] = originalAppendCustomMessage;
  const pendingState = createPendingToolCallState();
  const persistMessage = (message: AgentMessage) => {
    const transformer = opts?.transformMessageForPersistence;
    return transformer ? transformer(message) : message;
  };

  const persistToolResult = (
    message: AgentMessage,
    meta: { toolCallId?: string; toolName?: string; isSynthetic?: boolean },
  ) => {
    const transformer = opts?.transformToolResultForPersistence;
    return transformer ? transformer(message, meta) : message;
  };

  const allowSyntheticToolResults = opts?.allowSyntheticToolResults ?? true;
  const beforeWrite = opts?.beforeMessageWriteHook;

  /**
   * Run the before_message_write hook. Returns the (possibly modified) message,
   * or null if the message should be blocked.
   */
  const applyBeforeWriteHook = (msg: AgentMessage): AgentMessage | null => {
    if (!beforeWrite) {
      return msg;
    }
    const result = beforeWrite({ message: msg });
    if (result?.block) {
      return null;
    }
    if (result?.message) {
      return result.message;
    }
    return msg;
  };

  const flushPendingToolResults = () => {
    if (pendingState.size() === 0) {
      return;
    }
    if (allowSyntheticToolResults) {
      for (const [id, name] of pendingState.entries()) {
        const synthetic = makeMissingToolResult({ toolCallId: id, toolName: name });
        const flushed = applyBeforeWriteHook(
          persistToolResult(persistMessage(synthetic), {
            toolCallId: id,
            toolName: name,
            isSynthetic: true,
          }),
        );
        if (flushed) {
          // No-op for real toolResults; prevents a before_message_write hook from rewriting
          // a flushed entry into a user/assistant role carrying a forged playerOneTurnStart.
          originalAppend(stampTurnStartOnMessage(flushed, opts?.turnStartId) as never);
        }
      }
    }
    pendingState.clear();
  };

  const clearPendingToolResults = () => {
    pendingState.clear();
  };

  const guardedAppend = (message: AgentMessage) => {
    let nextMessage = message;
    const role = (message as { role?: unknown }).role;
    if (role === "assistant") {
      // Structural sanitize only: malformed toolCall blocks (missing id/input,
      // junk names) are dropped, but calls to tools unknown to the current run
      // are kept so the "Tool X not found" toolResult that follows stays paired.
      const sanitized = sanitizeToolCallInputs([message]);
      if (sanitized.length === 0) {
        if (pendingState.shouldFlushForSanitizedDrop()) {
          flushPendingToolResults();
        }
        return undefined;
      }
      // Redact any run_notice callback URLs before offloading or persisting tool
      // call arguments, while leaving the live in-memory message untouched.
      // Store oversized tool call arguments by reference. The tool has already
      // run against the full value; without this the payload is written to the
      // JSONL and replayed on every later turn of the session.
      nextMessage = stripPinTagFromAssistantMessage(capToolCallInputSize(redactRunNoticeMessage(sanitized[0])));
    }
    const nextRole = (nextMessage as { role?: unknown }).role;

    if (nextRole === "toolResult") {
      const teamChatExtraction = extractTeamChatMessageDescriptors(nextMessage);
      nextMessage = teamChatExtraction.message;
      const id = extractToolResultId(nextMessage as Extract<AgentMessage, { role: "toolResult" }>);
      const toolName = id ? pendingState.getToolName(id) : undefined;
      if (id) {
        pendingState.delete(id);
      }
      const normalizedToolResult = normalizePersistedToolResultName(nextMessage, toolName);
      // Apply hard size cap before persistence to prevent oversized tool results
      // from consuming the entire context window on subsequent LLM calls.
      const persistenceSafe = redactRunNoticeMessage(redactSensitiveToolResult(normalizedToolResult));
      const capped = capToolResultSize(persistMessage(persistenceSafe));
      const persisted = applyBeforeWriteHook(
        persistToolResult(capped, {
          toolCallId: id ?? undefined,
          toolName,
          isSynthetic: false,
        }),
      );
      if (!persisted) {
        return undefined;
      }
      // No-op for real toolResults; prevents a before_message_write hook from rewriting
      // a toolResult into a user/assistant role carrying a forged playerOneTurnStart.
      const stampedPersisted = stampTurnStartOnMessage(persisted, opts?.turnStartId);
      const result = originalAppend(stampedPersisted as never);
      // The run goes on with the object it handed in, and its next request must hold what a replay of this row will.
      carryToolResultNote(message, stampedPersisted);
      try {
        opts?.onToolResultPersisted?.({
          message: stampedPersisted,
          toolCallId: id ?? undefined,
          toolName: trimNonEmptyString((stampedPersisted as { toolName?: unknown }).toolName) ?? toolName,
        });
      } catch {
        // Persistence already succeeded. Follow-up observers must not alter its result.
      }
      for (const descriptor of teamChatExtraction.descriptors) {
        const adjacent = applyBeforeWriteHook(persistMessage(buildTeamChatTranscriptMessage(descriptor)));
        if (!adjacent) {
          continue;
        }
        const stampedAdjacent = stampTurnStartOnMessage(
          stampExternalUserMessageTurn({
            sessionManager,
            sessionKey: opts?.sessionKey,
            message: adjacent,
          }),
          opts?.turnStartId,
        );
        const adjacentResult = originalAppend(stampedAdjacent as never);
        const sessionFile = (sessionManager as { getSessionFile?: () => string | null }).getSessionFile?.();
        if (sessionFile) {
          const messageId = typeof adjacentResult === "string" ? adjacentResult : undefined;
          const messageSeq = messageId ? getSessionTranscriptSeqForEntry(sessionManager, messageId) : undefined;
          emitSessionTranscriptUpdate({
            sessionFile,
            sessionKey: opts?.sessionKey,
            message: stampedAdjacent,
            ...(messageId ? { messageId } : {}),
            ...(messageSeq === undefined ? {} : { messageSeq }),
          });
        }
      }
      return result;
    }

    // Skip tool call extraction for aborted/errored assistant messages.
    // When stopReason is "error" or "aborted", the tool_use blocks may be incomplete
    // and should not have synthetic tool_results created. Creating synthetic results
    // for incomplete tool calls causes API 400 errors:
    // "unexpected tool_use_id found in tool_result blocks"
    // This matches the behavior in repairToolUseResultPairing (session-transcript-repair.ts)
    const stopReason = (nextMessage as { stopReason?: string }).stopReason;
    const toolCalls =
      nextRole === "assistant" && stopReason !== "aborted" && stopReason !== "error"
        ? extractToolCallsFromAssistant(nextMessage as Extract<AgentMessage, { role: "assistant" }>)
        : [];

    // Always clear pending tool call state before appending non-tool-result messages.
    // flushPendingToolResults() only inserts synthetic results when allowSyntheticToolResults
    // is true; it always clears the pending map. Without this, providers that disable
    // synthetic results (e.g. OpenAI) accumulate stale pending state when a user message
    // interrupts in-flight tool calls, leaving orphaned tool_use blocks in the transcript
    // that cause API 400 errors on subsequent requests.
    if (pendingState.shouldFlushBeforeNonToolResult(nextRole, toolCalls.length)) {
      flushPendingToolResults();
    }
    // If new tool calls arrive while older ones are pending, flush the old ones first.
    if (pendingState.shouldFlushBeforeNewToolCalls(toolCalls.length)) {
      flushPendingToolResults();
    }

    const hookMessage = applyBeforeWriteHook(persistMessage(redactRunNoticeMessage(nextMessage)));
    if (!hookMessage) {
      return undefined;
    }
    let finalMessage = hookMessage;
    if (nextRole === "assistant" && opts?.omitAssistantTextPersistence) {
      if (toolCalls.length === 0) {
        return undefined;
      }
      finalMessage = stripAssistantTextBlocksForPersistence(finalMessage);
    }
    const stampedMessage = stampTurnStartOnMessage(
      stampExternalUserMessageTurn({
        sessionManager,
        sessionKey: opts?.sessionKey,
        message: finalMessage,
      }),
      opts?.turnStartId,
    );
    if (nextRole === "assistant") {
      carryInternalServedModel(message, stampedMessage);
    }
    const result = originalAppend(stampedMessage as never);

    const sessionFile = (sessionManager as { getSessionFile?: () => string | null }).getSessionFile?.();
    if (sessionFile && !isAssistantMessageHidden(stampedMessage)) {
      const messageId = typeof result === "string" ? result : undefined;
      const messageSeq = messageId ? getSessionTranscriptSeqForEntry(sessionManager, messageId) : undefined;
      emitSessionTranscriptUpdate({
        sessionFile,
        sessionKey: opts?.sessionKey,
        message: stampedMessage,
        ...(messageId ? { messageId } : {}),
        ...(messageSeq === undefined ? {} : { messageSeq }),
      });
    }

    if (toolCalls.length > 0) {
      pendingState.trackToolCalls(toolCalls);
    }

    return result;
  };

  // Monkey-patch appendMessage with our guarded version.
  sessionManager.appendMessage = guardedAppend as SessionManager["appendMessage"];

  // AgentSession persists steered custom messages through a separate method,
  // bypassing appendMessage. Publish the clean projection only after the real
  // custom record has been written, with its durable id/sequence. This keeps
  // the live feed and paged history on the same identity.
  const appendCustomMessage: SessionManager["appendCustomMessageEntry"] = (customType, content, display, details) => {
    const timestamp = Date.now();
    const stampedDetails = stampTurnStartOnCustomMessageDetails(
      stampExternalUserCustomMessageTurn({
        sessionManager,
        sessionKey: opts?.sessionKey,
        customType,
        details,
      }),
      opts?.turnStartId,
    );
    const messageId = originalAppendCustomMessage(customType, content, display, stampedDetails as never);
    const customRecord = { customType, details: stampedDetails };
    const displayText = readDisplayedMidTurnText(customRecord);
    const clientMessageId = readMidTurnClientMessageId(customRecord);
    const inputProvenance = readMidTurnInputProvenance(customRecord);
    const replyToMessage = readMidTurnReplyToMessageFlag(customRecord);
    const teamChat = readMidTurnTeamChatRecord(customRecord);
    const turnNo = readStampedTurnNo(customRecord);
    const sessionFile = sessionManager.getSessionFile();
    if (displayText && sessionFile) {
      const messageSeq = getSessionTranscriptSeqForEntry(sessionManager, messageId);
      traceChat("transcript.custom.persisted", {
        sessionKey: opts?.sessionKey,
        clientId: clientMessageId ?? readChatTraceClientId(displayText),
        messageId,
        messageSeq,
        messageTimestamp: timestamp,
        hasSequence: messageSeq !== undefined,
      });
      emitSessionTranscriptUpdate({
        sessionFile,
        sessionKey: opts?.sessionKey,
        message: {
          role: "user",
          content: displayText,
          timestamp,
          ...(clientMessageId ? { clientMessageId } : {}),
          ...(replyToMessage ? { replyToMessage: true } : {}),
          ...(inputProvenance ? { provenance: inputProvenance } : {}),
          ...(teamChat ? { teamChat } : {}),
          ...(turnNo === undefined ? {} : { playerOneTurn: turnNo }),
        },
        messageId,
        ...(messageSeq === undefined ? {} : { messageSeq }),
      });
    }
    return messageId;
  };
  sessionManager.appendCustomMessageEntry = appendCustomMessage;

  // Redact run_notice callback URLs before any compaction summary hits disk so
  // session .jsonl transcripts hold no raw runner notice URLs.
  const originalAppendCompaction =
    managerWithRawAppend[RAW_APPEND_COMPACTION] ??
    (typeof sessionManager.appendCompaction === "function"
      ? sessionManager.appendCompaction.bind(sessionManager)
      : undefined);
  if (originalAppendCompaction) {
    managerWithRawAppend[RAW_APPEND_COMPACTION] = originalAppendCompaction;
    sessionManager.appendCompaction = ((summary, ...rest) =>
      originalAppendCompaction(
        typeof summary === "string" ? redactRunNoticeUrlInText(summary) : summary,
        ...rest,
      )) as SessionManager["appendCompaction"];
  }

  return {
    flushPendingToolResults,
    clearPendingToolResults,
    getPendingIds: pendingState.getPendingIds,
  };
}
