import {
  ACCEPTED_NOTIFICATION_LEVELS,
  isAcceptedNotificationLevel,
  normalizeNotificationLevel,
  validateUrgentReason,
  type AcceptedNotificationLevel,
  type NotificationLevel,
} from "../../notifications/index.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import {
  checkOperatorTextWorkspaceLinksAccess,
  type WorkspaceLinkAccessChecker,
} from "../../workspaces/card-workspace-links.js";
import { normaliseOperatorOptions, recommendationTooLong } from "./choices.js";
import {
  closedFailure,
  getOwnQuestion,
  listOwnQuestions,
  MAX_OPEN_QUESTIONS_PER_CHAT,
  NOT_FOUND,
  withdrawOwnQuestion,
  type OwnQuestionFailure,
  type OwnQuestionResult,
} from "./own-questions.js";
import { askOperator, getOperatorRequest } from "./registry.js";

/**
 * Asking a question as a chat, and replacing one with a new one (the `ask` and
 * `replace` actions of the `questions` tool). Managing the questions already
 * open is `own-questions.ts`.
 */

export type QuestionUrgency = NotificationLevel;
export type QuestionUrgencyInput = AcceptedNotificationLevel;

/** Canonical levels plus legacy aliases (`quiet`, `critical`, `fyi`) accepted for two releases (A10). */
export const QUESTION_URGENCIES: readonly QuestionUrgencyInput[] = ACCEPTED_NOTIFICATION_LEVELS;

/** The longest a question may stay open: a month. */
const MAX_EXPIRY_MS = 30 * 24 * 60 * 60_000;

export type AskOwnQuestionParams = {
  agentId: string;
  sessionKey: string;
  question: string;
  context?: string;
  options?: string[];
  /** The asker's recommended answer: one of the options, or a short line of its own. */
  recommendation?: string;
  /** Default normal. Accepts canonical (`urgent`, `normal`, `low`) and legacy (`critical`, `quiet`, `fyi`). */
  urgency?: QuestionUrgencyInput;
  /** One-line Urgent reason (required when `urgency` is `"urgent"` / `"critical"`). */
  reason?: string;
  /** How long it stays open; the default is a day. */
  expiresInMs?: number;
  /** Legacy quiet-question reminder delay (kept until N-07 replaces fan-out with contact modes). */
  remindAfterMs?: number;
  /** A question this ask replaces: it does not count against the chat's open questions. */
  replacing?: string;
  /** Caller workspace context for checking any `workspace://` links in question/context/reason. */
  caller?: WorkspaceCallerContext;
  /** Test seam for workspace link access checks. */
  checkWorkspaceLink?: WorkspaceLinkAccessChecker;
};

export type AskedQuestion = {
  requestId: string;
  urgency: QuestionUrgency;
  reason?: string;
  notifiedChannels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
  remindAt?: string;
};

/**
 * Put a question to the operator from a chat. Stored urgency is normalized onto
 * `urgent | normal | low` (`normalizeNotificationLevel`). Legacy `"quiet"` still
 * uses the reminder-only path until N-07 retires quiet delivery in favour of modes.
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
  const rawUrgency = params.urgency ?? "normal";
  if (!isAcceptedNotificationLevel(rawUrgency)) {
    return { ok: false, error: "bad_urgency" };
  }
  const level = normalizeNotificationLevel(rawUrgency);
  const legacyQuiet = rawUrgency.trim().toLowerCase() === "quiet";
  const reasonCheck = validateUrgentReason(level, params.reason);
  if (!reasonCheck.ok) {
    return { ok: false, error: reasonCheck.error, message: reasonCheck.message };
  }
  if (params.expiresInMs !== undefined && !(params.expiresInMs > 0 && params.expiresInMs <= MAX_EXPIRY_MS)) {
    return { ok: false, error: "bad_expiry" };
  }
  if (recommendationTooLong(params.recommendation)) {
    return { ok: false, error: "recommendation_too_long" };
  }
  const open = listOwnQuestions(sessionKey).filter((request) => request.id !== params.replacing);
  if (open.length >= MAX_OPEN_QUESTIONS_PER_CHAT) {
    return { ok: false, error: "too_many_open_questions" };
  }
  const caller: WorkspaceCallerContext = params.caller ?? { agentId: params.agentId, sessionKey };
  const workspaceCheck = await checkOperatorTextWorkspaceLinksAccess(
    [question, params.context, reasonCheck.reason],
    caller,
    params.checkWorkspaceLink,
  );
  if (!workspaceCheck.ok) {
    return { ok: false, error: "workspace_access_denied", message: workspaceCheck.message };
  }
  const options = params.options === undefined ? undefined : normaliseOperatorOptions(params.options);
  const asked = await askOperator({
    question,
    ...(params.context?.trim() ? { context: params.context.trim() } : {}),
    ...(options ? { options } : {}),
    ...(params.recommendation?.trim() ? { recommendation: params.recommendation } : {}),
    source: { kind: "agent", agentId: params.agentId, sessionKey },
    urgency: level,
    ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
    ...(legacyQuiet ? { quiet: { remindAfterMs: params.remindAfterMs } } : {}),
    ...(params.expiresInMs !== undefined ? { timeoutMs: params.expiresInMs } : {}),
  });
  const remindAt = legacyQuiet ? getOperatorRequest(asked.requestId)?.remindAt : undefined;
  return {
    ok: true,
    requestId: asked.requestId,
    urgency: level,
    ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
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
  return withdrawn.ok ? { ...asked, replaced: old.id } : { ...asked, old: withdrawn };
}
