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
  informOwnEntry,
  QUESTION_URGENCIES,
  replaceOwnQuestion,
  type QuestionUrgencyInput,
} from "../../../channels/operator/ask-own-question.js";
import { MAX_RECOMMENDATION_LENGTH, type OperatorOptionInput } from "../../../channels/operator/choices.js";
import {
  extractInboxBodyWorkspaceHrefs,
  INBOX_ENTRY_PRIORITIES,
  MAX_INBOX_ENTRY_BODY_BYTES,
  MAX_INBOX_ENTRY_BODY_CARDS,
  MAX_INBOX_ENTRY_TAGLINE_LENGTH,
  validateInboxBody,
  type InboxEntryBody,
  type InboxEntryPriority,
} from "../../../channels/operator/entry-fields.js";
import {
  answerOwnQuestionHere,
  closeOwnEntry,
  listOwnEntries,
  MAX_OPEN_QUESTIONS_PER_CHAT,
  moveOwnReminder,
  questionReachedAChannel,
  updateOwnQuestion,
  withdrawOwnQuestion,
  WITHDRAW_REASONS,
  type HeldAnswerOwnerContext,
  type OwnQuestionFailure,
} from "../../../channels/operator/own-questions.js";
import { QUIET_ASK_DEFAULT_REMIND_MS, QUIET_ASK_MIN_REMIND_MS } from "../../../channels/operator/question.js";
import type { OperatorRequest } from "../../../channels/operator/registry.js";
import {
  extractFreeFormNotificationTags,
  extractNotificationKindFromTags,
  normalizeNotificationLevel,
  URGENT_REASON_REQUIRED_MESSAGE,
  URGENT_REASON_TOO_LONG_MESSAGE,
} from "../../../notifications/index.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import {
  checkOperatorTextWorkspaceLinksAccess,
  type WorkspaceLinkAccessChecker,
} from "../../../workspaces/card-workspace-links.js";
import {
  SHARE_MEMBER_IN_TURN,
  SHARE_WAKE_TURN,
  shareMemberWordsInTurn,
  shareWakeWithoutOperatorWords,
} from "../../share-member-turn.js";
import { checkInboxWritingGate, isInboxWritingGatedAction, type ReadInboxSkillWindow } from "./inbox-writing-gate.js";

const ACTIONS = ["ask", "inform", "list", "update", "replace", "close", "withdraw", "answered_here", "remind"] as const;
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
      description: "What to do: ask, inform, list, update, replace, close, withdraw, answered_here or remind.",
    },
    requestId: {
      type: "string",
      description:
        "The entry to act on, from ask, inform or list. Needed for every action except ask, inform and list. With list, that one entry comes back whole: its context, body and options too.",
    },
    question: {
      type: "string",
      description: "The title or question, in one line, for ask, inform and replace. For update, the new wording.",
    },
    tagline: {
      type: "string",
      description: `Optional one-line summary shown in the inbox list and used as notification text (falls back to question). Max ${MAX_INBOX_ENTRY_TAGLINE_LENGTH} characters.`,
    },
    context: {
      type: "string",
      description:
        "What the operator needs to answer, in one to three short lines: what it is about, and what happens if nobody answers. Your recommendation goes in recommendation, not here. A link goes on its own line; no internal ids. It shows under the question on their Now page. The communication skill has an example.",
    },
    body: {
      type: "object",
      properties: {
        markdown: {
          type: "string",
          description: "Opening message markdown (text, images, workspace links, embeds).",
        },
        uiIds: {
          type: "array",
          items: { type: "string" },
          description: `Optional ui_show card ids (max ${MAX_INBOX_ENTRY_BODY_CARDS}) belonging to this chat. Final choice actions on body cards are lifted into entry options.`,
        },
      },
      description: `Optional chat-message body: { markdown?, uiIds? } (max ${MAX_INBOX_ENTRY_BODY_BYTES} bytes JSON).`,
    },
    options: {
      type: "array",
      description:
        "Two to ten short choices: plain strings or { label, effect?, icon?, colour? } objects. effect is a one-line summary of what picking it does. icon is any kebab-case Lucide icon name (e.g. rocket, check, eye-off, trash-2; reserved security/payment chrome icons are left off). colour is a tone used sparingly: neutral, brand (primary), success (green), warning (amber/orange), danger (red), or info (blue).",
    },
    optionEffects: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "Optional map of option label to a one-line effect describing what that choice will do.",
    },
    recommendation: {
      type: "string",
      description: RECOMMENDATION_DESCRIPTION,
    },
    priority: {
      type: "string",
      enum: [...INBOX_ENTRY_PRIORITIES],
      description: `Optional entry priority: ${INBOX_ENTRY_PRIORITIES.join(", ")}.`,
    },
    urgency: {
      type: "string",
      enum: [...QUESTION_URGENCIES],
      description:
        "How important this is for notification routing: normal (default for ask), low (default for inform), or urgent (requires a one-line reason).",
    },
    replyTo: {
      type: "string",
      description:
        "Optional session key of this same agent in this chat's tree where outcomes and operator replies are delivered. Defaults to this chat.",
    },
    people: {
      type: "array",
      items: { type: "string" },
      description: "Optional contact ids of people involved in this entry.",
    },
    tags: {
      type: "array",
      items: { type: "string" },
      description: "Optional free-form lowercase slug tags (colons/fixed namespaces are reserved for the system).",
    },
    expiresInMinutes: {
      type: "number",
      description:
        "For ask, replace and update: how long the question stays open, counted from now. Default 1440 (24 hours) for ask; without it, replace and update leave the expiry as it is.",
    },
    hold: {
      type: "boolean",
      description:
        "For ask: set true when asking live in this chat. Stores the entry hidden from the inbox with no notification until settled here with answered_here or released after the hold timeout or session end.",
    },
    remindAfterMinutes: {
      type: "number",
      description: `For remind: the new wait before the next step in a one-after-another mode. Default ${QUIET_ASK_DEFAULT_REMIND_MS / MINUTE_MS}, at least ${QUIET_ASK_MIN_REMIND_MS / MINUTE_MS}, never past half the time left.`,
    },
    outcome: {
      type: "string",
      description: "For close: a short outcome line explaining how this entry was resolved.",
    },
    answer: {
      type: "string",
      description:
        "For answered_here: what the operator said, in their words. For a question with choices, the choice's text or number.",
    },
    confirm: {
      type: "string",
      description: "One-time confirm token, when asked.",
    },
    reason: {
      type: "string",
      description:
        "For ask, inform and replace when urgency is urgent: required one-line reason explaining why this needs the operator now (shown to them, max 200 characters). For withdraw: answered_in_chat (they answered it here and you need no record of it) or out_of_date (default out_of_date).",
    },
  },
} as const;

