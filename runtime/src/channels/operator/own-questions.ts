import { normaliseOperatorOptions, resolveOperatorChoiceAnswer } from "./choices.js";
import { asksForAnswer, quietReminderDelayMs } from "./question.js";
import {
  askOperator,
  cancelOperatorRequest,
  getOperatorRequest,
  listOperatorRequestDeliveries,
  listOperatorRequests,
  moveOperatorReminder,
  respondToOperatorRequest,
  settleDeliveredMessages,
  updateOperatorQuestionText,
  type OperatorRequest,
} from "./registry.js";
import { operatorRequestSourceChat } from "./request-entries.js";

/**
 * A chat manages the questions it asked the operator: list them, change one,
 * take one back, record an answer the operator gave in the chat, and move a
 * quiet question's reminder. It is what the `questions` tool does.
 *
 * Only the chat that asked. The row's source names the asking chat and nothing
 * else can change it, so ownership is read from the row, never from what the
 * caller says. Another chat's question, a flow's, a job's, a harness's, a
 * notice, a bell and a one-click nudge all answer "not found", the same as a
 * request that does not exist. The operator's own Dismiss
 * (`operator.cancelRequest`) is unchanged and works on any request.
 */

/** How many open questions one chat may have at once, so a looping agent cannot fill Now. */
export const MAX_OPEN_QUESTIONS_PER_CHAT = 20;

const MAX_ANSWER_CHARS = 4_000;

export type WithdrawReason = "answered_in_chat" | "out_of_date";

export const WITHDRAW_REASONS: readonly WithdrawReason[] = ["answered_in_chat", "out_of_date"];

const REASON_TEXT: Record<WithdrawReason, string> = {
  answered_in_chat: "withdrawn by the asking chat: the operator answered it in the chat",
  out_of_date: "withdrawn by the asking chat: out of date",
};

/** What an action reports when it did not happen; an answered question says what the answer was. */
export type OwnQuestionFailure = { ok: false; error: string; answer?: string; answeredVia?: string };

export type OwnQuestionResult<T extends object = object> = ({ ok: true } & T) | OwnQuestionFailure;

/** This chat's question with this id, whatever its status; nothing for any other request. */
export function getOwnQuestion(requestId: string, sessionKey: string): OperatorRequest | undefined {
  const caller = sessionKey.trim();
  const request = requestId.trim() ? getOperatorRequest(requestId.trim()) : null;
  if (!caller || !request || !asksForAnswer(request) || operatorRequestSourceChat(request.source) !== caller) {
    return undefined;
  }
  return request;
}

/** Why a question that is not pending cannot be changed; an answered one says how it was answered. */
function closedFailure(request: OperatorRequest): OwnQuestionFailure | undefined {
  if (request.status === "pending") {
    return undefined;
  }
  return {
    ok: false,
    error: `already_${request.status}`,
    ...(request.status === "answered" ? { answer: request.answer, answeredVia: request.answeredVia } : {}),
  };
}

const NOT_FOUND: OwnQuestionFailure = { ok: false, error: "not_found" };

/** The questions this chat asked that still wait for the operator, newest first. */
export function listOwnQuestions(sessionKey: string): OperatorRequest[] {
  const caller = sessionKey.trim();
  if (!caller) {
    return [];
  }
  return listOperatorRequests({ status: "pending", limit: 500 }).filter(
    (request) => asksForAnswer(request) && operatorRequestSourceChat(request.source) === caller,
  );
}

/** Has this question reached a channel, so that a copy of it is out of our hands? */
export function questionReachedAChannel(request: OperatorRequest): boolean {
  return (
    Boolean(request.escalatedAt) ||
    request.channels.some((channel) => channel !== "in-app") ||
    listOperatorRequestDeliveries(request.id).length > 0
  );
}

/**
 * Take a question back without an answer: the operator answered it in the
 * chat, or it is out of date. It leaves Now and the bell at once, and a copy
 * already pushed to a channel is marked closed.
 */
