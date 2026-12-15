import {
  ACCEPTED_NOTIFICATION_LEVELS,
  isAcceptedNotificationLevel,
  normalizeNotificationLevel,
  parseFreeFormNotificationTags,
  validateUrgentReason,
  type AcceptedNotificationLevel,
  type NotificationLevel,
} from "../../notifications/index.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import {
  checkOperatorTextWorkspaceLinksAccess,
  type WorkspaceLinkAccessChecker,
} from "../../workspaces/card-workspace-links.js";
import {
  mergeLiftedCardChoicesIntoOptions,
  resolveAndLiftBodyCards,
  type InboxBodyCardSnapshot,
} from "./card-lifting.js";
import { normaliseOperatorOptionsWithEffects, recommendationTooLong, type OperatorOptionInput } from "./choices.js";
import {
  extractInboxBodyWorkspaceHrefs,
  validateInboxEntryFields,
  type InboxEntryBody,
  type InboxEntryFields,
  type InboxEntryPriority,
} from "./entry-fields.js";
import {
  closedFailure,
  getOwnQuestion,
  listOwnQuestions,
  MAX_OPEN_QUESTIONS_PER_CHAT,
  NOT_FOUND,
  type OwnQuestionFailure,
  type OwnQuestionResult,
} from "./own-questions.js";
import { askOperator, getOperatorRequest, notifyOperator, updateOperatorQuestionText } from "./registry.js";
import {
  getInboxBodyCard,
  isAllowedInboxReplyTo,
  isSameAgentSessionKey,
  operatorRequestSourceChat,
} from "./request-entries.js";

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
  options?: OperatorOptionInput[];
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
  /** Optional free-form agent tags (reserved `<namespace>:` prefixes are refused). */
  tags?: readonly string[];
  /** Caller workspace context for checking any `workspace://` links in question/context/reason/tagline/body. */
  caller?: WorkspaceCallerContext;
  /** Test seam for workspace link access checks. */
  checkWorkspaceLink?: WorkspaceLinkAccessChecker;
  /** Test seam for `replyTo` session-tree authority checks. */
  canReplyToSession?: (askingSessionKey: string, replyToSessionKey: string) => boolean;
  /** Test seam for looking up `ui_show` body cards for choice lifting. */
  getBodyCard?: (uiId: string) => InboxBodyCardSnapshot | null;
  /** Hold this live question hidden from the inbox until answered in chat or released on timeout / session end. */
  hold?: boolean;
} & InboxEntryFields;

export type AskedQuestion = {
  requestId: string;
  urgency: QuestionUrgency;
  reason?: string;
  notifiedChannels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
  remindAt?: string;
  heldUntil?: string;
  warnings?: string[];
};

