/**
 * The two message paths of a trusted contact (`flowdown/runtime/contact-trust.ts`), and the one place that decides them:
 *
 * - a new message, from their own direct chat to the operator's chat named on their card;
 * - an answer, to the operator's chat that asked them something, once per question (`trusted-questions.ts`).
 *
 * Both start in a turn the person themselves started in their own direct chat. A turn somebody else's message, a
 * scheduled job or another session started there is not theirs, and neither is one in a group.
 *
 * Each answer here is read fresh from the card, so switching the person off holds from the next send.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { findLiveContactTrust, type LiveContactTrust } from "../../flowdown/runtime/contact-trust.js";
import { resolveBoundDeliveryDestination } from "../../infra/outbound/delivery-binding.js";
import { externalDirectChatOf } from "../../sessions/external-direct-chat.js";
import { type TurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import { normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { cleanTagLabel } from "../../sessions/session-label.js";
import { originOfSessionRow } from "../../sessions/session-origin.js";
import { insideSessionPassesOn } from "../tools/policy/inside-session.js";
import { isUnrecordedOperatorDashboardSession } from "../turn-origin.js";
import { findOpenTrustedQuestion, listOpenTrustedQuestions, type TrustedQuestion } from "./trusted-questions.js";

/** What these rules read of the sending turn. */
export type TrustedSendTurn = {
  requesterSessionKey: string;
  requesterSandboxed: boolean;
  senderOrigin: TurnOrigin;
  /** A person's own message started the turn, as its run holds it: no timer, heartbeat, job, notice or resume. */
  startedByPerson: boolean;
};

/** What they read of a chat: its row, and the configuration its delivery bindings are in. */
export type ChatReader = {
  cfg: PlayerOneConfig;
  loadSessionEntry: (sessionKey: string) => { entry?: SessionEntry };
};

/**
 * The trusted person whose own message started this turn, or undefined. The turn is a direct contact's, entered at
 * this chat's own door, and the chat is the direct chat of the exact sender the card names.
 */
export function trustedSenderOf(turn: TrustedSendTurn): LiveContactTrust | undefined {
  const origin = turn.senderOrigin;
  if (
    turn.requesterSandboxed ||
    !turn.startedByPerson ||
    origin.origin !== "direct" ||
    origin.passedOn ||
    origin.doorDefault ||
    origin.sessionRefused ||
    origin.unreadable ||
    origin.unverifiedReason !== undefined ||
    (origin.scheduledJobs?.length ?? 0) > 0
  ) {
    return undefined;
  }
  return trustedPersonOfChat(turn.requesterSessionKey);
}

/** The trusted person whose direct chat this is, or undefined. */
export function trustedPersonOfChat(sessionKey: string): LiveContactTrust | undefined {
  const chat = externalDirectChatOf(sessionKey);
  return chat ? findLiveContactTrust(chat) : undefined;
}

/**
 * Whether this is one of the operator's own chats, that nobody else reads or writes in: opened from the dashboard with
 * a local agent, started by the operator, no group's, contact's, other instance's or coding harness's, and not pinned
 * to a channel its replies would go out on. Anything that will not read is not.
 */
export function isOperatorsOwnChat(sessionKey: string, read: ChatReader): boolean {
  const key = normalizeSessionKey(sessionKey);
  try {
    const entry = read.loadSessionEntry(key).entry;
    if (!entry?.sessionId || entry.acp) {
      return false;
    }
    const origin = originOfSessionRow(key, entry);
    return (
      (origin === undefined || origin === "operator") &&
      isUnrecordedOperatorDashboardSession(key) &&
      insideSessionPassesOn(key) &&
      resolveBoundDeliveryDestination({ cfg: read.cfg, sessionKey: key }) === undefined
    );
  } catch {
    return false;
  }
}

/**
 * Which of the trusted paths a send is, when it is one:
 *
 * - `message`: the person's own message to the chat named on their card;
 * - `answer`: their answer to a question one of the operator's chats asked them;
 * - `question`: one of the operator's own chats, in a turn the operator's own message started there, writing to the
 *   person's direct chat. It is delivered to them on their channel, and they may answer it once.
 */
export type TrustedRoute =
  | { kind: "message"; trust: LiveContactTrust }
  | { kind: "answer"; trust: LiveContactTrust; question: TrustedQuestion }
  | { kind: "question"; trust: LiveContactTrust };

