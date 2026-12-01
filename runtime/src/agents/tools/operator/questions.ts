/**
 * Tool: questions
 *
 * One tool for the questions a chat puts to the operator and the ones it has
 * open: ask, list, update, replace, withdraw, answered_here and remind. It
 * only ever acts on questions this chat asked (`channels/operator/own-questions.ts`
 * reads that from the stored question, not from anything the caller says).
 * `operator_ask` and `operator_notify` stay beside it as working aliases for
 * two releases; both go through the same registry.
 *
 * Every action answers with one JSON object: `ok: true` and what happened, or
 * `ok: false`, an `error` code and a plain `message` saying what to do instead.
 */

import {
  askOwnQuestion,
  QUESTION_URGENCIES,
  replaceOwnQuestion,
  type QuestionUrgencyInput,
} from "../../../channels/operator/ask-own-question.js";
import { MAX_RECOMMENDATION_LENGTH } from "../../../channels/operator/choices.js";
import {
  answerOwnQuestionHere,
  listOwnQuestions,
  MAX_OPEN_QUESTIONS_PER_CHAT,
  moveOwnReminder,
  questionReachedAChannel,
  updateOwnQuestion,
  withdrawOwnQuestion,
  WITHDRAW_REASONS,
  type OwnQuestionFailure,
} from "../../../channels/operator/own-questions.js";
import { QUIET_ASK_DEFAULT_REMIND_MS, QUIET_ASK_MIN_REMIND_MS } from "../../../channels/operator/question.js";
import type { OperatorRequest } from "../../../channels/operator/registry.js";
import {
  normalizeNotificationLevel,
  URGENT_REASON_REQUIRED_MESSAGE,
  URGENT_REASON_TOO_LONG_MESSAGE,
} from "../../../notifications/index.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import {
  checkOperatorTextWorkspaceLinksAccess,
  type WorkspaceLinkAccessChecker,
} from "../../../workspaces/card-workspace-links.js";

const ACTIONS = ["ask", "list", "update", "replace", "withdraw", "answered_here", "remind"] as const;
type Action = (typeof ACTIONS)[number];

const MINUTE_MS = 60_000;

/** The `recommendation` parameter, here and on `operator_ask`, its alias. */
export const RECOMMENDATION_DESCRIPTION = `Your recommended answer: one of the options, or a short line of your own, at most ${MAX_RECOMMENDATION_LENGTH} characters. It shows first and highlighted, and pressing it answers with it.`;

/** What an asker is told when its recommendation is too long, here and on `operator_ask`. */
export const RECOMMENDATION_TOO_LONG = `recommendation is at most ${MAX_RECOMMENDATION_LENGTH} characters. Give one of the options, or a shorter line of your own.`;

const QuestionsInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "What to do: ask, list, update, replace, withdraw, answered_here or remind.",
    },
    requestId: {
      type: "string",
      description: "The question to act on, from ask or list. Needed for every action except ask and list.",
    },
    question: {
      type: "string",
      description: "The question, in one line, for ask and replace. For update, the new wording.",
    },
    context: {
      type: "string",
      description:
        "What the operator needs to answer, in one to three short lines: what it is about, and what happens if nobody answers. Your recommendation goes in recommendation, not here. A link goes on its own line; no internal ids. It shows under the question on their Now page. The communication skill has an example.",
    },
    options: {
      type: "array",
      items: { type: "string" },
      description:
        "Two to ten short choices. The operator gets buttons where the channel has them and a numbered list elsewhere.",
    },
    recommendation: {
      type: "string",
      description: RECOMMENDATION_DESCRIPTION,
    },
    urgency: {
      type: "string",
      enum: [...QUESTION_URGENCIES],
      description:
        "How important this is: normal (default), urgent (requires a one-line reason), or low. Legacy aliases (quiet, critical, fyi) are still accepted for two releases.",
    },
    expiresInMinutes: {
      type: "number",
      description: "How long the question stays open. Default 1440 (24 hours).",
    },
    remindAfterMinutes: {
      type: "number",
      description: `For remind: the new wait before the next step in a one-after-another mode. Default ${QUIET_ASK_DEFAULT_REMIND_MS / MINUTE_MS}, at least ${QUIET_ASK_MIN_REMIND_MS / MINUTE_MS}, never past half the time left.`,
    },
    answer: {
      type: "string",
      description:
        "For answered_here: what the operator said, in their words. For a question with choices, the choice's text or number.",
    },
    reason: {
      type: "string",
      description:
        "For ask and replace when urgency is urgent (or legacy critical): required one-line reason explaining why this needs the operator now (shown to them, max 200 characters). For withdraw: answered_in_chat (they answered it here and you need no record of it) or out_of_date (default out_of_date).",
    },
  },
} as const;

