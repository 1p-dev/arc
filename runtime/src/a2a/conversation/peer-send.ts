/**
 * A message this instance's agent SENT to the other side of a chat another
 * instance started: the record of it, and how a reader knows one.
 *
 * A SHARED CHAT IS A TEAM CHAT (operator, 2026-09-21). Since 2026-07-24 the
 * gateway never treats an agent's prose as transport
 * (`engram/concepts/projects/team-chat.md`): a reply is an explicit `teammate`
 * send. The sharing side built the opposite, and every defect of the first
 * live try-out came from it. So the agent's ordinary words stay in the chat,
 * with its operator, and what reaches the other instance is a send.
 *
 * ONE OWNER FOR BOTH ENDS OF THE FACT. The tool's arm
 * (`agents/team-chat/hosted-peer-send.ts`) writes the record with
 * `buildA2aPeerSendRecord`, and a reader tells such a row from every other row
 * with `readA2aPeerSendText`. Kept together so the two cannot drift, and kept a
 * leaf so the reader does not pull the team-chat runtime into the A2A graph.
 *
 * WHAT MAKES A ROW ONE, AND WHY NOTHING ELSE CAN LOOK LIKE IT. It is an
 * outgoing team-chat row whose sender AND recipient session are the hosted
 * chat's own key. The local teammate path can never write that: it refuses a
 * send that targets the calling session before anything is recorded
 * (`agents/team-chat/runtime.ts`). So a send to a local helper made from inside
 * a hosted chat names the helper's session and is not one of these.
 *
 * NO THREAD ROW STANDS BEHIND `threadId`. A thread row is keyed on a local
 * target session (`agents/team-chat/thread-store.ts`) and the other side has
 * none, which is the same reason `remote-teammate.ts` opens no thread. The
 * record still requires the field, so it carries the hosted chat's own key: the
 * one id this instance already has for the conversation, and one that says
 * nothing about the connection or the peer.
 */

import { normalizeTeamChatRecord, type TeamChatRecord, type TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import type { A2aContext } from "../store/types.js";
import { a2aConversationRef, isA2aOpeningConversation } from "./hosted-session-key.js";

/**
 * The record of one send to the other side of `conversation`, naming that
 * conversation by its digest (`toConversation`).
 *
 * WHO IT WENT TO (`addressee`) is the other side's latest speaker in this
 * conversation, as the chat's session entry keeps them
 * (`participants.ts`): their name, their connection and the local path of
 * their picture. Recorded at write time so the card names the addressee from
 * the row itself. A conversation the other side has not spoken in yet has
 * none, and the card falls back to the connection's name.
 */
export function buildA2aPeerSendRecord(params: {
  conversation: Pick<A2aContext, "contextKey" | "localSessionKey" | "localAgentId">;
  replyId: string;
  replyTo?: string[];
  addressee?: TeamChatRemoteAuthor;
}): TeamChatRecord {
  const { contextKey, localSessionKey, localAgentId } = params.conversation;
  return {
    threadId: localSessionKey,
    replyId: params.replyId,
    ...(params.replyTo?.length ? { replyTo: params.replyTo } : {}),
    fromAgentId: localAgentId,
    fromSessionKey: localSessionKey,
    toAgentId: localAgentId,
    toSessionKey: localSessionKey,
    deliveryMode: "wake",
    direction: "outgoing",
    ...(params.addressee ? { remoteRecipient: params.addressee } : {}),
    // WHICH CONVERSATION, since a chat can hold several: only this one's
    // reader carries the row. The digest, never the key.
    toConversation: a2aConversationRef(contextKey),
  };
}

/**
 * Is this record a send to the other side of a chat another instance started?
 *
 * The shape alone answers it, with no conversation in hand: sender and
 * recipient session are the same key, which the local teammate path refuses
 * before anything is recorded. The model boundary asks it to say where such a
 * send went (`agents/pi-embedded-runner/team-chat-model-context.ts`).
 */
export function isA2aPeerSendRecord(record: TeamChatRecord | undefined): boolean {
  return (
    record?.direction === "outgoing" &&
    record.toSessionKey !== undefined &&
    record.fromSessionKey === record.toSessionKey
  );
}

/**
 * The words of a send to this conversation's other side, or null for any other row.
 *
 * `message` is the pi message inside a transcript entry, not the entry.
 *
 * A CHAT MAY HOLD SEVERAL CONVERSATIONS (a team room), so with `contextKey`
 * a send crosses only to the conversation it names (`toConversation`), and a
 * row from before rows named one only to the conversation that opened the
 * chat, which was then its only one. Words meant for one party must never
 * ride another's reply. Without `contextKey` every send of the chat is read,
 * which only a caller that watches for no party (the late-send watcher, which
 * projects nothing) may ask.
 */
export function readA2aPeerSendText(
  message: unknown,
  conversation: Pick<A2aContext, "localSessionKey"> & { contextKey?: string },
): string | null {
  if (!message || typeof message !== "object") {
    return null;
  }
  const row = message as { role?: unknown; content?: unknown; teamChat?: unknown };
  if (row.role !== "user" || typeof row.content !== "string") {
    return null;
  }
  const record = normalizeTeamChatRecord(row.teamChat);
  if (!isA2aPeerSendRecord(record) || record?.fromSessionKey !== conversation.localSessionKey) {
    return null;
  }
  if (conversation.contextKey !== undefined && !addressedTo(record, conversation.contextKey)) {
    return null;
  }
  return row.content.trim() ? row.content : null;
}

function addressedTo(record: TeamChatRecord, contextKey: string): boolean {
  return record.toConversation
    ? record.toConversation === a2aConversationRef(contextKey)
    : isA2aOpeningConversation(record.fromSessionKey, contextKey);
}
