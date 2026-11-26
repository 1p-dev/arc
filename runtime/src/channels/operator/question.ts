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
 * A question was asked, answered, cancelled or expired: the pages that show
 * the arc of the chat that asked read again (`arc.changed`). A question from
 * no chat has no arc to tell, and a notice is not one.
 */
export function announceQuestionChange(request: Pick<OperatorRequest, "source" | "expectReply" | "action">): void {
  const sessionKey = operatorRequestSourceChat(request.source);
  if (sessionKey && asksForAnswer(request)) {
    emitArcChanged({ what: "session", sessionKey, reason: "question" });
  }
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

/** How long a quiet question waits before it is pushed: what was asked, within the bounds above. */
export function quietReminderDelayMs(requestedMs: number | undefined, timeoutMs: number | undefined): number {
  const asked =
    typeof requestedMs === "number" && Number.isFinite(requestedMs) ? requestedMs : QUIET_ASK_DEFAULT_REMIND_MS;
  const delay = Math.max(asked, QUIET_ASK_MIN_REMIND_MS);
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
    ? Math.max(0, Math.min(delay, timeoutMs / 2))
    : delay;
}
