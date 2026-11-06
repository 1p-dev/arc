/**
 * Whom a send from a chat another instance started goes to.
 *
 * A TEAM ROOM (operator, 2026-09-23): such a chat may hold several
 * conversations, one per party that joined it, and the agent hosting it decides
 * whom each send is for. The model names a remote party by ONE id, the contact
 * handle its tags show (`c-7kq2`,
 * `private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md` item 11), and
 * never by a session key, a context key or a peer id.
 *
 * THE CHAIN, each link owned elsewhere: the handle names a contact
 * (`resolveContactRef`, the one resolver, which also follows a contact merged
 * into another); the chat's session entry says which speaker that contact is
 * and which conversation they speak in (`participants`, one entry per speaker
 * per conversation, `id` = the conversation's key, `participants.ts`); and that
 * conversation is one of the chat's live ones (`listA2aHostedConversations`).
 * The send then goes through that conversation alone: its row, its poke, its
 * undelivered line (`agents/team-chat/hosted-peer-send.ts`), and the row names
 * that speaker as its addressee.
 *
 * SEVERAL SPEAKERS ON ONE CONVERSATION SHARE ITS ROUTE, which is correct: they
 * read the same conversation. A handle picks WHO the send is addressed to; the
 * conversation it rides is theirs.
 *
 * ONE OTHER SIDE AND NO `to` IS TODAY'S SEND, unchanged: the conversation's
 * one speaker is named, and a conversation with several (their operator and
 * their agent) is named as the other side, with no speaker picked for it.
 * Several other sides and no `to`, or a `to` naming nobody here, is refused
 * with the handles the agent can use, because a guess would put words meant
 * for one party in front of another.
 *
 * A MERGED CONTACT (`mergeContacts`) is the contact it went into: `to` naming
 * either one reaches a conversation whose entry still holds the merged id.
 *
 * One contact on two conversations (a party that joined twice) goes to the
 * conversation their entry was last written in.
 */

import { resolveContactRef } from "../../flowdown/runtime/contacts.js";
import type { TeamChatRemoteAuthor } from "../../sessions/remote-author.js";
import type { A2aContext } from "../store/types.js";
import { listA2aHostedConversations } from "./admission.js";
import { participantAuthor } from "./participants.js";
import { readSessionParticipantsWithContacts, type SessionParticipantWithContact } from "./speaker-label.js";

/** One party a send can go to, as the model may be told of them: never an internal id. */
export type A2aHostedRecipient = {
  conversation: A2aContext;
  /** Their contact's handle, when the directory has them. */
  handle?: string;
  /** Their contact's current name, else the name they arrived with. */
  name: string;
  /**
   * The speaker the send's row names as its addressee, as their entry stores
   * them. Absent when the send is to a conversation rather than one speaker of
   * it: nobody has spoken yet, or several have and none was named.
   */
  addressee?: TeamChatRemoteAuthor;
};

export type A2aHostedRecipientChoice =
  /** No live conversation another instance started in this chat. */
  { kind: "none" } | { kind: "chosen"; recipient: A2aHostedRecipient } | { kind: "refused"; error: string };

export type A2aHostedRecipientDeps = {
  listConversations?: typeof listA2aHostedConversations;
  readParticipants?: typeof readSessionParticipantsWithContacts;
  resolveContact?: typeof resolveContactRef;
};

/** What the model is told when the send names no one speaker, so has no name. */
const UNNAMED_OTHER_SIDE = "the other side";

/** One speaker on one of the chat's live conversations, with how recently their entry was written. */
type Speaker = { conversation: A2aContext; participant: SessionParticipantWithContact; order: number };

function speakersOf(conversations: A2aContext[], participants: SessionParticipantWithContact[]): Speaker[] {
  const live = new Map(conversations.map((conversation) => [conversation.contextKey, conversation]));
  const speakers: Speaker[] = [];
  // The entry keeps a new or changed speaker at the end, so the index is how
  // recently each speaker's entry was written.
  participants.forEach((participant, order) => {
    const conversation = live.get(participant.id);
    if (conversation) {
      speakers.push({ conversation, participant, order });
    }
  });
  return speakers;
}