type Input = {
  action?: unknown;
  requestId?: unknown;
  question?: unknown;
  tagline?: unknown;
  context?: unknown;
  body?: unknown;
  options?: unknown;
  optionEffects?: unknown;
  recommendation?: unknown;
  priority?: unknown;
  urgency?: unknown;
  replyTo?: unknown;
  people?: unknown;
  tags?: unknown;
  expiresInMinutes?: unknown;
  hold?: unknown;
  remindAfterMinutes?: unknown;
  outcome?: unknown;
  answer?: unknown;
  confirm?: unknown;
  reason?: unknown;
};

/** For `close`, where filing a new entry would be no help. */
const NOTHING_LEFT_TO_CLOSE =
  "The operator has already read that information entry, so there is nothing left to close.";

/** What to do next, in plain words, for each way an action can fail. */
const MESSAGES: Record<string, string> = {
  not_found: "This chat has no open entry with that requestId. Use list to see this chat's own questions.",
  already_answered: "That question was already answered; the answer is in this result. Nothing was changed.",
  already_dismissed: "That entry was already dismissed by the operator.",
  already_closed: "That entry was already closed.",
  already_cancelled: "That question was already taken off.",
  already_read:
    "The operator has already read that information entry, so it can no longer change. Use inform for a new one.",
  info_takes_no_choices:
    "An information entry has nothing to answer, so it takes no options or recommendation. Use ask for a question.",
  info_takes_no_expiry: "An information entry waits for no answer, so it does not expire. Leave expiresInMinutes out.",
  already_timed_out: "That question has expired.",
  already_sent_to_channels:
    "That question has already gone to the operator's channels, so its text cannot change. Use replace to ask a new one in its place.",
  no_reminder_waiting:
    "That question has no reminder waiting: its mode is not waiting for another step, or all steps have already been sent.",
  missing_question: "Give the question's text.",
  missing_answer: "Give what the operator said as the answer.",
  missing_outcome: "Give an outcome line for close.",
  answer_too_long: "That answer is too long. Give a short version of what the operator said.",
  outcome_too_long: "That outcome line is too long. Give a shorter summary.",
  recommendation_too_long: RECOMMENDATION_TOO_LONG,
  urgent_reason_required: URGENT_REASON_REQUIRED_MESSAGE,
  urgent_reason_too_long: URGENT_REASON_TOO_LONG_MESSAGE,
  bad_urgency: "urgency is urgent, normal or low (legacy aliases critical, quiet and fyi are also accepted).",
  bad_expiry: "expiresInMinutes must be more than 0 and at most 43200 (30 days).",
  no_chat: "questions works only from a chat, so outcomes have somewhere to go.",
  too_many_open_questions: `This chat already has ${MAX_OPEN_QUESTIONS_PER_CHAT} open questions. Withdraw, close or answer some before asking more.`,
  workspace_access_denied: "You can only link files in workspaces this agent can reach.",
  invalid_tags: "tags must be lowercase slugs without colons; fixed namespaces are system-only.",
  invalid_tagline: "tagline must be a single-line string.",
  tagline_too_long: `tagline must be at most ${MAX_INBOX_ENTRY_TAGLINE_LENGTH} characters.`,
  invalid_priority: `priority must be one of: ${INBOX_ENTRY_PRIORITIES.join(", ")}.`,
  invalid_reply_to:
    "replyTo must be a session of this same agent in this chat's tree (this chat, its lead chain, or one of its own child sessions).",
  invalid_people: "people must be an array of non-empty contact id strings.",
  too_many_people: "people contains too many contact ids.",
  invalid_body: "body must be a chat message ({ markdown?, uiIds? }).",
  body_too_large: `body exceeds the ${MAX_INBOX_ENTRY_BODY_BYTES} byte (64 KB) JSON limit.`,
  invalid_body_card: "body.uiIds entries must be valid ui_show card ids.",
  body_card_not_found: "referenced body card was not found.",
  body_card_not_owned: "referenced body card does not belong to this chat or replyTo.",
  body_card_not_open: "referenced body card is not open.",
  body_card_form_not_supported:
    "referenced body card holds a form, secret field, or interactive input that an Inbox entry cannot show or submit. Show it in chat instead.",
  inline_html_not_allowed: "body must be a chat message ({ markdown?, uiIds? }), never inline HTML.",
  invalid_option_effect: "option effect must be a one-line string.",
  option_effect_too_long: "option effect is too long.",
  owner_only: "Only the operator's own reply in this chat can settle a held question.",
};

