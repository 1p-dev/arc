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
import { agentRegistryReadable, readAgentJailStatus } from "../agents/policy/local-resource-principal.js";
import type { PlayerOnePluginApi } from "../plugins/types.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { markPublicChat } from "./public-chat-marks.js";
import { markJailedAgentChats } from "./public-chat-sweep.js";

/**
 * A mark was skipped because the registry could not say whether the agent
 * was jailed: once it can again, every jailed agent's chats are swept, so a
 * visitor chat held entirely inside the outage is marked after all (review
 * of A3, round 2, N2). The sweep runs off the hook's own call, after it.
 */
let sweepAfterOutage = false;
let sweep: Promise<void> | null = null;

function sweepOnceReadable(warn: (line: string) => void): void {
  if (!sweepAfterOutage || sweep || !agentRegistryReadable()) {
    return;
  }
  sweepAfterOutage = false;
  sweep = new Promise<void>((resolve) => {
    setImmediate(() => {
      try {
        markJailedAgentChats();
      } catch (err) {
        // Tried again after the next skipped mark.
        sweepAfterOutage = true;
        warn(`public-chat-marks: sweep after a registry outage failed: ${textFromUnknown(err)}`);
      } finally {
        sweep = null;
        resolve();
      }
    });
  });
}

/** For tests: the sweep a registry recovery started, if one is running. */
export function publicChatSweepForTests(): Promise<void> | null {
  return sweep;
}

/** For tests: forget a pending sweep. */
export function resetPublicChatSweepForTests(): void {
  sweepAfterOutage = false;
}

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
  const status = readAgentJailStatus(agentId);
  if (status === "unknown") {
    sweepAfterOutage = true;
  }
  if (status !== "jailed") {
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
  const warn = (line: string) => api.logger.warn(line);
  const mark = (params: Parameters<typeof markIfPublicChat>[0], where: string) => {
    try {
      markIfPublicChat(params);
    } catch (err) {
      warn(`public-chat-marks: ${where} mark failed: ${textFromUnknown(err)}`);
    }
    sweepOnceReadable(warn);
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
