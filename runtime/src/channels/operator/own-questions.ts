import { extractNotificationKindFromTags, parseFreeFormNotificationTags } from "../../notifications/index.js";
import { getPrimaryOperatorLastAt } from "../../sidebar/operator-participation.js";
import {
  mergeLiftedCardChoicesIntoOptions,
  resolveAndLiftBodyCards,
  type InboxBodyCardSnapshot,
} from "./card-lifting.js";
import {
  normaliseOperatorOptionsWithEffects,
  recommendationTooLong,
  resolveOperatorChoiceAnswer,
  type OperatorOptionInput,
  type OperatorOptionMeta,
} from "./choices.js";
import {
  validateInboxEntryFields,
  type InboxEntryBody,
  type InboxEntryPriority,
  type InboxOptionFromCard,
} from "./entry-fields.js";
import { currentTurnCarriesOperatorAuthority, type HeldAnswerOwnerContext } from "./operator-turn-authority.js";
import { asksForAnswer, isQuestionExpiry, quietReminderDelayMs } from "./question.js";
import {
  cancelOperatorRequest,
  closeOperatorRequest,
  getOperatorRequest,
  listOperatorRequestDeliveries,
  listOperatorRequests,
  moveOperatorReminder,
  respondToOperatorRequest,
  settleDeliveredMessages,
  updateOperatorQuestionText,
  type OperatorRequest,
} from "./registry.js";
import {
  getInboxBodyCard,
  isAllowedInboxReplyTo,
  isSameAgentSessionKey,
  operatorRequestSourceChat,
} from "./request-entries.js";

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
export type OwnQuestionFailure = {
  ok: false;
  error: string;
  message?: string;
  answer?: string;
  answeredVia?: string;
  outcome?: string;
};

export type OwnQuestionResult<T extends object = object> = ({ ok: true } & T) | OwnQuestionFailure;

/** True when `caller` is either the chat that created the entry or its `replyTo` target (exact trimmed match). */
export function ownsInboxEntry(request: Pick<OperatorRequest, "source" | "replyTo">, sessionKey: string): boolean {
  const caller = sessionKey.trim();
  if (!caller) {
    return false;
  }
  return operatorRequestSourceChat(request.source) === caller || request.replyTo?.trim() === caller;
}

function isInfoEntry(request: Pick<OperatorRequest, "tags">): boolean {
  return extractNotificationKindFromTags(request.tags) === "info";
}

/**
 * A `kind:info` entry is settled the moment it is written (`cancelReason:
 * info_only`) and stays in the Inbox only through its unread flag. Until the
 * operator reads or dismisses it, it is still the filing chat's live entry:
 * `list` shows it and `update` may change it.
 */
function isUnreadInfoEntry(request: OperatorRequest): boolean {
  return (
    isInfoEntry(request) &&
    request.status !== "pending" &&
    request.unread === true &&
    request.expectReply !== true &&
    !request.dismissedAt &&
    !request.dismissUndoUntil
  );
}

/**
 * Why an info entry can no longer be changed: a chat closed it, or the operator
 * read or dismissed it. Closing also stamps the read time, so the status is
 * asked first.
 */
function infoSettledFailure(request: OperatorRequest): OwnQuestionFailure {
  if (request.status === "closed") {
    return closedFailure(request) ?? { ok: false, error: "already_closed" };
  }
  return request.status === "dismissed"
    ? { ok: false, error: "already_dismissed" }
    : { ok: false, error: "already_read" };
}

/** This chat's question with this id, whatever its status; nothing for any other request. */
export function getOwnQuestion(requestId: string, sessionKey: string): OperatorRequest | undefined {
  const caller = sessionKey.trim();
  const request = requestId.trim() ? getOperatorRequest(requestId.trim()) : null;
  if (!caller || !request || !asksForAnswer(request) || !ownsInboxEntry(request, caller)) {
    return undefined;
  }
  return request;
}

