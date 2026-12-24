/**
 * What a channel conversation is told is still open.
 *
 * A plain message on a channel stays in that channel's own conversation (the
 * rule of 2026-07-26): only a native reply, a choice button, or a plain reply
 * while exactly one question is waiting is taken as an answer by the runtime.
 * When several questions from other chats are waiting there, or one waited
 * longer than the plain-reply window, the operator's message might answer one
 * of them, and only the conversation's agent can tell. So each turn in that
 * conversation carries the list, and the agent either passes the answer on
 * with `operator_answer` or asks the operator which question they mean. It
 * never guesses.
 *
 * Rides the model-bound tail (`appendTrailingQuotedContext`): the list changes
 * whenever a question is asked or settled, and anything volatile in the system
 * prompt would throw away the conversation's cache.
 */

import { operatorChoiceLabels } from "./choices.js";
import { formatHeldOperatorQuestionsSection } from "./held-questions.js";
import { listOpenOperatorQuestionsDeliveredTo, listOwnHeldOperatorRequests } from "./registry.js";
import { describeOperatorRequestSource } from "./request-entries.js";

const MAX_QUESTION = 200;

function bounded(text: string, limit: number): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

export function renderOpenOperatorQuestionsSection(sessionKey: string): string {
  let open;
  try {
    open = listOpenOperatorQuestionsDeliveredTo(sessionKey);
  } catch {
    return "";
  }
  if (open.length === 0) {
    return "";
  }
  const lines = open.map((request, index) => {
    // As the operator saw them: the recommended choice first and marked.
    const labels = operatorChoiceLabels(request.options, request.recommendation);
    const choices = labels.length > 0 ? ` Choices: ${labels.join(" / ")}.` : "";
    return `${index + 1}. Request ${request.id}, from ${describeOperatorRequestSource(request.source)}: "${bounded(request.question, MAX_QUESTION)}".${choices}`;
  });
  return [
    "## Open questions to the operator in this conversation",
    "Sent here from other chats and not answered yet:",
    ...lines,
    "If the operator's latest message answers one of these, pass it on with operator_answer (requestId and their answer; load it with tools_load if you do not have it). If you cannot tell which question it answers, ask the operator which one they mean. Never guess, and do not do the asking chat's work here.",
  ].join("\n");
}

/**
 * Per-turn trailing reminder of this chat's own live questions currently held
 * hidden from the inbox. Uses partial index `idx_operator_requests_held` so it
 * is bounded and free when nothing is held.
 */
export function renderHeldOperatorQuestionsSection(sessionKey: string): string {
  let held;
  try {
    held = listOwnHeldOperatorRequests(sessionKey);
  } catch {
    return "";
  }
  if (held.length === 0) {
    return "";
  }
  return formatHeldOperatorQuestionsSection(held);
}