export async function withdrawOwnQuestion(params: {
  requestId: string;
  sessionKey: string;
  reason: WithdrawReason;
}): Promise<OwnQuestionResult> {
  const request = getOwnQuestion(params.requestId, params.sessionKey);
  if (!request) {
    return NOT_FOUND;
  }
  const closed = closedFailure(request);
  if (closed) {
    return closed;
  }
  const result = await cancelOperatorRequest({ requestId: request.id, reason: REASON_TEXT[params.reason] });
  if (!result.ok) {
    return { ok: false, error: result.error ?? "not_withdrawn" };
  }
  settleDeliveredMessages({ ...request, status: "cancelled" }, "expired");
  return { ok: true };
}

/**
 * Record an answer the operator gave in the asking chat, so the question's
 * card comes off Now. The answer is the chat's report of what they said: it is
 * stored as answered on "chat", by the asking chat, so it never reads as the
 * operator's own tap or as an answer from one of their channels, and it goes
 * to no one (the asker has it). A question that was answered somewhere else
 * first stays as that answer; the failure says what it was.
 */
export async function answerOwnQuestionHere(params: {
  requestId: string;
  sessionKey: string;
  answer: string;
}): Promise<OwnQuestionResult<{ answer: string }>> {
  const request = getOwnQuestion(params.requestId, params.sessionKey);
  if (!request) {
    return NOT_FOUND;
  }
  const closed = closedFailure(request);
  if (closed) {
    return closed;
  }
  const text = params.answer.trim();
  if (!text) {
    return { ok: false, error: "missing_answer" };
  }
  if (text.length > MAX_ANSWER_CHARS) {
    return { ok: false, error: "answer_too_long" };
  }
  const answer = resolveOperatorChoiceAnswer(request.options, text);
  const result = await respondToOperatorRequest({
    requestId: request.id,
    answer,
    via: "chat",
    from: { sessionKey: params.sessionKey.trim(), displayName: "relayed by the asking chat" },
  });
  if (!result.ok) {
    const settled = result.request && result.request.status !== "pending" ? closedFailure(result.request) : undefined;
    return settled ?? { ok: false, error: result.error ?? "not_answered" };
  }
  return { ok: true, answer };
}

/**
 * Change what a question says, before it has reached a channel: a copy that is
 * already out cannot be edited here, so that question is replaced instead.
 */
export function updateOwnQuestion(params: {
  requestId: string;
  sessionKey: string;
  question?: string;
  context?: string;
  options?: string[];
}): OwnQuestionResult {
  const request = getOwnQuestion(params.requestId, params.sessionKey);
  if (!request) {
    return NOT_FOUND;
  }
  const closed = closedFailure(request);
  if (closed) {
    return closed;
  }
  if (questionReachedAChannel(request)) {
    return { ok: false, error: "already_sent_to_channels" };
  }
  const question = params.question?.trim();
  if (params.question !== undefined && !question) {
    return { ok: false, error: "missing_question" };
  }
  const options = params.options === undefined ? undefined : (normaliseOperatorOptions(params.options) ?? []);
  const result = updateOperatorQuestionText({
    requestId: request.id,
    ...(question ? { question } : {}),
    ...(params.context !== undefined ? { context: params.context.trim() || null } : {}),
    ...(options !== undefined ? { options } : {}),
  });
  return result.ok ? { ok: true } : { ok: false, error: result.error ?? "not_updated" };
}

/**
 * Move when a quiet question is pushed to the operator's channels. The delay
 * is the caller's, within the bounds every quiet question has (at least a
 * minute, never past half the time left), so a reminder can be moved and never
 * switched off. A question with no reminder waiting (one sent to the channels
 * already, or one that was never quiet) has nothing to move.
 */
export function moveOwnReminder(params: {
  requestId: string;
  sessionKey: string;
  delayMs: number | undefined;
}): OwnQuestionResult<{ remindAt: string }> {
  const request = getOwnQuestion(params.requestId, params.sessionKey);
  if (!request) {
    return NOT_FOUND;
  }
  const closed = closedFailure(request);
  if (closed) {
    return closed;
  }
  const now = Date.now();
  const timeLeft = request.deadline ? Date.parse(request.deadline) - now : undefined;
  const remindAt = new Date(now + quietReminderDelayMs(params.delayMs, timeLeft)).toISOString();
  const result = moveOperatorReminder({ requestId: request.id, remindAt });
  return result.ok ? { ok: true, remindAt } : { ok: false, error: result.error ?? "no_reminder_waiting" };
}

