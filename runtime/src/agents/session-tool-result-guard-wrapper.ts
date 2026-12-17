import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { settlePersistedEngramSleepCompletion } from "../engram/adapter-registry.js";
import {
  ENGRAM_COMPLETION_TOOL_NAME,
  isEngramAgentId,
  resolveGenericPluginHookRunner,
} from "../engram/runtime-policy.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { applyClientMessageIdToUserMessage } from "../sessions/client-message-id.js";
import { applyInputProvenanceToUserMessage, type InputProvenance } from "../sessions/input-provenance.js";
import { hideAssistantMessageForInternalTurn } from "../sessions/message-display.js";
import { applyReplyToMessageFlag } from "../sessions/reply-to-message.js";
import {
  applyTeamChatToPersistedMessage,
  isTeamChatGuidanceSystemEntry,
  stripTeamChatModelEnvelopeFromAssistantMessage,
  type TeamChatRunContext,
} from "../sessions/team-chat.js";
import { withoutTransientImages } from "../sessions/transient-images.js";
import { stampTurnStartOnMessage } from "../sessions/turn-start-stamp.js";
import { applyUiResponseStampToUserMessage, type UiResponseStamp } from "../ui-cards/stamp.js";
import { installSessionToolResultGuard } from "./session-tool-result-guard.js";

const log = createSubsystemLogger("engram-completion-settlement");

export type GuardedSessionManager = SessionManager & {
  /** Flush any synthetic tool results for pending tool calls. Idempotent. */
  flushPendingToolResults?: () => void;
  /** Clear pending tool calls without persisting synthetic tool results. Idempotent. */
  clearPendingToolResults?: () => void;
};

/**
 * Apply the tool-result guard to a SessionManager exactly once and expose
 * a flush method on the instance for easy teardown handling.
 */
export function guardSessionManager(
  sessionManager: SessionManager,
  opts?: {
    agentId?: string;
    sessionKey?: string;
    clientMessageId?: string;
    /** The run's runtime-minted turn-start id, stamped on user, assistant, and steered custom messages (`sessions/turn-start-transcript.ts`). */
    turnStartId?: string;
    /** A card press: persisted on the user message as `uiResponse`, read on the wire as `__playerOne.uiResponse`. */
    uiResponse?: UiResponseStamp;
    replyToMessage?: boolean;
    inputProvenance?: InputProvenance;
    teamChat?: TeamChatRunContext;
    suppressAssistantDisplay?: boolean;
    omitAssistantTextPersistence?: boolean;
    allowSyntheticToolResults?: boolean;
  },
): GuardedSessionManager {
  if (typeof (sessionManager as GuardedSessionManager).flushPendingToolResults === "function") {
    return sessionManager as GuardedSessionManager;
  }

  const hookRunner = resolveGenericPluginHookRunner({
    agentId: opts?.agentId,
    load: getGlobalHookRunner,
  });
  const beforeMessageWrite = hookRunner?.hasHooks("before_message_write")
    ? (event: { message: import("@earendil-works/pi-agent-core").AgentMessage }) => {
        const result = hookRunner.runBeforeMessageWrite(event, {
          agentId: opts?.agentId,
          sessionKey: opts?.sessionKey,
        });
        if (!opts?.suppressAssistantDisplay || !result?.message) {
          return result;
        }
        return {
          ...result,
          message: hideAssistantMessageForInternalTurn(result.message),
        };
      }
    : undefined;

  const transform = hookRunner?.hasHooks("tool_result_persist")
    ? // oxlint-disable-next-line typescript/no-explicit-any
      (message: any, meta: { toolCallId?: string; toolName?: string; isSynthetic?: boolean }) => {
        const out = hookRunner.runToolResultPersist(
          {
            toolName: meta.toolName,
            toolCallId: meta.toolCallId,
            message,
            isSynthetic: meta.isSynthetic,
          },
          {
            agentId: opts?.agentId,
            sessionKey: opts?.sessionKey,
            toolName: meta.toolName,
            toolCallId: meta.toolCallId,
          },
        );
        return out?.message ?? message;
      }
    : undefined;

  // Hidden pre-compaction-check runs do not record `lastTurnStart` on the row,
  // so their tool-calling assistant rows must never stamp a new turn-start id.
  const effectiveTurnStartId = opts?.omitAssistantTextPersistence ? undefined : opts?.turnStartId;

  const guard = installSessionToolResultGuard(sessionManager, {
    sessionKey: opts?.sessionKey,
    turnStartId: effectiveTurnStartId,
    transformMessageForPersistence: (message) => {
      // This typed internal entry is already complete. Do not decorate it as
      // the visible user/team-chat turn that immediately precedes it.
      if (isTeamChatGuidanceSystemEntry(message)) {
        return message;
      }
      const transformed = applyTeamChatToPersistedMessage(
        stripTeamChatModelEnvelopeFromAssistantMessage(
          stampTurnStartOnMessage(
            applyInputProvenanceToUserMessage(
              applyReplyToMessageFlag(
                applyUiResponseStampToUserMessage(
                  applyClientMessageIdToUserMessage(withoutTransientImages(message), opts?.clientMessageId),
                  opts?.uiResponse,
                ),
                opts?.replyToMessage,
              ),
              opts?.inputProvenance,
            ),
            effectiveTurnStartId,
          ),
        ),
        opts?.teamChat,
      );
      return opts?.suppressAssistantDisplay ? hideAssistantMessageForInternalTurn(transformed) : transformed;
    },
    transformToolResultForPersistence: transform,
    allowSyntheticToolResults: opts?.allowSyntheticToolResults,
    omitAssistantTextPersistence: opts?.omitAssistantTextPersistence,
    beforeMessageWriteHook: beforeMessageWrite,
    onToolResultPersisted:
      isEngramAgentId(opts?.agentId) && opts?.sessionKey
        ? ({ message, toolCallId, toolName }) => {
            if (toolName?.trim().toLowerCase() !== ENGRAM_COMPLETION_TOOL_NAME) {
              return;
            }
            if (
              (message as { role?: unknown }).role !== "toolResult" ||
              (message as { isError?: unknown }).isError === true ||
              !toolCallId?.trim()
            ) {
              return;
            }
            void settlePersistedEngramSleepCompletion({
              agentId: opts.agentId,
              sessionKey: opts.sessionKey,
              toolCallId: toolCallId.trim(),
            }).catch((error) => {
              log.warn(`failed to settle persisted Engram completion: ${String(error)}`);
            });
          }
        : undefined,
  });
  (sessionManager as GuardedSessionManager).flushPendingToolResults = guard.flushPendingToolResults;
  (sessionManager as GuardedSessionManager).clearPendingToolResults = guard.clearPendingToolResults;
  return sessionManager as GuardedSessionManager;
}
