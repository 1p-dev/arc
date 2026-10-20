/**
 * Marks a chat public the moment the runtime sees its agent jailed: at the
 * start of each run and on each message written (`public-chat-marks.ts`,
 * review of audit item A3, S5). Installed beside the session-index hooks.
 *
 * Only a definite `jailed` marks (`readAgentJailStatus`), never `unknown`: a
 * mark is for good, and an unreadable registry is no evidence about a chat.
 * Every handler is best-effort; a failed mark never breaks the hook chain,
 * and the next message tries again.
 */
import { readAgentJailStatus } from "../agents/policy/local-resource-principal.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { markPublicChat } from "./public-chat-marks.js";

/** Mark this chat if its agent is jailed now. Exported for the hooks' test. */
export function markIfPublicChat(params: { sessionKey: unknown; agentId?: unknown; sessionId?: unknown }): boolean {
  const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
  if (!sessionKey) {
    return false;
  }
  const agentId =
    typeof params.agentId === "string" && params.agentId.trim()
      ? params.agentId.trim()
      : resolveAgentIdFromSessionKey(sessionKey);
  if (readAgentJailStatus(agentId) !== "jailed") {
    return false;
  }
  markPublicChat({
    sessionKey,
    agentId,
    ...(typeof params.sessionId === "string" && params.sessionId.trim() ? { sessionId: params.sessionId } : {}),
  });
  return true;
}

export function installPublicChatMarkHooks(api: PlayerOnePluginApi): void {
  const mark = (params: Parameters<typeof markIfPublicChat>[0], where: string) => {
    try {
      markIfPublicChat(params);
    } catch (err) {
      api.logger.warn(`public-chat-marks: ${where} mark failed: ${textFromUnknown(err)}`);
    }
  };
  api.on("session_start", (event, ctx) => {
    mark(
      { sessionKey: ctx.sessionKey ?? event.sessionKey, agentId: ctx.agentId, sessionId: event.sessionId },
      "session_start",
    );
  });
  api.on("before_message_write", (event, ctx) => {
    mark(
      { sessionKey: ctx.sessionKey ?? event.sessionKey, agentId: ctx.agentId ?? event.agentId },
      "before_message_write",
    );
  });
}
