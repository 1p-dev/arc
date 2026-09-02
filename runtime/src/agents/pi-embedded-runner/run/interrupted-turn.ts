/**
 * Interrupted-turn closure for the embedded runner.
 *
 * A trailing user-role leaf at run start means the previous run died before it
 * produced an assistant reply (gateway restart/crash), or the tail is forwarded
 * system entries appended between runs. The old repair branched the chain back
 * past the leaf, which silently removed the user's last message (and any
 * system entries) from the model's context -- the model then answered the next
 * prompt as if the interrupted message had never been sent (#orphaned-restart-
 * notice). Instead we keep the chain and, when a real (non-system) user
 * message is dangling, append an assistant-role closer: role ordering is
 * restored and the model is told the message may not have been acted on.
 *
 * Forwarded system entries (user-role with `openclawSystem` metadata) are not
 * dangling turns -- they are designed to reach the model in transcript order,
 * and the wire turn validators (validateAnthropicTurns/validateGeminiTurns)
 * merge any consecutive user-role messages per provider.
 */

import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { buildGatewayInjectedAssistantMessage } from "../../../gateway/server-methods/chat-transcript-inject.js";
import {
  normalizeSystemEntryMeta,
  type SystemEntryMeta,
  systemForwardingPolicy,
} from "../../../sessions/system-entry.js";

export type InterruptedTurnSessionManager = Pick<
  SessionManager,
  "getLeafEntry" | "getEntry" | "appendMessage"
>;

export const INTERRUPTED_TURN_CLOSER_TEXT =
  "[Response interrupted: the previous run ended before a reply was produced " +
  "(for example, the gateway restarted). The user message above may not have " +
  "been acted on -- check whether its request was completed and finish " +
  "anything still outstanding.]";

/**
 * Append an assistant-role closer when the session leaf is an unanswered real
 * user message. Walks past forwarded system entries (which legitimately sit on
 * the chain as user-role messages) to find out whether a real user turn is
 * dangling. Returns true when a closer was appended -- the caller must rebuild
 * its in-memory context from the session manager.
 */
export function closeInterruptedTurnIfNeeded(
  sessionManager: InterruptedTurnSessionManager,
): boolean {
  let hasDanglingUserTurn = false;
  let cursor = sessionManager.getLeafEntry();
  while (cursor?.type === "message" && cursor.message.role === "user") {
    const systemMeta = normalizeSystemEntryMeta(
      (cursor.message as unknown as Record<string, unknown>).openclawSystem,
    );
    if (!systemMeta) {
      hasDanglingUserTurn = true;
      break;
    }
    cursor = cursor.parentId ? sessionManager.getEntry(cursor.parentId) : undefined;
  }
  if (!hasDanglingUserTurn) {
    return false;
  }
  sessionManager.appendMessage(
    buildGatewayInjectedAssistantMessage({
      message: INTERRUPTED_TURN_CLOSER_TEXT,
      system: {
        type: "abort",
        severity: "warn",
        forwardToModel: systemForwardingPolicy("abort").forwardToModel,
        rollupKey: "interrupted-turn",
      } satisfies SystemEntryMeta,
    }) as Parameters<InterruptedTurnSessionManager["appendMessage"]>[0],
  );
  return true;
}
