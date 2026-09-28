/**
 * Typing in the operator's chat while a command they approved there runs.
 *
 * A Once or Always pressed in the chat (exec-approval-chat.ts) lets the
 * command run, and a follow-up turn then reads its result and replies
 * (agents/bash-tools.exec-approval-followup.ts). An inbound message shows the
 * bot typing for as long as its turn works; a pressed approval showed nothing
 * until the reply landed (operator retest on mai, 2026-09-28). So an accepted
 * allow starts typing in that chat, kept up the way an inbound turn keeps it
 * (`createTypingCallbacks`, channels/typing.ts) with the channel's own typing
 * call (channels/typing-pulse.ts), and it stops at the first of:
 *
 * - the follow-up turn ending: finished, failed or aborted (its terminal
 *   lifecycle event);
 * - that turn sending a message on the chat's channel, which is its reply;
 * - EXEC_APPROVAL_CHAT_TYPING_CAP_MS after the press, whatever else happened.
 *
 * A press starts it only for an approval whose run a follow-up turn will
 * report, which the exec hosts' pending path declares when it raises one
 * (`expectExecApprovalFollowupTurn`): without that turn nothing would say when
 * to stop. A tool call that waits for its answer inline carries on in its own
 * turn, which already shows its own typing.
 */

import { logTypingFailure } from "../channels/logging.js";
import { createTypingCallbacks, type TypingCallbacks } from "../channels/typing.js";
import {
  isMessageSentEvent,
  registerInternalHook,
  unregisterInternalHook,
  type InternalHookEvent,
} from "../hooks/internal-hooks.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { getAgentRunContext, isTerminalLifecycleEvent, onAgentEvent, type AgentEventPayload } from "./agent-events.js";

/**
 * The longest a press keeps the chat typing. The follow-up turn's end stops it
 * first in practice; the cap bounds a turn whose end never arrives (a dropped
 * delivery, a restart). Five minutes covers a slow approved command (an
 * install, a backup) plus the turn that reports it; past that, an indicator
 * with nothing behind it misleads more than it reassures.
 */
export const EXEC_APPROVAL_CHAT_TYPING_CAP_MS = 5 * 60_000;

const MESSAGE_SENT_HOOK = "message:sent";
const MAX_EXPECTED_FOLLOWUPS = 256;

type ChatTyping = {
  channel: string;
  typing: TypingCallbacks;
  cap: ReturnType<typeof setTimeout>;
  /** The follow-up turn's run once it has started, and the chat it runs in. */
  followup?: { runId: string; sessionKey?: string };
};

// Approval id -> when its card expires, after which no press can start typing.
const expectedFollowups = new Map<string, number>();
const typingByApproval = new Map<string, ChatTyping>();
let stopListening: (() => void) | null = null;

/**
 * Declares that a follow-up turn in `sessionKey` will report this approval's
 * run: the exec hosts' pending path, as it raises the approval. Without a
 * session there is no follow-up turn, so nothing is declared.
 */
export function expectExecApprovalFollowupTurn(params: {
  approvalId: string;
  sessionKey?: string | null;
  expiresAtMs: number;
}): void {
  if (!params.sessionKey?.trim()) {
    return;
  }
  const now = Date.now();
  for (const [approvalId, expiresAtMs] of expectedFollowups) {
    if (expiresAtMs <= now) {
      expectedFollowups.delete(approvalId);
    }
  }
  expectedFollowups.set(params.approvalId, params.expiresAtMs);
  while (expectedFollowups.size > MAX_EXPECTED_FOLLOWUPS) {
    const oldest = expectedFollowups.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    expectedFollowups.delete(oldest);
  }
}

/**
 * Starts typing in the chat an accepted allow was pressed in. Returns whether
 * it did: not for an approval no follow-up turn will report, and not twice.
 */
export function startExecApprovalChatTyping(params: {
  approvalId: string;
  channel: string;
  /** The chat, named in the log line when the channel refuses a pulse. */
  target: string;
  pulse: () => Promise<void>;
  warn: (message: string) => void;
}): boolean {
  if (typingByApproval.has(params.approvalId) || !expectedFollowups.delete(params.approvalId)) {
    return false;
  }
  const typing = createTypingCallbacks({
    start: params.pulse,
    onStartError: (error) =>
      logTypingFailure({ log: params.warn, channel: params.channel, target: params.target, error }),
    // The cap below owns the end; the callbacks' own TTL would only race it.
    maxDurationMs: 0,
  });
  const cap = setTimeout(() => stopExecApprovalChatTyping(params.approvalId), EXEC_APPROVAL_CHAT_TYPING_CAP_MS);
  cap.unref?.();
  typingByApproval.set(params.approvalId, { channel: params.channel, typing, cap });
  listen();
  void typing.onReplyStart();
  return true;
}

export function stopExecApprovalChatTyping(approvalId: string): void {
  const entry = typingByApproval.get(approvalId);
  if (!entry) {
    return;
  }
  typingByApproval.delete(approvalId);
  clearTimeout(entry.cap);
  entry.typing.onCleanup?.();
  if (typingByApproval.size === 0 && stopListening) {
    stopListening();
    stopListening = null;
  }
}

export function stopAllExecApprovalChatTyping(): void {
  // Deleting the entry being visited is safe while iterating a Map.
  for (const approvalId of typingByApproval.keys()) {
    stopExecApprovalChatTyping(approvalId);
  }
}

function listen(): void {
  if (stopListening) {
    return;
  }
  const stopAgentEvents = onAgentEvent(onAgentEventWhileTyping);
  registerInternalHook(MESSAGE_SENT_HOOK, onMessageSentWhileTyping);
  stopListening = () => {
    stopAgentEvents();
    unregisterInternalHook(MESSAGE_SENT_HOOK, onMessageSentWhileTyping);
  };
}

/** The follow-up is the one exec-approval entry that starts a turn. */
function isFollowupTurnOf(entry: InputSystemEntry | undefined, approvalId: string): boolean {
  return entry?.type === "exec-approval" && entry.data?.approvalId === approvalId;
}

function onAgentEventWhileTyping(event: AgentEventPayload): void {
  for (const [approvalId, entry] of typingByApproval) {
    if (!entry.followup) {
      // Recognized by its first event, while the run's context still holds
      // the entry that started it; the gateway forgets it at the run's end.
      const context = getAgentRunContext(event.runId);
      if (!isFollowupTurnOf(context?.inputSystemEntry, approvalId)) {
        continue;
      }
      entry.followup = { runId: event.runId, sessionKey: context?.sessionKey ?? event.sessionKey };
    } else if (entry.followup.runId !== event.runId) {
      continue;
    }
    if (isTerminalLifecycleEvent(event)) {
      stopExecApprovalChatTyping(approvalId);
    }
  }
}

function onMessageSentWhileTyping(event: InternalHookEvent): void {
  if (!isMessageSentEvent(event) || event.context.success !== true) {
    return;
  }
  for (const [approvalId, entry] of typingByApproval) {
    const sessionKey = entry.followup?.sessionKey;
    if (sessionKey && sessionKey === event.sessionKey && event.context.channelId === entry.channel) {
      stopExecApprovalChatTyping(approvalId);
    }
  }
}

export const __testing = {
  reset(): void {
    stopAllExecApprovalChatTyping();
    expectedFollowups.clear();
  },
};
