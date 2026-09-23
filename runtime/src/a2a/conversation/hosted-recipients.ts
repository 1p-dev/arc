/**
 * Whom a send from a chat another instance started goes to.
 *
 * A TEAM ROOM (operator, 2026-09-23): such a chat may hold several
 * conversations, one per party that joined it, and the agent hosting it decides
 * whom each send is for. The model names a remote party by ONE id, the contact
 * handle its tags show (`c-7kq2`,
 * `planning/a2a-agent-sharing/contacts-for-remote-parties.md` item 11), and
 * never by a session key, a context key or a peer id.
 *
 * THE CHAIN, each link owned elsewhere: the handle names a contact
 * (`resolveContactRef`, the one resolver); the chat's session entry says which
 * conversation that contact speaks in (`participants`, one row per
 * conversation, `id` = its key, `participants.ts`); and that conversation is
 * one of the chat's live ones (`listA2aHostedConversations`). The send then
 * goes through that conversation alone: its row, its poke, its undelivered
 * line (`agents/team-chat/hosted-peer-send.ts`).
 *
 * ONE OTHER SIDE AND NO `to` IS TODAY'S SEND, unchanged. Several and no `to`,
 * or a `to` naming nobody here, is refused with the handles the agent can use,
 * because a guess would put words meant for one party in front of another.
 *
 * A MERGED CONTACT (`mergeContacts`) is the contact it went into: `to` naming
 * either one reaches a conversation whose row still holds the merged id.
 *
 * A participant row keeps a conversation's LATEST speaker, so a party that has
 * not spoken since somebody else on the same connection did is reached through
 * the other's handle. Two conversations with the same contact (one party
 * joined twice) go to the one they spoke in last.
 */

import { resolveContactRef } from "../../flowdown/runtime/contacts.js";
import type { A2aContext } from "../store/types.js";
import { listA2aHostedConversations } from "./admission.js";
import { readSessionParticipantsWithContacts, type SessionParticipantWithContact } from "./speaker-label.js";

/** One party a send can go to, as the model may be told of them: never an internal id. */
export type A2aHostedRecipient = {
  conversation: A2aContext;
  /** Their contact's handle, when the directory has them. */
  handle?: string;
  /** Their contact's current name, else the name they arrived with. */
  name: string;
};

export type A2aHostedRecipientChoice =
  /** No live conversation another instance started in this chat. */
  { kind: "none" } | { kind: "chosen"; recipient: A2aHostedRecipient } | { kind: "refused"; error: string };

export type A2aHostedRecipientDeps = {
  listConversations?: typeof listA2aHostedConversations;
  readParticipants?: typeof readSessionParticipantsWithContacts;
  resolveContact?: typeof resolveContactRef;
};

/** What the model is told when the other side has not spoken yet, so has no name. */
const UNNAMED_OTHER_SIDE = "the other side";

function recipientsOf(
  conversations: A2aContext[],
  participants: SessionParticipantWithContact[],
): Array<A2aHostedRecipient & { contactId?: string; order: number }> {
  return conversations.map((conversation) => {
    // The entry keeps a changed speaker at the end, so the index is how
    // recently each conversation's speaker last changed.
    const order = participants.findIndex((row) => row.id === conversation.contextKey);
    const participant = order >= 0 ? participants[order] : undefined;
    return {
      conversation,
      ...(participant?.contact?.handle ? { handle: participant.contact.handle } : {}),
      ...(participant?.contactId ? { contactId: participant.contactId } : {}),
      name: participant?.contact?.displayName ?? participant?.displayName ?? UNNAMED_OTHER_SIDE,
      order,
    };
  });
}

/** `c-7kq2 "Easy (acme)", c-9a01 "Betsy (max.example)"`: every handle in the chat, once. */
function listHandles(recipients: A2aHostedRecipient[]): string {
  const seen = new Set<string>();
  const named: string[] = [];
  for (const recipient of recipients) {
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

/**
 * Pick the conversation a send from `sessionKey` goes to, by the handle in
 * `to` or, with one other side, by nothing.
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
  // One entry read and one point read per party, and only when it matters:
  // one other side and no `to` still reads it, for the name the result gives.
  const recipients = recipientsOf(
    conversations,
    readParticipantsSafely(params.sessionKey, params.deps?.readParticipants ?? readSessionParticipantsWithContacts),
  );
  if (!to) {
    const [only] = recipients;
    if (recipients.length === 1 && only) {
      return { kind: "chosen", recipient: withoutInternals(only) };
    }
    return {
      kind: "refused",
      error: `This chat has more than one other side, so name who with to: ${listHandles(recipients)}.`,
    };
  }
  const resolve = params.deps?.resolveContact ?? resolveContactRef;
  const contactId = resolveSafely(to, resolve);
  // A participant row keeps the contact id it was filed with, and a merge
  // never rewrites it: a row naming a contact since merged into another is
  // that contact, so its id is resolved too (only when it is not already the
  // one `to` names, and one point read when it is asked).
  const matching = contactId
    ? recipients.filter(
        (recipient) =>
          recipient.contactId !== undefined &&
          (recipient.contactId === contactId || resolveSafely(recipient.contactId, resolve) === contactId),
      )
    : [];
  const chosen = matching.toSorted((a, b) => b.order - a.order)[0];
  if (!chosen) {
    return {
      kind: "refused",
      error: `Nobody in this chat is ${JSON.stringify(to)}. Name who with to: ${listHandles(recipients)}.`,
    };
  }
  return { kind: "chosen", recipient: withoutInternals(chosen) };
}

function withoutInternals(recipient: A2aHostedRecipient & { contactId?: string; order: number }): A2aHostedRecipient {
  return {
    conversation: recipient.conversation,
    ...(recipient.handle ? { handle: recipient.handle } : {}),
    name: recipient.name,
  };
}
