/**
 * Who a remote speaker in a chat is in this instance's directory, for the
 * model's tag and for any surface that draws the chat's participants.
 *
 * `private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md` item 10: each
 * message's tag carries the contact's CURRENT name, agent or person, whether the
 * channel they spoke on is verified, and the contact's handle
 * (`sessions/remote-author.ts` `buildRemoteAuthorModelMarker`). The name lives
 * on the contact, so a rename there reaches every chat; the chat's session
 * entry says which contact each speaker is (`participants.ts`).
 *
 * ONCE PER TURN, NEVER PER MESSAGE, NEVER A SCAN. A resolver reads the chat's
 * participants from its session entry once, the first time it is asked, and
 * each speaker's contact once by primary key, and remembers both for as long
 * as it lives. A run makes one for itself (`pi-embedded-runner/run/attempt.ts`),
 * so every provider request of the turn shows the same tags, and the next turn
 * makes a new one and sees a rename made in between.
 *
 * A MESSAGE IS MATCHED TO ITS OWN SPEAKER by the contact its row names, when
 * it names one: the ingress writes the speaker's contact onto the row's author
 * block (`contactId`), and a participant entry of that contact on the same
 * connection is its speaker, whatever anybody else on the connection is called.
 * A row from before that, or one whose contact the chat has no entry for, is
 * matched as it always was: by the author block it was stored with (kind, name,
 * connection), against the participant entries that say which contact each
 * speaker is. The entry keeps every speaker of every
 * conversation (`participants.ts`), so an earlier speaker in a conversation
 * somebody else has since spoken in keeps their handle and ✓. When the row
 * names the conversation it went to (the agent's own send, below), only that
 * conversation's entries count. Two entries that match one author block and
 * name DIFFERENT contacts (two people on one connection who arrived with the
 * same kind and name) are not guessed between: the tag falls back to the
 * stored name with no handle, as it does for a row written before contacts.
 * Never wrong, only plainer.
 *
 * Never throws: a directory or store that cannot answer is the fallback tag.
 */

import type { SessionParticipant } from "../../config/sessions/types.js";
import { readContactModelLabel } from "../../flowdown/runtime/contacts.js";
import { isMcpOwnerDelegationLive } from "../../gateway/mcp-owner-delegation.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import {
  isMcpHarnessPeerId,
  type RemoteSpeakerContact,
  type TeamChatRemoteAuthor,
} from "../../sessions/remote-author.js";
import { a2aConversationRef } from "./hosted-session-key.js";

/**
 * Who one remote author is in the directory, or undefined for the fallback tag.
 *
 * `conversationRef` narrows the match to one conversation's participant
 * (`a2aConversationRef` of its context key), for a row that says which
 * conversation it belongs to: the agent's own send in a room carries its
 * addressee and the conversation it went to (`toConversation`), and both must
 * agree before the tag names a handle.
 */
export type RemoteSpeakerResolver = (
  author: TeamChatRemoteAuthor,
  conversationRef?: string,
) => RemoteSpeakerContact | undefined;

function speaks(participant: SessionParticipant, author: TeamChatRemoteAuthor): boolean {
  return (
    participant.kind === author.kind &&
    participant.displayName === author.displayName &&
    participant.peerId === author.peerId
  );
}

function readParticipants(sessionKey: string): SessionParticipant[] {
  return loadSessionEntry(sessionKey).entry?.participants ?? [];
}

/**
 * One participant's contact, by primary key, or undefined.
 *
 * A HARNESS ALSO SAYS WHETHER IT ACTS FOR THE OPERATOR, read from its key as
 * of this turn (`gateway/mcp-owner-delegation.ts`), so the tag says `acting
 * for the operator` exactly when the `agent` method made the turn an owner
 * turn, and stops saying it from the turn after a revoke.
 */
function readSpeakerContact(participant: SessionParticipant): RemoteSpeakerContact | undefined {
  if (!participant.contactId) {
    return undefined;
  }
  const label = readContactModelLabel(participant.contactId, participant.channelId);
  if (!label) {
    return undefined;
  }
  return isMcpHarnessPeerId(participant.peerId)
    ? { ...label, actingForOperator: isMcpOwnerDelegationLive(participant.peerId) }
    : label;
}

/**
 * A resolver for one chat, reading lazily and remembering what it read.
 * Without a session key it answers undefined for everybody.
 */
export function createRemoteSpeakerResolver(sessionKey: string | undefined): RemoteSpeakerResolver {
  let participants: SessionParticipant[] | undefined;
  const contacts = new Map<string, RemoteSpeakerContact | undefined>();
  return (author, conversationRef) => {
    if (!sessionKey || author.kind === "notice") {
      return undefined;
    }
    try {
      participants ??= readParticipants(sessionKey);
      const byContact = author.contactId
        ? participants.filter(
            (row) =>
              row.contactId === author.contactId &&
              row.peerId === author.peerId &&
              (conversationRef === undefined || a2aConversationRef(row.id) === conversationRef),
          )
        : [];
      const matching =
        byContact.length > 0
          ? byContact
          : participants.filter(
              (row) =>
                row.contactId !== undefined &&
                speaks(row, author) &&
                (conversationRef === undefined || a2aConversationRef(row.id) === conversationRef),
            );
      const participant = matching[0];
      if (!participant?.contactId || matching.some((row) => row.contactId !== participant.contactId)) {
        return undefined;
      }
      const key = `${participant.contactId}/${participant.channelId ?? ""}/${participant.peerId}`;
      if (!contacts.has(key)) {
        contacts.set(key, readSpeakerContact(participant));
      }
      return contacts.get(key);
    } catch {
      participants ??= [];
      return undefined;
    }
  };
}

/** A chat's participant with who they are in the directory, drawn at read time. */
export type SessionParticipantWithContact = SessionParticipant & { contact?: RemoteSpeakerContact };

/**
 * A chat's participants, each with its contact's current handle, name,
 * agent-or-person and trust bit. One entry read and one point read per
 * participant with a contact; a participant whose contact is gone or was never
 * found comes back without one.
 */
export function readSessionParticipantsWithContacts(sessionKey: string): SessionParticipantWithContact[] {
  return readParticipants(sessionKey).map((participant) => {
    let contact: RemoteSpeakerContact | undefined;
    try {
      contact = readSpeakerContact(participant);
    } catch {
      contact = undefined;
    }
    return contact ? { ...participant, contact } : participant;
  });
}
