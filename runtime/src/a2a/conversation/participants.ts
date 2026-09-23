/**
 * Who a chat's conversation with another instance is with: the other side's
 * latest speaker, kept on the chat's own session entry.
 *
 * WHY IT IS KEPT. When this instance's agent sends to the other side of a
 * shared chat, the card for that send names who it went to, the way a local
 * teammate card does. The row is written by the send, long after the other
 * side spoke, so the fact has to be somewhere the send can point-read it. The
 * session entry is the chat's own authority (`sessions.db`), and the entry is a
 * JSON document, so this needed no migration.
 *
 * WRITTEN ONLY WHEN IT CHANGED. The ingress builds the author for every message
 * it delivers and hands it here; a speaker whose kind, name and picture are what
 * the entry already says costs one point read and no write. A new or changed one
 * is one point mutate under the store's lock.
 *
 * A DISPLAY FACT. It is the block the ingress built (`toTeamChatRemoteAuthor`),
 * so the peer id is the authenticated connection's and the picture is a local
 * path. Nothing reads it for authority or routing, and it is not projected into
 * any list.
 *
 * AND WHO THEY ARE IN THE DIRECTORY. `contactId` is the contact the ingress
 * found or created for the speaker (`speaker-contact.ts`), so a surface can
 * draw the name the operator gave them rather than the one they arrived with,
 * and `isAgent` is that contact's agent-or-person column. `kind` is left as the
 * presentation kind: a public-link caller stays `visitor` whatever it declared,
 * because the model's marker and the page's badge rest on it (a `visitor` is
 * never drawn as an imported agent or looked up in the roster), and the
 * declaration only files the contact.
 */

import { sessionIndexSetParticipantCountAsync } from "../../chat-catalog/session-index.js";
import { mutateSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry, SessionParticipant } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { emitSessionParticipantsChanged } from "../../sessions/participant-events.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import type { A2aContext } from "../store/types.js";
import type { A2aSpeakerContact } from "./speaker-contact.js";

type Conversation = Pick<A2aContext, "contextKey" | "localSessionKey">;

/** Test seam: the catalogue mirror's writer. */
export type ParticipantWriteDeps = {
  setParticipantCount?: (sessionKey: string, participantCount: number) => Promise<unknown>;
};

function participantFor(
  contextKey: string,
  author: TeamChatRemoteAuthor,
  contact: A2aSpeakerContact | undefined,
): SessionParticipant | null {
  // A notice is this instance's own runtime speaking about a connection, not
  // somebody on the other side, so it is never who a send goes to.
  if (author.kind === "notice") {
    return null;
  }
  return {
    id: contextKey,
    kind: author.kind,
    displayName: author.displayName,
    peerId: author.peerId,
    ...(author.avatarRef ? { avatarRef: author.avatarRef } : {}),
    ...(contact ? { contactId: contact.contactId, channelId: contact.channelId, isAgent: contact.isAgent } : {}),
  };
}

function sameSpeaker(a: SessionParticipant | undefined, b: SessionParticipant): a is SessionParticipant {
  return a !== undefined && a.kind === b.kind && a.displayName === b.displayName && a.peerId === b.peerId;
}

function sameParticipant(a: SessionParticipant | undefined, b: SessionParticipant): boolean {
  return (
    sameSpeaker(a, b) &&
    (a.avatarRef ?? "") === (b.avatarRef ?? "") &&
    a.contactId === b.contactId &&
    a.channelId === b.channelId &&
    a.isAgent === b.isAgent
  );
}

function withParticipant(entry: SessionEntry, incoming: SessionParticipant): SessionEntry | undefined {
  const current = entry.participants ?? [];
  const existing = current.find((participant) => participant.id === incoming.id);
  // A contacts store that failed this once does not take the contact off the
  // same speaker: the speaker is unchanged, so the contact is too.
  const next =
    incoming.contactId === undefined && sameSpeaker(existing, incoming) && existing.contactId !== undefined
      ? {
          ...incoming,
          contactId: existing.contactId,
          ...(existing.channelId === undefined ? {} : { channelId: existing.channelId }),
          ...(existing.isAgent === undefined ? {} : { isAgent: existing.isAgent }),
        }
      : incoming;
  if (sameParticipant(existing, next)) {
    return undefined;
  }
  return { ...entry, participants: [...current.filter((participant) => participant.id !== next.id), next] };
}

/**
 * Keep the other side's latest speaker on this conversation's chat, when it
 * changed. Answers whether it wrote.
 *
 * No entry, no write: the chat's entry is created with the chat, and a
 * participant is not a reason to create one.
 *
 * AND SAYS SO, ONCE PER WRITE. The chat's catalogue row mirrors how many other
 * sides it has (`participantCount`, from which the list row's `room` marker is
 * derived), and the chat's open pages are told to read `session.participants.get`
 * again (`session.participants.changed`). Both here, beside the one write,
 * because this is the only place participants change: nothing counts them on a
 * list call and nothing polls them. A catalogue that will not take the count
 * costs the marker until the next write, never the participant.
 */
export async function recordA2aConversationParticipant(
  conversation: Conversation,
  author: TeamChatRemoteAuthor,
  contact?: A2aSpeakerContact,
  deps?: ParticipantWriteDeps,
): Promise<boolean> {
  const next = participantFor(conversation.contextKey, author, contact);
  if (!next) {
    return false;
  }
  const loaded = loadSessionEntry(conversation.localSessionKey);
  if (!loaded.entry || !withParticipant(loaded.entry, next)) {
    return false;
  }
  // A holder, not a `let`: the compiler does not see a closure assign a local.
  const outcome: { written?: SessionParticipant[] } = {};
  // Asked again under the lock, so two messages racing cannot both write, and
  // a stale read cannot put back a speaker a later message replaced.
  await mutateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    mutate: (existing) => {
      const updated = existing ? withParticipant(existing, next) : undefined;
      outcome.written = updated?.participants;
      return updated;
    },
  });
  const written = outcome.written;
  if (written === undefined) {
    return false;
  }
  try {
    await (deps?.setParticipantCount ?? sessionIndexSetParticipantCountAsync)(loaded.canonicalKey, written.length);
  } catch {
    // The marker is a mirror; the participant is written.
  }
  emitSessionParticipantsChanged({ sessionKey: loaded.canonicalKey });
  return true;
}

/**
 * The other side's latest speaker in this conversation, as the addressee of a
 * send back to them, or undefined before they have said anything.
 */
export function readA2aConversationAddressee(conversation: Conversation): TeamChatRemoteAuthor | undefined {
  const participant = loadSessionEntry(conversation.localSessionKey).entry?.participants?.find(
    (row) => row.id === conversation.contextKey,
  );
  if (!participant) {
    return undefined;
  }
  return {
    kind: participant.kind,
    displayName: participant.displayName,
    peerId: participant.peerId,
    ...(participant.avatarRef ? { avatarRef: participant.avatarRef } : {}),
  };
}