export type QuestionsToolOptions = {
  readonly runId?: string;
  /** The session the calling turn runs in. */
  readonly sessionId?: string;
  readonly now?: () => number;
  readonly readSkillWindow?: ReadInboxSkillWindow;
};

export function createQuestionsTool(
  agentId?: string,
  sessionKey?: string,
  caller?: WorkspaceCallerContext,
  checkWorkspaceLink?: WorkspaceLinkAccessChecker,
  ownerContext?: HeldAnswerOwnerContext,
  options?: QuestionsToolOptions,
) {
  return {
    name: "questions",
    label: "Questions",
    description:
      "Write inbox entries for the operator and manage the ones this chat owns (up to 20 open per chat). ask creates an entry awaiting a reply at urgency normal (default), urgent (requires a one-line reason), or low, with optional tagline, body ({ markdown?, uiIds? }, max 64 KB JSON), priority (high/normal/low), replyTo session, people contact ids, options ({ label, effect?, icon?, colour? } — icons from Lucide e.g. rocket, check, eye-off, trash-2; colour sparingly from neutral/brand/success/warning/danger/info), free tags, and hold: true when asked live in chat (kept hidden from the inbox and notifications until settled with answered_here or released on timeout/session end); outcomes (answered, dismissed, closed, expired, withdrawn) arrive at replyTo. inform writes an information-only entry (kind:info, urgency low by default). list shows open entries owned by this chat or routed to it via replyTo, in short: leftOut names the fields an entry has that are not shown, and list with its requestId returns that entry whole. A context, body or options given to update replaces the old one entirely, so read the entry whole before correcting part of it. update edits an entry in place (keeping its requestId and prior revisions, editing channel copies where the channel supports updates). replace revises an entry in place with a new ask under the same requestId. close closes an entry with an outcome line. withdraw takes an entry off. answered_here records an operator answer given in chat (for held entries, requires the operator's own turn in this chat). remind moves a waiting reminder. You can only act on entries this chat created or is the replyTo target of.",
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
      let effectiveInput = input;
      if (isInboxWritingGatedAction(action)) {
        const verdict = checkInboxWritingGate({
          action,
          params,
          agentId: resolvedAgent,
          sessionKey: callerSession,
          ...(options?.runId !== undefined ? { runId: options.runId } : {}),
          ...(options?.now !== undefined ? { now: options.now() } : {}),
          ...(options?.readSkillWindow !== undefined ? { readSkillWindow: options.readSkillWindow } : {}),
        });
        if (!verdict.ok) {
          return fail(verdict.error, verdict.message);
        }
        verdict.recordConfirmed?.();
        if (verdict.stripConfirmReason) {
          effectiveInput = { ...input, reason: undefined };
        }
      }
      if (action === "answered_here" && shareMemberWordsInTurn(options?.sessionId)) {
        return fail(SHARE_MEMBER_IN_TURN.code, SHARE_MEMBER_IN_TURN.message);
      }
      if (action === "answered_here" && shareWakeWithoutOperatorWords(options?.sessionId)) {
        return fail(SHARE_WAKE_TURN.code, SHARE_WAKE_TURN.message);
      }
      const workspaceCaller: WorkspaceCallerContext = caller ?? { agentId: resolvedAgent, sessionKey: callerSession };
      return await run(
        action,
        effectiveInput,
        resolvedAgent,
        callerSession,
        workspaceCaller,
        checkWorkspaceLink,
        ownerContext,
      );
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
  ownerContext?: HeldAnswerOwnerContext,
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
            ...(asked.heldUntil ? { held: true, heldUntil: asked.heldUntil } : {}),
            reachedChannels: asked.notifiedChannels.filter((channel) => channel !== "in-app"),
            ...(asked.failedChannels.length > 0 ? { failedChannels: asked.failedChannels } : {}),
            ...(asked.remindAt ? { remindAt: asked.remindAt } : {}),
            ...(asked.warnings?.length ? { warnings: asked.warnings } : {}),
            hint: asked.heldUntil
              ? "Held hidden from the inbox while waiting in this chat. Settle with answered_here when the operator replies here; otherwise it releases into the inbox automatically."
              : "Do not wait or ask again: the answer arrives in this chat when the operator gives it.",
          })
        : failure(asked);
    }
    case "inform": {
      const informed = await informOwnEntry({
        agentId,
        sessionKey,
        caller,
        checkWorkspaceLink,
        question: text(input.question),
        ...(typeof input.context === "string" ? { context: input.context } : {}),
        ...(typeof input.urgency === "string" ? { urgency: input.urgency as QuestionUrgencyInput } : {}),
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
        ...entryInputFields(input),
      });
      return informed.ok
        ? ok({
            requestId: informed.requestId,
            urgency: informed.urgency,
            kind: informed.kind,
            ...(informed.reason ? { reason: informed.reason } : {}),
            reachedChannels: informed.notifiedChannels.filter((channel) => channel !== "in-app"),
            ...(informed.failedChannels.length > 0 ? { failedChannels: informed.failedChannels } : {}),
          })
        : failure(informed);
    }
    case "list": {
      const entries = listOwnEntries(sessionKey);
      if (!requestId) {
        return ok({ questions: entries.map(summary) });
      }
      const entry = entries.find((candidate) => candidate.id === requestId);
      return entry ? ok({ questions: [wholeEntry(entry)] }) : fail("not_found");
    }
    case "update": {
      const bodyCheck =
        input.body !== undefined ? validateInboxBody(input.body) : { ok: true as const, value: undefined };
      if (!bodyCheck.ok) {
        return fail(bodyCheck.error, bodyCheck.message);
      }
      const wsCheck = await checkOperatorTextWorkspaceLinksAccess(
        [
          input.question !== undefined ? text(input.question) : undefined,
          input.context !== undefined ? text(input.context) : undefined,
          input.tagline !== undefined ? text(input.tagline) : undefined,
          ...extractInboxBodyWorkspaceHrefs(bodyCheck.value),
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
        ...(Array.isArray(input.options) ? { options: input.options as OperatorOptionInput[] } : {}),
        ...(typeof input.recommendation === "string" ? { recommendation: input.recommendation } : {}),
        ...entryInputFields(input),
        ...(input.optionEffects !== undefined ? { optionEffects: input.optionEffects as Record<string, string> } : {}),
        ...optional("expiresInMs", minutes(input.expiresInMinutes)),
      });
      return result.ok
        ? ok({
            requestId,
            ...(result.revision !== undefined ? { revision: result.revision } : {}),
            ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
            ...(result.warnings?.length ? { warnings: result.warnings } : {}),
          })
        : failure(result);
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
            ...(replaced.revision !== undefined ? { revision: replaced.revision } : {}),
            urgency: replaced.urgency,
            ...(replaced.reason ? { reason: replaced.reason } : {}),
            ...(replaced.replaced ? { replaced: replaced.replaced } : {}),
            ...(replaced.old ? { oldQuestion: { error: replaced.old.error, answer: replaced.old.answer } } : {}),
            ...(replaced.remindAt ? { remindAt: replaced.remindAt } : {}),
            ...(replaced.warnings?.length ? { warnings: replaced.warnings } : {}),
          })
        : failure(replaced);
    }
    case "close": {
      const result = await closeOwnEntry({
        requestId,
        sessionKey,
        outcome: text(input.outcome),
      });
      if (!result.ok && result.error === "already_read") {
        return failure({ ...result, message: NOTHING_LEFT_TO_CLOSE });
      }
      return result.ok ? ok({ requestId, status: "closed", outcome: result.outcome }) : failure(result);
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
      const result = await answerOwnQuestionHere({
        requestId,
        sessionKey,
        answer: text(input.answer),
        ownerContext,
      });
      return result.ok ? ok({ requestId, status: "answered", answer: result.answer }) : failure(result);
    }
    case "remind": {
      const result = moveOwnReminder({ requestId, sessionKey, delayMs: minutes(input.remindAfterMinutes) });
      return result.ok ? ok({ requestId, remindAt: result.remindAt }) : failure(result);
    }
  }
}