/**
 * Put a question to the operator from a chat. Stored urgency is normalized onto
 * `urgent | normal | low` (`normalizeNotificationLevel`). Legacy `"quiet"` is
 * accepted as an alias for `"normal"` for two releases (D9, A10); the active
 * contact mode decides whether a Normal question waits or goes straight out.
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
  let validatedTags: string[] | undefined;
  if (params.tags !== undefined) {
    const parsedTags = parseFreeFormNotificationTags(params.tags);
    if (!parsedTags.ok) {
      return { ok: false, error: "invalid_tags", message: `Invalid tags: ${parsedTags.error}` };
    }
    validatedTags = parsedTags.tags;
  }
  const parsedOptions = normaliseOperatorOptionsWithEffects(params.options);
  if (!parsedOptions.ok) {
    return { ok: false, error: parsedOptions.error, message: parsedOptions.message };
  }
  const mergedOptionEffects =
    parsedOptions.optionEffects || params.optionEffects
      ? { ...parsedOptions.optionEffects, ...params.optionEffects }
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
  const entryFields = entryCheck.value;
  if (
    entryFields.replyTo !== undefined &&
    !isAllowedInboxReplyTo(sessionKey, entryFields.replyTo, params.canReplyToSession)
  ) {
    return {
      ok: false,
      error: "invalid_reply_to",
      message: "replyTo must be a session of this same agent in this chat's tree.",
    };
  }
  const lifted = resolveAndLiftBodyCards({
    body: entryFields.body,
    allowedSessionKeys: [sessionKey, ...(entryFields.replyTo ? [entryFields.replyTo] : [])],
    getCard: params.getBodyCard ?? getInboxBodyCard,
  });
  if (!lifted.ok) {
    return { ok: false, error: lifted.error, message: lifted.message };
  }
  const mergedOptions = mergeLiftedCardChoicesIntoOptions({
    explicitOptions: parsedOptions.options,
    explicitOptionFromCard: entryFields.optionFromCard,
    explicitOptionMeta: parsedOptions.optionMeta,
    liftedChoices: lifted.liftedChoices,
  });
  const caller: WorkspaceCallerContext = params.caller ?? { agentId: params.agentId, sessionKey };
  const workspaceCheck = await checkOperatorTextWorkspaceLinksAccess(
    [
      question,
      params.context,
      reasonCheck.reason,
      entryFields.tagline,
      ...extractInboxBodyWorkspaceHrefs(entryFields.body),
    ],
    caller,
    params.checkWorkspaceLink,
  );
  if (!workspaceCheck.ok) {
    return { ok: false, error: "workspace_access_denied", message: workspaceCheck.message };
  }
  const asked = await askOperator({
    question,
    ...(params.context?.trim() ? { context: params.context.trim() } : {}),
    ...(mergedOptions.options ? { options: mergedOptions.options } : {}),
    ...(mergedOptions.optionMeta ? { optionMeta: mergedOptions.optionMeta } : {}),
    ...(params.recommendation?.trim() ? { recommendation: params.recommendation } : {}),
    source: { kind: "agent", agentId: params.agentId, sessionKey },
    urgency: level,
    ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
    ...(params.expiresInMs !== undefined ? { timeoutMs: params.expiresInMs } : {}),
    ...(validatedTags && validatedTags.length > 0 ? { tags: validatedTags } : {}),
    ...entryFields,
    ...(mergedOptions.optionFromCard ? { optionFromCard: mergedOptions.optionFromCard } : {}),
    ...(params.hold === true ? { hold: true } : {}),
  });
  const remindAt = getOperatorRequest(asked.requestId)?.remindAt;
  return {
    ok: true,
    requestId: asked.requestId,
    urgency: level,
    ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
    notifiedChannels: asked.notifiedChannels,
    failedChannels: asked.failedChannels,
    ...(remindAt ? { remindAt } : {}),
    ...(asked.heldUntil ? { heldUntil: asked.heldUntil } : {}),
    ...(parsedOptions.optionWarnings?.length ? { warnings: parsedOptions.optionWarnings } : {}),
  };
}

export type InformOwnEntryParams = {
  agentId: string;
  sessionKey: string;
  question: string;
  context?: string;
  urgency?: QuestionUrgencyInput;
  reason?: string;
  tagline?: string;
  body?: InboxEntryBody;
  priority?: InboxEntryPriority;
  replyTo?: string;
  people?: string[];
  tags?: readonly string[];
  caller?: WorkspaceCallerContext;
  checkWorkspaceLink?: WorkspaceLinkAccessChecker;
  /** Test seam for `replyTo` session-tree authority checks. */
  canReplyToSession?: (askingSessionKey: string, replyToSessionKey: string) => boolean;
  /** Test seam for looking up `ui_show` body cards. */
  getBodyCard?: (uiId: string) => InboxBodyCardSnapshot | null;
};

export type InformedEntry = {
  requestId: string;
  urgency: QuestionUrgency;
  kind: "info";
  reason?: string;
  notifiedChannels: string[];
  failedChannels: Array<{ channel: string; error: string }>;
};

/**
 * Write an information-only inbox entry (`questions` `inform` action).
 * Stored in the same shape as `notifyOperator` (`expectReply = 0`, `kind:info`,
 * `status = 'cancelled'`, `cancelReason = 'info_only'`, `noticeUnread = 1`) so
 * today's bell stays unchanged while supporting full entry fields and operator
 * dismissal back to `replyTo`.
 */