type Input = {
  action?: unknown;
  requestId?: unknown;
  question?: unknown;
  context?: unknown;
  options?: unknown;
  recommendation?: unknown;
  urgency?: unknown;
  expiresInMinutes?: unknown;
  remindAfterMinutes?: unknown;
  answer?: unknown;
  reason?: unknown;
};

/** What to do next, in plain words, for each way an action can fail. */
const MESSAGES: Record<string, string> = {
  not_found: "This chat has no open question with that requestId. Use list to see this chat's own questions.",
  already_answered: "That question was already answered; the answer is in this result. Nothing was changed.",
  already_cancelled: "That question was already taken off.",
  already_timed_out: "That question has expired.",
  already_sent_to_channels:
    "That question has already gone to the operator's channels, so its text cannot change. Use replace to ask a new one in its place.",
  no_reminder_waiting:
    "That question has no reminder waiting: its mode is not waiting for another step, or all steps have already been sent.",
  missing_question: "Give the question's text.",
  missing_answer: "Give what the operator said as the answer.",
  answer_too_long: "That answer is too long. Give a short version of what the operator said.",
  recommendation_too_long: RECOMMENDATION_TOO_LONG,
  urgent_reason_required: URGENT_REASON_REQUIRED_MESSAGE,
  urgent_reason_too_long: URGENT_REASON_TOO_LONG_MESSAGE,
  bad_urgency: "urgency is urgent, normal or low (legacy aliases critical, quiet and fyi are also accepted).",
  bad_expiry: "expiresInMinutes must be more than 0 and at most 43200 (30 days).",
  no_chat: "questions works only from a chat, so the answer has somewhere to go.",
  too_many_open_questions: `This chat already has ${MAX_OPEN_QUESTIONS_PER_CHAT} open questions. Withdraw or answer some before asking more.`,
  workspace_access_denied: "You can only link files in workspaces this agent can reach.",
};

export function createQuestionsTool(
  agentId?: string,
  sessionKey?: string,
  caller?: WorkspaceCallerContext,
  checkWorkspaceLink?: WorkspaceLinkAccessChecker,
) {
  return {
    name: "questions",
    label: "Questions",
    description:
      "Ask the operator questions and manage the ones you have open, from this chat. ask puts a question in the inbox at urgency normal (default), urgent (requires a one-line reason, shown to the operator), or low (legacy aliases quiet, critical and fyi are still accepted for two releases). It returns at once, and the answer arrives in this chat. list shows your open questions. update changes a question's wording or choices before it reaches a channel. replace asks a new question in place of an old one. withdraw takes a question off because it was answered or is out of date. answered_here records an answer the operator gave you in this chat, so its card comes off. remind moves when a waiting reminder is pushed. You can only act on questions this chat asked.",
    parameters: QuestionsInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as Input;
      const action = ACTIONS.find((candidate) => candidate === input.action);
      if (!action) {
        return fail("bad_action", `action is one of: ${ACTIONS.join(", ")}.`);
      }
      const callerSession = sessionKey?.trim();
      if (!callerSession) {
        return fail("no_chat");
      }
      const resolvedAgent = agentId ?? "unknown";
      const workspaceCaller: WorkspaceCallerContext = caller ?? { agentId: resolvedAgent, sessionKey: callerSession };
      return await run(action, input, resolvedAgent, callerSession, workspaceCaller, checkWorkspaceLink);
    },
  };
}

