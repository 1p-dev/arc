import { peekOperatorTeamChatDisplay } from "../flowdown/runtime/operator-card.js";
import {
  DEFAULT_TEAM_CHAT_DISPLAY,
  isTeamChatDisplayMode,
  type TeamChatDisplayMode,
} from "../infra/team-chat-display.js";
import { loadSessionMetaPoint } from "./session-files.js";
import {
  effectiveTeamChatDisplayMode,
  evaluateVisibleIndexMessage,
  isTeamChatDisplayExemptSession,
  type VisibleIndexMessageDecision,
} from "./unread-visible-text.js";

/**
 * Resolve a chat's effective `team_chat_display` mode (`show` / `compact` /
 * `hide`) from its session entry and the operator's contact card, with
 * exempt chats (`:subagent:`, hosted A2A, coding harness chats) always
 * resolving to `"show"`.
 *
 * Called lazily ONLY for team-chat rows so ordinary messages add zero store
 * reads, and fails open to `DEFAULT_TEAM_CHAT_DISPLAY` (`"compact"`) if a store
 * is uninitialized (for example in isolated unit tests).
 */
export function resolveChatTeamChatDisplayMode(sessionKey: string, agentId?: string): TeamChatDisplayMode {
  if (isTeamChatDisplayExemptSession({ sessionKey })) {
    return "show";
  }
  let chatDisplay: TeamChatDisplayMode | undefined;
  let startedBy: string | undefined;
  try {
    const entry = loadSessionMetaPoint(sessionKey, agentId);
    if (entry && typeof entry === "object") {
      if (isTeamChatDisplayMode(entry.teamChatDisplay)) {
        chatDisplay = entry.teamChatDisplay;
      }
      if (typeof entry.startedBy === "string") {
        startedBy = entry.startedBy;
      }
    }
  } catch {
    // Best-effort: an uninitialized session store falls through to the operator setting.
  }
  if (isTeamChatDisplayExemptSession({ sessionKey, startedBy })) {
    return "show";
  }
  if (chatDisplay) {
    return chatDisplay;
  }
  let operatorDisplay: TeamChatDisplayMode | undefined;
  try {
    operatorDisplay = peekOperatorTeamChatDisplay();
  } catch {
    // Best-effort: an uninitialized orchestration store falls back to the default (`compact`).
  }
  return effectiveTeamChatDisplayMode({
    sessionKey,
    chatDisplay,
    operatorDisplay: operatorDisplay ?? DEFAULT_TEAM_CHAT_DISPLAY,
    startedBy,
  });
}

/**
 * Shared runtime entry point for deciding whether a transcript or appended
 * message is visible to the person in that chat, what preview text it yields,
 * and whether it updates unread state. Used by both `session-index-message.ts`
 * and `gateway/server-methods/chat-append.ts`.
 */
export function evaluateTranscriptMessageVisibility(params: {
  sessionKey: string;
  agentId?: string;
  message: unknown;
  textOverride?: string;
}): VisibleIndexMessageDecision {
  return evaluateVisibleIndexMessage({
    sessionKey: params.sessionKey,
    message: params.message,
    textOverride: params.textOverride,
    resolveTeamChatDisplay: () => resolveChatTeamChatDisplayMode(params.sessionKey, params.agentId),
  });
}
