import { emitArcChanged } from "../../arc-live/events.js";
import type { OperatorRequest } from "./registry.js";
import { operatorRequestSourceChat } from "./request-entries.js";

/**
 * What the operator inbox means by a question, and the word to the pages that
 * show one. A request is a question when something waits for the operator's
 * answer: it expects a reply (a notice or a bell expects none; a row stored
 * before the column existed is a question, as `operator.respondToRequest`
 * reads it) and carries no one-click action (an open-chat nudge or a repair
 * prompt is the inbox's own, not a question). `arc.needs` is built on it.
 */

/** Does this request ask for an answer, whatever its status now? */
export function asksForAnswer(request: Pick<OperatorRequest, "expectReply" | "action">): boolean {
  return request.expectReply !== false && !request.action;
}

/** Is this request a question that still waits for the operator? */
export function isOperatorQuestion(request: Pick<OperatorRequest, "status" | "expectReply" | "action">): boolean {
  return request.status === "pending" && asksForAnswer(request);
}

/**
 * An inbox entry was asked, updated, answered, cancelled, expired or released.
 * A chat's question changes that chat's arc: the pages that show it read again
 * (`arc.changed`, `what: "session"`). Any other entry (a notice, a nudge, one
 * from no chat) is no change to an arc, but an open Inbox list shows it, so it
 * is told as `what: "inbox"`, naming the chat it came from when there is one.
 * Both carry `reason: "question"`, which the Inbox reads again on.
 */
export function announceQuestionChange(request: Pick<OperatorRequest, "source" | "expectReply" | "action">): void {
  const sessionKey = operatorRequestSourceChat(request.source);
  if (sessionKey && asksForAnswer(request)) {
    emitArcChanged({ what: "session", sessionKey, reason: "question" });
    return;
  }
  emitArcChanged(
    sessionKey ? { what: "inbox", reason: "question", sessionKey } : { what: "inbox", reason: "question" },
  );
}

/** The longest a question may stay open. */
const MAX_QUESTION_EXPIRY_MS = 30 * 24 * 60 * 60_000;

/** Is this a time a question may stay open for, when it is asked, replaced or updated? */
export function isQuestionExpiry(expiresInMs: number): boolean {
  return expiresInMs > 0 && expiresInMs <= MAX_QUESTION_EXPIRY_MS;
}

/**
 * A quiet question is on Now and the bell only, and is pushed to the
 * operator's channels once if nobody has answered it after a while. The wait is
 * the asker's to shorten but never to drop or lengthen past half the
 * question's own deadline, so a question kept quiet is always pushed in time
 * to be answered.
 */
export const QUIET_ASK_DEFAULT_REMIND_MS = 10 * 60_000;
/** The shortest wait: a reminder sooner than this is an ordinary ask. */
export const QUIET_ASK_MIN_REMIND_MS = 60_000;

export const WITHDRAWN_BY_ASKING_CHAT_REASON = "withdrawn by the asking chat";
export const isWithdrawnByAskingChatReason = (reason: string): boolean =>
  reason === WITHDRAWN_BY_ASKING_CHAT_REASON || reason.startsWith(`${WITHDRAWN_BY_ASKING_CHAT_REASON}:`);

/** How long a quiet question waits before it is pushed: what was asked, within the bounds above. */
export function quietReminderDelayMs(requestedMs: number | undefined, timeoutMs: number | undefined): number {
  const asked =
    typeof requestedMs === "number" && Number.isFinite(requestedMs) ? requestedMs : QUIET_ASK_DEFAULT_REMIND_MS;
  const delay = Math.max(asked, QUIET_ASK_MIN_REMIND_MS);
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
    ? Math.max(0, Math.min(delay, timeoutMs / 2))
    : delay;
}