async function run(
  action: Action,
  input: Input,
  agentId: string,
  sessionKey: string,
  caller: WorkspaceCallerContext,
  checkWorkspaceLink?: WorkspaceLinkAccessChecker,
) {
  const requestId = text(input.requestId);
  switch (action) {
    case "ask": {
      const asked = await askOwnQuestion({
        agentId,
        sessionKey,
        caller,
        checkWorkspaceLink,
        ...askFields(input),
      });
      return asked.ok
        ? ok({
            requestId: asked.requestId,
            urgency: asked.urgency,
            ...(asked.reason ? { reason: asked.reason } : {}),
            reachedChannels: asked.notifiedChannels.filter((channel) => channel !== "in-app"),
            ...(asked.failedChannels.length > 0 ? { failedChannels: asked.failedChannels } : {}),
            ...(asked.remindAt ? { remindAt: asked.remindAt } : {}),
            hint: "Do not wait or ask again: the answer arrives in this chat when the operator gives it.",
          })
        : failure(asked);
    }
    case "list":
      return ok({ questions: listOwnQuestions(sessionKey).map(summary) });
    case "update": {
      const wsCheck = await checkOperatorTextWorkspaceLinksAccess(
        [
          input.question !== undefined ? text(input.question) : undefined,
          input.context !== undefined ? text(input.context) : undefined,
        ],
        caller,
        checkWorkspaceLink,
      );
      if (!wsCheck.ok) {
        return fail("workspace_access_denied", wsCheck.message);
      }
      const result = updateOwnQuestion({
        requestId,
        sessionKey,
        ...(input.question !== undefined ? { question: text(input.question) } : {}),
        ...(input.context !== undefined ? { context: text(input.context) } : {}),
        ...(Array.isArray(input.options) ? { options: input.options as string[] } : {}),
        ...(typeof input.recommendation === "string" ? { recommendation: input.recommendation } : {}),
      });
      return result.ok ? ok({ requestId }) : failure(result);
    }
    case "replace": {
      const replaced = await replaceOwnQuestion({
        agentId,
        sessionKey,
        requestId,
        caller,
        checkWorkspaceLink,
        ...askFields(input),
      });
      return replaced.ok
        ? ok({
            requestId: replaced.requestId,
            urgency: replaced.urgency,
            ...(replaced.reason ? { reason: replaced.reason } : {}),
            ...(replaced.replaced ? { replaced: replaced.replaced } : {}),
            ...(replaced.old ? { oldQuestion: { error: replaced.old.error, answer: replaced.old.answer } } : {}),
            ...(replaced.remindAt ? { remindAt: replaced.remindAt } : {}),
          })
        : failure(replaced);
    }
    case "withdraw": {
      if (input.reason !== undefined && !WITHDRAW_REASONS.includes(input.reason as (typeof WITHDRAW_REASONS)[number])) {
        return fail(
          "bad_withdraw_reason",
          `withdraw reason must be one of: ${WITHDRAW_REASONS.join(", ")}. Omit reason to default to out_of_date.`,
        );
      }
      const reason = WITHDRAW_REASONS.find((candidate) => candidate === input.reason) ?? "out_of_date";
      const result = await withdrawOwnQuestion({ requestId, sessionKey, reason });
      return result.ok ? ok({ requestId, status: "withdrawn" }) : failure(result);
    }
    case "answered_here": {
      const result = await answerOwnQuestionHere({ requestId, sessionKey, answer: text(input.answer) });
      return result.ok ? ok({ requestId, status: "answered", answer: result.answer }) : failure(result);
    }
    case "remind": {
      const result = moveOwnReminder({ requestId, sessionKey, delayMs: minutes(input.remindAfterMinutes) });
      return result.ok ? ok({ requestId, remindAt: result.remindAt }) : failure(result);
    }
  }
}

function askFields(input: Input) {
  return {
    question: text(input.question),
    ...(typeof input.context === "string" ? { context: input.context } : {}),
    ...(Array.isArray(input.options) ? { options: input.options as string[] } : {}),
    ...(typeof input.recommendation === "string" ? { recommendation: input.recommendation } : {}),
    ...(typeof input.urgency === "string" ? { urgency: input.urgency as QuestionUrgencyInput } : {}),
    ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
    ...optional("expiresInMs", minutes(input.expiresInMinutes)),
    ...optional("remindAfterMs", minutes(input.remindAfterMinutes)),
  };
}

function optional<K extends string>(key: K, value: number | undefined): { [P in K]?: number } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: number };
}

/** One open question, as `list` shows it. */
function summary(request: OperatorRequest) {
  const waitingForReminder = Boolean(request.remindAt) && !request.escalatedAt;
  return {
    requestId: request.id,
    question: request.question,
    urgency: normalizeNotificationLevel(request.urgency),
    ...(request.reason ? { reason: request.reason } : {}),
    sentToChannels: questionReachedAChannel(request),
    ...(waitingForReminder ? { remindAt: request.remindAt } : {}),
    ...(request.deadline ? { expiresAt: request.deadline } : {}),
    askedAt: request.createdAt,
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A number of minutes as milliseconds; nothing for a value that is not a number, so the default applies. */
function minutes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value * MINUTE_MS : undefined;
}

function failure(result: OwnQuestionFailure) {
  return fail(result.error, result.message, {
    ...(result.answer !== undefined ? { answer: result.answer } : {}),
    ...(result.answeredVia ? { answeredVia: result.answeredVia } : {}),
  });
}

function fail(error: string, message?: string, extra: Record<string, unknown> = {}) {
  return reply({ ok: false, error, message: message ?? MESSAGES[error] ?? error, ...extra });
}

function ok(data: Record<string, unknown>) {
  return reply({ ok: true, ...data });
}

function reply(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}