function entryInputFields(input: Input) {
  return {
    ...(input.tagline !== undefined ? { tagline: input.tagline as string } : {}),
    ...(input.body !== undefined ? { body: input.body as InboxEntryBody } : {}),
    ...(input.priority !== undefined ? { priority: input.priority as InboxEntryPriority } : {}),
    ...(input.replyTo !== undefined ? { replyTo: input.replyTo as string } : {}),
    ...(input.people !== undefined ? { people: input.people as string[] } : {}),
    ...(input.tags !== undefined ? { tags: input.tags as string[] } : {}),
  };
}

function askFields(input: Input) {
  return {
    question: text(input.question),
    ...(typeof input.context === "string" ? { context: input.context } : {}),
    ...(Array.isArray(input.options) ? { options: input.options as OperatorOptionInput[] } : {}),
    ...(input.optionEffects !== undefined ? { optionEffects: input.optionEffects as Record<string, string> } : {}),
    ...(typeof input.recommendation === "string" ? { recommendation: input.recommendation } : {}),
    ...(typeof input.urgency === "string" ? { urgency: input.urgency as QuestionUrgencyInput } : {}),
    ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
    ...entryInputFields(input),
    ...optional("expiresInMs", minutes(input.expiresInMinutes)),
    ...optional("remindAfterMs", minutes(input.remindAfterMinutes)),
    ...(input.hold === true ? { hold: true } : {}),
  };
}

