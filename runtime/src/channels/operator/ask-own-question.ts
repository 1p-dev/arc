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
  /** The asker's recommended answer: one of the options, or a short line of its own. */
  recommendation?: string;
  /** Default normal. */
  urgency?: QuestionUrgency;
  /** How long it stays open; the default is a day. */
  expiresInMs?: number;
  /** For a quiet question: how long before it is pushed to the channels. */
  remindAfterMs?: number;
  /** A question this ask replaces: it does not count against the chat's open questions. */
  replacing?: string;
  /** Caller workspace context for checking any `workspace://` links in question/context. */
  caller?: WorkspaceCallerContext;
  /** Test seam for workspace link access checks. */
  checkWorkspaceLink?: WorkspaceLinkAccessChecker;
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
  if (recommendationTooLong(params.recommendation)) {
    return { ok: false, error: "recommendation_too_long" };
  }
  const open = listOwnQuestions(sessionKey).filter((request) => request.id !== params.replacing);
  if (open.length >= MAX_OPEN_QUESTIONS_PER_CHAT) {
    return { ok: false, error: "too_many_open_questions" };
  }
  const caller: WorkspaceCallerContext = params.caller ?? { agentId: params.agentId, sessionKey };
  const workspaceCheck = await checkOperatorTextWorkspaceLinksAccess(
    [question, params.context],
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
  return withdrawn.ok ? { ...asked, replaced: old.id } : { ...asked, old: withdrawn };
}