export async function informOwnEntry(params: InformOwnEntryParams): Promise<OwnQuestionResult<InformedEntry>> {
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
  const reasonCheck = validateUrgentReason(level, params.reason);
  if (!reasonCheck.ok) {
    return { ok: false, error: reasonCheck.error, message: reasonCheck.message };
  }
  let validatedTags: string[] | undefined;
  if (params.tags !== undefined) {
    const parsedTags = parseFreeFormNotificationTags(params.tags);
    if (!parsedTags.ok) {
      return { ok: false, error: "invalid_tags", message: `Invalid tags: ${parsedTags.error}` };
    }
    validatedTags = parsedTags.tags;
  }
  const entryCheck = validateInboxEntryFields({
    tagline: params.tagline,
    body: params.body,
    priority: params.priority,
    replyTo: params.replyTo,
    people: params.people,
  });
  if (!entryCheck.ok) {
    return { ok: false, error: entryCheck.error, message: entryCheck.message };
  }
  const entryFields = entryCheck.value;
  if (
    entryFields.replyTo !== undefined &&
    !isAllowedInboxReplyTo(sessionKey, entryFields.replyTo, params.canReplyToSession)
  ) {
    return {
      ok: false,
      error: "invalid_reply_to",
      message: "replyTo must be a session of this same agent in this chat's tree.",
    };
  }
  const liftedInfo = resolveAndLiftBodyCards({
    body: entryFields.body,
    allowedSessionKeys: [sessionKey, ...(entryFields.replyTo ? [entryFields.replyTo] : [])],
    getCard: params.getBodyCard ?? getInboxBodyCard,
  });
  if (!liftedInfo.ok) {
    return { ok: false, error: liftedInfo.error, message: liftedInfo.message };
  }
  const caller: WorkspaceCallerContext = params.caller ?? { agentId: params.agentId, sessionKey };
  const workspaceCheck = await checkOperatorTextWorkspaceLinksAccess(
    [
      question,
      params.context,
      reasonCheck.reason,
      entryFields.tagline,
      ...extractInboxBodyWorkspaceHrefs(entryFields.body),
    ],
    caller,
    params.checkWorkspaceLink,
  );
  if (!workspaceCheck.ok) {
    return { ok: false, error: "workspace_access_denied", message: workspaceCheck.message };
  }
  const sent = await notifyOperator({
    message: question,
    ...(params.context?.trim() ? { context: params.context.trim() } : {}),
    source: { kind: "agent", agentId: params.agentId, sessionKey },
    urgency: level,
    ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
    kind: "info",
    cancelReason: "info_only",
    ...(validatedTags && validatedTags.length > 0 ? { tags: validatedTags } : {}),
    ...entryFields,
  });
  return {
    ok: true,
    requestId: sent.requestId,
    urgency: level,
    kind: "info",
    ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
    notifiedChannels: sent.notifiedChannels,
    failedChannels: sent.failedChannels,
  };
}

/**
 * Replace an open entry's ask in place, keeping the same entry id so History
 * never holds twin rows. The prior wording, options, tagline and body are kept
 * in `revisions`, `revision` and `updatedAt` bump, and channel copies are
 * edited where the channel supports `canUpdate`.
 */