/** This chat's question or `kind:info` entry with this id; nothing for any other request. */
export function getOwnEntry(requestId: string, sessionKey: string): OperatorRequest | undefined {
  const caller = sessionKey.trim();
  const request = requestId.trim() ? getOperatorRequest(requestId.trim()) : null;
  if (!caller || !request || !(asksForAnswer(request) || isInfoEntry(request)) || !ownsInboxEntry(request, caller)) {
    return undefined;
  }
  return request;
}

/** Why a question that is not pending cannot be changed; an answered one says how it was answered. */
export function closedFailure(request: OperatorRequest): OwnQuestionFailure | undefined {
  if (request.status === "pending") {
    return undefined;
  }
  return {
    ok: false,
    error: `already_${request.status}`,
    ...(request.status === "answered" ? { answer: request.answer, answeredVia: request.answeredVia } : {}),
    ...(request.status === "closed" && request.outcome ? { outcome: request.outcome } : {}),
  };
}

/** Why an entry that is already settled cannot be acted on, whichever kind it is. */
function settledEntryFailure(request: OperatorRequest): OwnQuestionFailure | undefined {
  return isInfoEntry(request) && request.status !== "pending" ? infoSettledFailure(request) : closedFailure(request);
}

export const NOT_FOUND: OwnQuestionFailure = { ok: false, error: "not_found" };

/** The questions this chat owns (asked by it or routed to it via `replyTo`) that still wait for the operator, newest first. */
export function listOwnQuestions(sessionKey: string): OperatorRequest[] {
  const caller = sessionKey.trim();
  if (!caller) {
    return [];
  }
  return listOperatorRequests({ status: "pending", limit: 500, includePretend: true, includeHeld: true }).filter(
    (request) => asksForAnswer(request) && ownsInboxEntry(request, caller),
  );
}

/**
 * What the `questions` tool's `list` shows: this chat's waiting questions, then
 * its `kind:info` entries the operator has not read or dismissed yet (read
 * from the bell's own unread list, so nothing settled is scanned). The open
 * question cap counts only questions (`listOwnQuestions`).
 */
export function listOwnEntries(sessionKey: string): OperatorRequest[] {
  const caller = sessionKey.trim();
  if (!caller) {
    return [];
  }
  const unreadInfo = listOperatorRequests({ unreadNotices: true, limit: 500, includePretend: true }).filter(
    (request) => isUnreadInfoEntry(request) && ownsInboxEntry(request, caller),
  );
  return [...listOwnQuestions(caller), ...unreadInfo];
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
  const result = await cancelOperatorRequest({
    requestId: request.id,
    reason: REASON_TEXT[params.reason],
    via: "chat",
    from: { sessionKey: params.sessionKey.trim() },
    withdrawnBySessionKey: params.sessionKey.trim(),
  });
  if (!result.ok) {
    return { ok: false, error: result.error ?? "not_withdrawn" };
  }
  settleDeliveredMessages({ ...request, status: "cancelled" }, "expired");
  return { ok: true };
}

/**
 * Close an entry owned by this chat (a pending question or an unread info entry)
 * with an outcome line. Delivers a `closed` turn to `replyTo` when `replyTo` is
 * a different session; skips self-echo when closing from `replyTo` itself. An
 * information entry the operator has read or dismissed is settled already, and
 * says which.
 */
export async function closeOwnEntry(params: {
  requestId: string;
  sessionKey: string;
  outcome: string;
}): Promise<OwnQuestionResult<{ outcome: string }>> {
  const request = getOwnEntry(params.requestId, params.sessionKey);
  if (!request) {
    return NOT_FOUND;
  }
  if (request.status !== "pending" && !request.unread) {
    return settledEntryFailure(request) ?? { ok: false, error: `already_${request.status}` };
  }
  const outcome = params.outcome.trim();
  if (!outcome) {
    return { ok: false, error: "missing_outcome" };
  }
  const result = await closeOperatorRequest({
    requestId: request.id,
    outcome,
    via: "chat",
    from: { sessionKey: params.sessionKey.trim() },
    closedBySessionKey: params.sessionKey.trim(),
  });
  if (!result.ok) {
    const settled = result.request ? settledEntryFailure(result.request) : undefined;
    return settled ?? { ok: false, error: result.error ?? "not_closed" };
  }
  return { ok: true, outcome };
}

