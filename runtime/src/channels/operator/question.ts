import { emitArcChanged } from "../../arc-live/events.js";
import { operatorRequestSourceChat } from "./request-entries.js";
import type { OperatorRequest } from "./registry.js";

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