function recipientOf(speaker: Speaker): A2aHostedRecipient {
  const { participant } = speaker;
  return {
    conversation: speaker.conversation,
    ...(participant.contact?.handle ? { handle: participant.contact.handle } : {}),
    name: participant.contact?.displayName ?? participant.displayName,
    addressee: participantAuthor(participant),
  };
}

/** `c-7kq2 "Player One (acme)", c-9a01 "Betsy (max.example)"`: every handle in the chat, once. */
function listHandles(speakers: Speaker[]): string {
  const seen = new Set<string>();
  const named: string[] = [];
  for (const recipient of speakers.map(recipientOf)) {
    if (recipient.handle && !seen.has(recipient.handle)) {
      seen.add(recipient.handle);
      named.push(`${recipient.handle} ${JSON.stringify(recipient.name)}`);
    }
  }
  return named.length > 0 ? named.join(", ") : "nobody here has a handle yet; wait until they write";
}

function readParticipantsSafely(
  sessionKey: string,
  read: typeof readSessionParticipantsWithContacts,
): SessionParticipantWithContact[] {
  try {
    return read(sessionKey);
  } catch {
    return [];
  }
}

function resolveSafely(to: string, resolve: typeof resolveContactRef): string | null {
  try {
    return resolve(to);
  } catch {
    return null;
  }
}

/** The send to the chat's one conversation when no speaker was named. */
function onlyConversation(conversation: A2aContext, speakers: Speaker[]): A2aHostedRecipient {
  const [only, ...more] = speakers.filter((speaker) => speaker.conversation === conversation);
  return only && more.length === 0 ? recipientOf(only) : { conversation, name: UNNAMED_OTHER_SIDE };
}

/**
 * Pick the conversation a send from `sessionKey` goes to, and the speaker it
 * is addressed to, by the handle in `to` or, with one other side, by nothing.
 */
export function chooseA2aHostedRecipient(params: {
  sessionKey: string;
  to?: string;
  deps?: A2aHostedRecipientDeps;
}): A2aHostedRecipientChoice {
  const conversations = (params.deps?.listConversations ?? listA2aHostedConversations)(params.sessionKey);
  if (conversations.length === 0) {
    return { kind: "none" };
  }
  const to = params.to?.trim() ?? "";
  // One entry read and one point read per speaker, and only when it matters:
  // one other side and no `to` still reads it, for the name the result gives.
  const speakers = speakersOf(
    conversations,
    readParticipantsSafely(params.sessionKey, params.deps?.readParticipants ?? readSessionParticipantsWithContacts),
  );
  if (!to) {
    const [only] = conversations;
    if (conversations.length === 1 && only) {
      return { kind: "chosen", recipient: onlyConversation(only, speakers) };
    }
    return {
      kind: "refused",
      error: `This chat has more than one other side, so name who with to: ${listHandles(speakers)}.`,
    };
  }
  const resolve = params.deps?.resolveContact ?? resolveContactRef;
  const contactId = resolveSafely(to, resolve);
  // A speaker's entry may name a contact since merged into the one the handle
  // resolves to, so an entry that does not match directly is resolved too.
  const matching = contactId
    ? speakers.filter(({ participant }) => {
        const own = participant.contactId;
        return own !== undefined && (own === contactId || resolveSafely(own, resolve) === contactId);
      })
    : [];
  const chosen = matching.toSorted((a, b) => b.order - a.order)[0];
  if (!chosen) {
    return {
      kind: "refused",
      error: `Nobody in this chat is ${JSON.stringify(to)}. Name who with to: ${listHandles(speakers)}.`,
    };
  }
  return { kind: "chosen", recipient: recipientOf(chosen) };
}