export type { HeldAnswerOwnerContext };

const HELD_OWNER_ONLY_MESSAGE = "Only the operator's own reply in this chat can settle a held question.";

/**
 * Record an answer the operator gave in the asking chat, so the question's
 * card comes off Now. The answer is the chat's report of what they said: it is
 * stored as answered on "chat", by the asking chat, so it never reads as the
 * operator's own tap or as an answer from one of their channels, and it goes
 * to no one (the asker has it). A question that was answered somewhere else
 * first stays as that answer; the failure says what it was.
 *
 * For a held live question (`heldUntil` set), enforces server-side that:
 * 1. The current turn carries verified owner authority (rejecting non-owner
 *    participants in shared chats, outside contacts, email, and unstamped turns).
 * 2. Real operator participation is recorded for this chat in
 *    `session_operator_last` at or after the question's `createdAt` (blocking
 *    cron/timer turns and same-turn self-settlement).
 */
export async function answerOwnQuestionHere(params: {
  requestId: string;
  sessionKey: string;
  answer: string;
  ownerContext?: HeldAnswerOwnerContext;
  /** Test seam for reading recorded operator participation in `sessionKey`. */
  readOperatorLastAt?: (sessionKey: string) => string | null;
}): Promise<OwnQuestionResult<{ answer: string }>> {
  const request = getOwnQuestion(params.requestId, params.sessionKey);
  if (!request) {
    return NOT_FOUND;
  }
  const closed = closedFailure(request);
  if (closed) {
    return closed;
  }
  if (request.heldUntil) {
    if (!currentTurnCarriesOperatorAuthority(params.ownerContext)) {
      return { ok: false, error: "owner_only", message: HELD_OWNER_ONLY_MESSAGE };
    }
    let lastAt: string | null = null;
    try {
      lastAt = (params.readOperatorLastAt ?? getPrimaryOperatorLastAt)(params.sessionKey);
    } catch {
      lastAt = null;
    }
    if (!lastAt || lastAt < request.createdAt) {
      return { ok: false, error: "owner_only", message: HELD_OWNER_ONLY_MESSAGE };
    }
  }
  const text = params.answer.trim();
  if (!text) {
    return { ok: false, error: "missing_answer" };
  }
  if (text.length > MAX_ANSWER_CHARS) {
    return { ok: false, error: "answer_too_long" };
  }
  const answer = resolveOperatorChoiceAnswer(request.options, text, request.recommendation);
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
 * Revise an open question, or an information entry the operator has not read
 * or dismissed yet, in place, keeping its entry id and recording the
 * previous wording, options, tagline and body in `revisions`. Allowed even
 * after copies have reached channels: delivered copies are edited in place
 * where the channel supports `canUpdate` and left as-is elsewhere. Once the
 * operator has read or dismissed an information entry it answers
 * `already_read` or `already_dismissed`, and `already_closed` once a chat has
 * closed it.
 */
export function updateOwnQuestion(params: {
  requestId: string;
  sessionKey: string;
  question?: string;
  context?: string;
  options?: OperatorOptionInput[];
  /** An empty one takes the recommendation away. */
  recommendation?: string;
  tagline?: string;
  body?: InboxEntryBody;
  priority?: InboxEntryPriority;
  replyTo?: string;
  people?: string[];
  optionEffects?: Record<string, string>;
  tags?: readonly string[];
  /** How long the question stays open from now, in place of the time it had left. */
  expiresInMs?: number;
  /** Test seam for `replyTo` session-tree authority checks. */
  canReplyToSession?: (askingSessionKey: string, replyToSessionKey: string) => boolean;
  /** Test seam for looking up `ui_show` body cards for choice lifting. */
  getBodyCard?: (uiId: string) => InboxBodyCardSnapshot | null;
}): OwnQuestionResult<{ revision?: number; expiresAt?: string; warnings?: string[] }> {
  const request = getOwnEntry(params.requestId, params.sessionKey);
  if (!request) {
    return NOT_FOUND;
  }
  const unreadInfo = isUnreadInfoEntry(request);
  if (!unreadInfo) {
    const settled = settledEntryFailure(request);
    if (settled) {
      return settled;
    }
  }
  // An information entry has nothing to answer, so it takes no choices.
  if (unreadInfo && (params.options !== undefined || params.recommendation !== undefined)) {
    return { ok: false, error: "info_takes_no_choices" };
  }
  if (unreadInfo && params.expiresInMs !== undefined) {
    return { ok: false, error: "info_takes_no_expiry" };
  }
  if (params.expiresInMs !== undefined && !isQuestionExpiry(params.expiresInMs)) {
    return { ok: false, error: "bad_expiry" };
  }
  const question = params.question?.trim();
  if (params.question !== undefined && !question) {
    return { ok: false, error: "missing_question" };
  }
  if (recommendationTooLong(params.recommendation)) {
    return { ok: false, error: "recommendation_too_long" };
  }
  let options: string[] | undefined;
  let parsedOptionEffects: Record<string, string> | undefined;
  let parsedOptionMeta: Record<string, OperatorOptionMeta> | undefined;
  let optionWarnings: string[] | undefined;
  if (params.options !== undefined) {
    const parsed = normaliseOperatorOptionsWithEffects(params.options);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, message: parsed.message };
    }
    options = parsed.options ?? [];
    parsedOptionEffects = parsed.optionEffects;
    parsedOptionMeta = parsed.optionMeta;
    optionWarnings = parsed.optionWarnings;
  }
  const mergedOptionEffects =
    params.optionEffects !== undefined || parsedOptionEffects !== undefined
      ? { ...parsedOptionEffects, ...params.optionEffects }
      : undefined;
  const entryCheck = validateInboxEntryFields({
    tagline: params.tagline,
    body: params.body,
    priority: params.priority,
    replyTo: params.replyTo,
    people: params.people,
    optionEffects: mergedOptionEffects,
  });
  if (!entryCheck.ok) {
    return { ok: false, error: entryCheck.error, message: entryCheck.message };
  }
  let validatedTags: string[] | undefined;
  if (params.tags !== undefined) {
    const parsedTags = parseFreeFormNotificationTags(params.tags);
    if (!parsedTags.ok) {
      return { ok: false, error: "invalid_tags", message: `Invalid tags: ${parsedTags.error}` };
    }
    validatedTags = parsedTags.tags;
  }
  const fields = entryCheck.value;
  if (fields.replyTo !== undefined) {
    const creatingChat = operatorRequestSourceChat(request.source) ?? params.sessionKey.trim();
    const callerChat = params.sessionKey.trim();
    const allowedForCreator = isAllowedInboxReplyTo(creatingChat, fields.replyTo, params.canReplyToSession);
    const allowedForCaller =
      creatingChat === callerChat || isAllowedInboxReplyTo(callerChat, fields.replyTo, params.canReplyToSession);
    if (!allowedForCreator || !allowedForCaller) {
      return {
        ok: false,
        error: "invalid_reply_to",
        message: "replyTo must be a session of this same agent in this chat's tree.",
      };
    }
  }
  const effectiveBody = params.body !== undefined ? fields.body : request.body;
  let nextOptions = options;
  let nextOptionFromCard: Record<string, InboxOptionFromCard> | null | undefined =
    params.body !== undefined || options !== undefined ? null : undefined;
  let nextOptionMeta: Record<string, OperatorOptionMeta> | null | undefined =
    options !== undefined ? (parsedOptionMeta ?? null) : undefined;
  if (params.body !== undefined || options !== undefined) {
    const legacyReplyToAllowed =
      request.replyTo && isSameAgentSessionKey(params.sessionKey.trim(), request.replyTo) ? [request.replyTo] : [];
    const lifted = resolveAndLiftBodyCards({
      body: effectiveBody,
      allowedSessionKeys: [
        params.sessionKey.trim(),
        ...(operatorRequestSourceChat(request.source) ? [operatorRequestSourceChat(request.source)!] : []),
        ...(fields.replyTo ? [fields.replyTo] : legacyReplyToAllowed),
      ],
      getCard: params.getBodyCard ?? getInboxBodyCard,
    });
    if (!lifted.ok) {
      return { ok: false, error: lifted.error, message: lifted.message };
    }
    if (unreadInfo && lifted.liftedChoices.length > 0) {
      return { ok: false, error: "info_takes_no_choices" };
    }
    if (lifted.liftedChoices.length > 0 || options !== undefined) {
      const merged = mergeLiftedCardChoicesIntoOptions({
        explicitOptions: options !== undefined ? options : request.options,
        explicitOptionMeta: options !== undefined ? parsedOptionMeta : request.optionMeta,
        liftedChoices: lifted.liftedChoices,
      });
      nextOptions = merged.options ?? [];
      nextOptionFromCard = merged.optionFromCard ?? null;
      nextOptionMeta = merged.optionMeta ?? null;
    }
  }
  const now = Date.now();
  const expiresAt = params.expiresInMs !== undefined ? new Date(now + params.expiresInMs).toISOString() : undefined;
  const result = updateOperatorQuestionText({
    requestId: request.id,
    ...(expiresAt !== undefined ? { deadline: expiresAt } : {}),
    ...(question ? { question } : {}),
    ...(params.context !== undefined ? { context: params.context.trim() || null } : {}),
    ...(nextOptions !== undefined ? { options: nextOptions } : {}),
    ...(params.recommendation !== undefined ? { recommendation: params.recommendation.trim() || null } : {}),
    ...(params.tagline !== undefined ? { tagline: fields.tagline ?? null } : {}),
    ...(params.body !== undefined ? { body: fields.body ?? null } : {}),
    ...(params.priority !== undefined ? { priority: fields.priority ?? null } : {}),
    ...(params.replyTo !== undefined ? { replyTo: fields.replyTo ?? null } : {}),
    ...(params.people !== undefined ? { people: fields.people ?? null } : {}),
    ...(mergedOptionEffects !== undefined ? { optionEffects: fields.optionEffects ?? null } : {}),
    ...(nextOptionMeta !== undefined ? { optionMeta: nextOptionMeta } : {}),
    ...(nextOptionFromCard !== undefined ? { optionFromCard: nextOptionFromCard } : {}),
    ...(validatedTags !== undefined ? { tags: validatedTags } : {}),
    ...(unreadInfo ? { allowUnreadInfo: true } : {}),
  });
  // A sooner expiry brings a waiting reminder with it, so the question is still pushed in time to be answered.
  if (result.ok && params.expiresInMs !== undefined && request.remindAt && !request.escalatedAt) {
    const reminderInMs = Date.parse(request.remindAt) - now;
    if (reminderInMs > params.expiresInMs / 2) {
      moveOwnReminder({ requestId: request.id, sessionKey: params.sessionKey, delayMs: reminderInMs });
    }
  }
  return result.ok
    ? {
        ok: true,
        ...(result.revision !== undefined ? { revision: result.revision } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(optionWarnings?.length ? { warnings: optionWarnings } : {}),
      }
    : { ok: false, error: result.error ?? "not_updated", ...(result.message ? { message: result.message } : {}) };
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
