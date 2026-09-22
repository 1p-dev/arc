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
 */

import { mutateSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry, SessionParticipant } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import type { A2aContext } from "../store/types.js";

type Conversation = Pick<A2aContext, "contextKey" | "localSessionKey">;

function participantFor(contextKey: string, author: TeamChatRemoteAuthor): SessionParticipant | null {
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
  };
}

function sameParticipant(a: SessionParticipant | undefined, b: SessionParticipant): boolean {
  return (
    a !== undefined &&
    a.kind === b.kind &&
    a.displayName === b.displayName &&
    a.peerId === b.peerId &&
    (a.avatarRef ?? "") === (b.avatarRef ?? "")
  );
}

function withParticipant(entry: SessionEntry, next: SessionParticipant): SessionEntry | undefined {
  const current = entry.participants ?? [];
  if (
    sameParticipant(
      current.find((participant) => participant.id === next.id),
      next,
    )
  ) {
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
 */
export async function recordA2aConversationParticipant(
  conversation: Conversation,
  author: TeamChatRemoteAuthor,
): Promise<boolean> {
  const next = participantFor(conversation.contextKey, author);
  if (!next) {
    return false;
  }
  const loaded = loadSessionEntry(conversation.localSessionKey);
  if (!loaded.entry || !withParticipant(loaded.entry, next)) {
    return false;
  }
  let wrote = false;
  // Asked again under the lock, so two messages racing cannot both write, and
  // a stale read cannot put back a speaker a later message replaced.
  await mutateSessionStoreEntry({
    storePath: loaded.storePath,
    sessionKey: loaded.canonicalKey,
    mutate: (existing) => {
      const updated = existing ? withParticipant(existing, next) : undefined;
      wrote = updated !== undefined;
      return updated;
    },
  });
  return wrote;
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