export type QuestionUrgency = "quiet" | "normal" | "urgent";

export const QUESTION_URGENCIES: readonly QuestionUrgency[] = ["quiet", "normal", "urgent"];

/** The longest a question may stay open: a month. */
const MAX_EXPIRY_MS = 30 * 24 * 60 * 60_000;

export type AskOwnQuestionParams = {
  agentId: string;
  sessionKey: string;
  question: string;
  context?: string;
  options?: string[];
  /** Default normal. */
  urgency?: QuestionUrgency;
  /** How long it stays open; the default is a day. */
  expiresInMs?: number;
  /** For a quiet question: how long before it is pushed to the channels. */
  remindAfterMs?: number;
  /** A question this ask replaces: it does not count against the chat's open questions. */
  replacing?: string;
};

export type AskedQuestion = {
  requestId: string;
  urgency: QuestionUrgency;
  notifiedChannels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
  remindAt?: string;
};

/**
 * Put a question to the operator from a chat. It is on Now and the bell at
 * once; `quiet` stops there (and is pushed once if still unanswered later),
 * `normal` also goes to the channels the operator set for ordinary questions,
 * and `urgent` to those for urgent ones. An urgent question is a critical one,
 * and a critical question is never quiet.
 */
export async function askOwnQuestion(params: AskOwnQuestionParams): Promise<OwnQuestionResult<AskedQuestion>> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { ok: false, error: "no_chat" };
  }
  const question = params.question.trim();
  if (!question) {
    return { ok: false, error: "missing_question" };
  }
  const urgency = params.urgency ?? "normal";
  if (!QUESTION_URGENCIES.includes(urgency)) {
    return { ok: false, error: "bad_urgency" };
  }
  if (params.expiresInMs !== undefined && !(params.expiresInMs > 0 && params.expiresInMs <= MAX_EXPIRY_MS)) {
    return { ok: false, error: "bad_expiry" };
  }
  const open = listOwnQuestions(sessionKey).filter((request) => request.id !== params.replacing);
  if (open.length >= MAX_OPEN_QUESTIONS_PER_CHAT) {
    return { ok: false, error: "too_many_open_questions" };
  }
  const options = params.options === undefined ? undefined : normaliseOperatorOptions(params.options);
  const asked = await askOperator({
    question,
    ...(params.context?.trim() ? { context: params.context.trim() } : {}),
    ...(options ? { options } : {}),
    source: { kind: "agent", agentId: params.agentId, sessionKey },
    urgency: urgency === "urgent" ? "critical" : "normal",
    ...(urgency === "quiet" ? { quiet: { remindAfterMs: params.remindAfterMs } } : {}),
    ...(params.expiresInMs !== undefined ? { timeoutMs: params.expiresInMs } : {}),
  });
  const remindAt = urgency === "quiet" ? getOperatorRequest(asked.requestId)?.remindAt : undefined;
  return {
    ok: true,
    requestId: asked.requestId,
    urgency,
    notifiedChannels: asked.notifiedChannels,
    failedChannels: asked.failedChannels,
    ...(remindAt ? { remindAt } : {}),
  };
}

/**
 * Ask a new question in place of an open one of this chat's. The new one is
 * asked first, so there is never a moment with no card and a failed ask leaves
 * the old one, and then the old one is withdrawn as out of date. If the old one
 * was answered in the meantime it stays answered, and the result says so.
 */
export async function replaceOwnQuestion(
  params: AskOwnQuestionParams & { requestId: string },
): Promise<OwnQuestionResult<AskedQuestion & { replaced?: string; old?: OwnQuestionFailure }>> {
  const old = getOwnQuestion(params.requestId, params.sessionKey);
  if (!old) {
    return NOT_FOUND;
  }
  const closed = closedFailure(old);
  if (closed) {
    return closed;
  }
  const asked = await askOwnQuestion({ ...params, replacing: old.id });
  if (!asked.ok) {
    return asked;
  }
  const withdrawn = await withdrawOwnQuestion({
    requestId: old.id,
    sessionKey: params.sessionKey,
    reason: "out_of_date",
  });
  return withdrawn.ok ? { ...asked, replaced: old.id } : { ...asked, old: withdrawn as OwnQuestionFailure };
}