function optional<K extends string>(key: K, value: number | undefined): { [P in K]?: number } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: number };
}

/** What an entry says beyond its `summary`, for the fields it has. */
function entryDetail(request: OperatorRequest) {
  return {
    ...(request.context ? { context: request.context } : {}),
    ...(request.body ? { body: request.body } : {}),
    ...(request.options && request.options.length > 0 ? { options: request.options } : {}),
    ...(request.optionMeta ? { optionMeta: request.optionMeta } : {}),
    ...(request.recommendation ? { recommendation: request.recommendation } : {}),
  };
}

/** One entry as the operator was shown it, for `list` with its `requestId`: what a correction has to start from. */
function wholeEntry(request: OperatorRequest) {
  const { leftOut: _leftOut, ...shown } = summary(request);
  return { ...shown, ...entryDetail(request) };
}

/** One open question, or an unread information entry (`kind: "info"`), as `list` shows it. */
function summary(request: OperatorRequest) {
  const waitingForReminder = Boolean(request.remindAt) && !request.escalatedAt;
  const freeTags = extractFreeFormNotificationTags(request.tags);
  const leftOut = Object.keys(entryDetail(request));
  return {
    requestId: request.id,
    ...(extractNotificationKindFromTags(request.tags) === "info" ? { kind: "info" } : {}),
    question: request.question,
    ...(request.tagline ? { tagline: request.tagline } : {}),
    ...(request.priority ? { priority: request.priority } : {}),
    urgency: normalizeNotificationLevel(request.urgency),
    ...(request.reason ? { reason: request.reason } : {}),
    ...(request.replyTo ? { replyTo: request.replyTo } : {}),
    ...(request.people && request.people.length > 0 ? { people: request.people } : {}),
    ...(request.optionEffects ? { optionEffects: request.optionEffects } : {}),
    ...(freeTags.length > 0 ? { tags: freeTags } : {}),
    sentToChannels: questionReachedAChannel(request),
    ...(request.heldUntil ? { held: true, heldUntil: request.heldUntil } : {}),
    ...(waitingForReminder ? { remindAt: request.remindAt } : {}),
    ...(request.deadline ? { expiresAt: request.deadline } : {}),
    askedAt: request.createdAt,
    ...(leftOut.length > 0 ? { leftOut } : {}),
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
    ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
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