/** The path of a person's own send, or undefined when neither is open to it. `replyTo` is what it says it answers. */
export function trustedOutsideRoute(
  turn: TrustedSendTurn & ChatReader,
  targetSessionKey: string,
  replyTo: readonly string[],
): Extract<TrustedRoute, { kind: "message" | "answer" }> | undefined {
  const trust = trustedSenderOf(turn);
  const target = normalizeSessionKey(targetSessionKey);
  if (!trust || !isOperatorsOwnChat(target, turn)) {
    return undefined;
  }
  const question = findOpenTrustedQuestion({
    replyTo,
    askerSessionKey: target,
    contactSessionKey: turn.requesterSessionKey,
  });
  if (question) {
    return { kind: "answer", trust, question };
  }
  return target === normalizeSessionKey(trust.messageSessionKey) ? { kind: "message", trust } : undefined;
}

function trustedQuestionRoute(
  turn: TrustedSendTurn & ChatReader,
  targetSessionKey: string,
): Extract<TrustedRoute, { kind: "question" }> | undefined {
  const origin = turn.senderOrigin;
  if (
    turn.requesterSandboxed ||
    !turn.startedByPerson ||
    !turnIsInside(origin) ||
    (origin.scheduledJobs?.length ?? 0) > 0 ||
    // Work another session handed to this chat is not the operator speaking here.
    origin.passedOn ||
    origin.sessionRefused ||
    !isOperatorsOwnChat(turn.requesterSessionKey, turn)
  ) {
    return undefined;
  }
  const trust = trustedPersonOfChat(targetSessionKey);
  return trust ? { kind: "question", trust } : undefined;
}

export function trustedRouteOf(
  turn: TrustedSendTurn & ChatReader,
  targetSessionKey: string,
  replyTo: readonly string[],
): TrustedRoute | undefined {
  return trustedOutsideRoute(turn, targetSessionKey, replyTo) ?? trustedQuestionRoute(turn, targetSessionKey);
}

/** What a send into a trusted person's chat is told when it is not the operator's question. */
export const TRUSTED_PERSON_CHAT_REFUSAL =
  "This chat is with a trusted contact. Only a message the operator asks for, in a turn they start in their own chat, goes there. Nothing was sent.";

/**
 * Whether a message may be written into this chat, as far as a trusted person goes: their chat takes the operator's
 * question (above) and nothing else, so no other session's words are left in it for them to ask about. Every other
 * chat is not this rule's to judge.
 */
export function trustedPersonChatTakes(
  turn: TrustedSendTurn & ChatReader & { sendReplyTo?: readonly string[] },
  targetSessionKey: string,
): boolean {
  const target = normalizeSessionKey(targetSessionKey);
  return (
    !trustedPersonOfChat(target) || (turn.sendReplyTo !== undefined && trustedQuestionRoute(turn, target) !== undefined)
  );
}

/** The most open questions a turn is told of. */
const OPEN_QUESTIONS_SHOWN = 5;

/**
 * What a trusted person's own turn is told: how to pass a message of theirs on, and which questions await their
 * answer. It changes with each question, so it rides the tail of the request and never the cached prompt.
 */
export function buildTrustedContactContext(params: {
  sessionKey: string;
  sandboxed: boolean;
  origin: TurnOrigin;
  startedByPerson: boolean;
}): string {
  const trust = trustedSenderOf({
    requesterSessionKey: params.sessionKey,
    requesterSandboxed: params.sandboxed,
    senderOrigin: params.origin,
    startedByPerson: params.startedByPerson,
  });
  if (!trust) {
    return "";
  }
  const name = JSON.stringify(cleanTagLabel(trust.displayName));
  const send = (key: string, replyId?: string) =>
    `teammate_send(sessionKey=${JSON.stringify(key)}, ` +
    `${replyId ? `replyTo=${JSON.stringify([replyId])}, ` : ""}message="<their words>")`;
  const questions = listOpenTrustedQuestions(params.sessionKey, OPEN_QUESTIONS_SHOWN);
  return [
    `[Trusted contact] The operator lets ${name} write to them. When ${name} asks you to tell the operator something, ` +
      `pass on what they said, in their own words, with ${send(trust.messageSessionKey)}. ` +
      "It shows under their name. Say it was sent only when the tool answers accepted.",
    ...questions.map(
      (question) =>
        `Asked of ${name} and not answered yet (${new Date(question.askedAt).toISOString()}): when they answer it, ` +
        `send the answer once with ${send(question.askerSessionKey, question.replyId)}.`,
    ),
  ].join("\n");
}