export async function replaceOwnQuestion(
  params: AskOwnQuestionParams & { requestId: string },
): Promise<OwnQuestionResult<AskedQuestion & { revision?: number; replaced?: string; old?: OwnQuestionFailure }>> {
  const old = getOwnQuestion(params.requestId, params.sessionKey);
  if (!old) {
    return NOT_FOUND;
  }
  const sessionKey = params.sessionKey.trim();
  const closed = closedFailure(old);
  if (closed) {
    return closed;
  }
  const question = params.question.trim();
  if (!question) {
    return { ok: false, error: "missing_question" };
  }
  const rawUrgency = params.urgency ?? old.urgency;
  if (!isAcceptedNotificationLevel(rawUrgency)) {
    return { ok: false, error: "bad_urgency" };
  }
  const level = normalizeNotificationLevel(rawUrgency);
  const reasonCheck = validateUrgentReason(level, params.reason ?? (level === "urgent" ? old.reason : undefined));
  if (!reasonCheck.ok) {
    return { ok: false, error: reasonCheck.error, message: reasonCheck.message };
  }
  if (params.expiresInMs !== undefined && !(params.expiresInMs > 0 && params.expiresInMs <= MAX_EXPIRY_MS)) {
    return { ok: false, error: "bad_expiry" };
  }
  if (recommendationTooLong(params.recommendation)) {
    return { ok: false, error: "recommendation_too_long" };
  }
  let validatedTags: string[] | undefined;
  if (params.tags !== undefined) {
    const parsedTags = parseFreeFormNotificationTags(params.tags);
    if (!parsedTags.ok) {
      return { ok: false, error: "invalid_tags", message: `Invalid tags: ${parsedTags.error}` };
    }
    validatedTags = parsedTags.tags;
  }
  const parsedOptions = normaliseOperatorOptionsWithEffects(params.options);
  if (!parsedOptions.ok) {
    return { ok: false, error: parsedOptions.error, message: parsedOptions.message };
  }
  const mergedOptionEffects =
    parsedOptions.optionEffects || params.optionEffects
      ? { ...parsedOptions.optionEffects, ...params.optionEffects }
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
  const entryFields = entryCheck.value;
  if (entryFields.replyTo !== undefined) {
    const creatingChat = operatorRequestSourceChat(old.source) ?? sessionKey;
    const allowedForCreator = isAllowedInboxReplyTo(creatingChat, entryFields.replyTo, params.canReplyToSession);
    const allowedForCaller =
      creatingChat === sessionKey || isAllowedInboxReplyTo(sessionKey, entryFields.replyTo, params.canReplyToSession);
    if (!allowedForCreator || !allowedForCaller) {
      return {
        ok: false,
        error: "invalid_reply_to",
        message: "replyTo must be a session of this same agent in this chat's tree.",
      };
    }
  }
  const legacyReplyToAllowed = old.replyTo && isSameAgentSessionKey(sessionKey, old.replyTo) ? [old.replyTo] : [];
  const liftedReplace = resolveAndLiftBodyCards({
    body: entryFields.body,
    allowedSessionKeys: [
      sessionKey,
      ...(operatorRequestSourceChat(old.source) ? [operatorRequestSourceChat(old.source)!] : []),
      ...(entryFields.replyTo ? [entryFields.replyTo] : legacyReplyToAllowed),
    ],
    getCard: params.getBodyCard ?? getInboxBodyCard,
  });
  if (!liftedReplace.ok) {
    return { ok: false, error: liftedReplace.error, message: liftedReplace.message };
  }
  const mergedReplaceOptions = mergeLiftedCardChoicesIntoOptions({
    explicitOptions: parsedOptions.options,
    explicitOptionFromCard: entryFields.optionFromCard,
    explicitOptionMeta: parsedOptions.optionMeta,
    liftedChoices: liftedReplace.liftedChoices,
  });
  const caller: WorkspaceCallerContext = params.caller ?? { agentId: params.agentId, sessionKey };
  const workspaceCheck = await checkOperatorTextWorkspaceLinksAccess(
    [
      question,
      params.context,
      reasonCheck.reason,
      entryFields.tagline,
      ...extractInboxBodyWorkspaceHrefs(entryFields.body),
    ],
    caller,
    params.checkWorkspaceLink,
  );
  if (!workspaceCheck.ok) {
    return { ok: false, error: "workspace_access_denied", message: workspaceCheck.message };
  }

  const nextDeadline =
    params.expiresInMs !== undefined ? new Date(Date.now() + params.expiresInMs).toISOString() : undefined;

  const updated = updateOperatorQuestionText({
    requestId: old.id,
    question,
    context: params.context?.trim() || null,
    options: mergedReplaceOptions.options ?? null,
    recommendation: params.recommendation?.trim() || null,
    tagline: entryFields.tagline ?? null,
    body: entryFields.body ?? null,
    priority: entryFields.priority ?? null,
    ...(params.replyTo !== undefined ? { replyTo: entryFields.replyTo ?? null } : {}),
    people: entryFields.people ?? null,
    optionEffects: entryFields.optionEffects ?? null,
    optionMeta: mergedReplaceOptions.optionMeta ?? null,
    optionFromCard: mergedReplaceOptions.optionFromCard ?? null,
    urgency: level,
    reason: reasonCheck.reason ?? null,
    ...(nextDeadline !== undefined ? { deadline: nextDeadline } : {}),
    ...(validatedTags !== undefined ? { tags: validatedTags } : {}),
  });
  if (!updated.ok) {
    const current = getOperatorRequest(old.id);
    if (current && current.status !== "pending") {
      return closedFailure(current) ?? { ok: false, error: `already_${current.status}` };
    }
    return {
      ok: false,
      error: updated.error ?? "not_updated",
      ...(updated.message ? { message: updated.message } : {}),
    };
  }
  const current = updated.request ?? getOperatorRequest(old.id) ?? old;
  return {
    ok: true,
    requestId: old.id,
    ...(updated.revision !== undefined ? { revision: updated.revision } : {}),
    urgency: level,
    ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
    notifiedChannels: current.channels,
    failedChannels: [],
    replaced: old.id,
    ...(current.remindAt ? { remindAt: current.remindAt } : {}),
    ...(parsedOptions.optionWarnings?.length ? { warnings: parsedOptions.optionWarnings } : {}),
  };
}
