/**
 * Who speaks on the other side of a chat's conversations with another
 * instance: one entry per SPEAKER per conversation, kept on the chat's own
 * session entry.
 *
 * WHY IT IS KEPT. The model's tag for each message names the speaker's contact
 * (handle, current name, ✓), the chat page draws their name and face the same
 * way, and a send to the other side names who it went to. All three are drawn
 * long after the speaker spoke, so the fact has to be somewhere a reader can
 * point-read it. The session entry is the chat's own authority (`sessions.db`),
 * and the entry is a JSON document, so this needed no migration.
 *
 * PER SPEAKER, NOT PER CONVERSATION. A conversation can carry more than one
 * voice from the other side: their operator typing, their agent sending into
 * the same conversation. One entry per conversation was overwritten by whoever
 * spoke last, and every earlier speaker's messages lost their contact. So an
 * entry is keyed by (`id`, the conversation's context key; the speaker), and
 * the speaker is:
 *
 *   1. their contact (`contactId`) when the directory answered: one party is
 *      one entry however they arrive;
 *   2. else the stable key the contact lookup files them under
 *      (`speaker`, from `a2aParticipantSpeakerKey`): a digest of the subject id
 *      their instance sent, or of a public-link caller's visitor id;
 *   3. else their kind and name, which is also what an entry written before
 *      this change is read as (below).
 *
 * An incoming speaker is the SAME as a stored entry of its conversation when
 * any of those agree. A same speaker whose directory lookup failed this time
 * keeps the contact already on their entry.
 *
 * WRITTEN ONLY WHEN IT CHANGED. The ingress builds the author for every message
 * it delivers and hands it here; a speaker whose entry already says everything
 * costs one point read and no write. A new or changed one is one point mutate
 * under the store's lock, which puts their entry last. No transcript is read.
 *
 * BOUNDED. At most `MAX_A2A_SPEAKERS_PER_CONVERSATION` entries per
 * conversation. The entry order is the order of writes, so when a new speaker
 * would pass the cap, the conversation's entry written longest ago goes. A
 * speaker still talking whose entry was evicted is written back on their next
 * message, as any new speaker is: one write, evicting the next oldest. Nothing
 * else is ever lost, because the entry is a display fact.
 *
 * OLD ENTRIES STAY VALID. An entry written when there was one per conversation
 * has no `speaker`; it reads as the speaker its kind and name say
 * (`participantSpeakerKey`), carries its contact as before, and is replaced by
 * the same speaker's next message, which gives it a key. Nothing is rewritten
 * in bulk.
 *
 * A DISPLAY FACT. It is the block the ingress built (`toTeamChatRemoteAuthor`),
 * so the peer id is the authenticated connection's and the picture is a local
 * path. Nothing reads it for authority, and it is not projected into any list.
 * A send by handle reads it only to find the conversation the handle's speaker
 * is in (`hosted-recipients.ts`), and that conversation's own live row is what
 * the send then goes through.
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

import { createHash } from "node:crypto";
import { sessionIndexSetParticipantCountAsync } from "../../chat-catalog/session-index.js";
import { mutateSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry, SessionParticipant } from "../../config/sessions/types.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { emitSessionParticipantsChanged } from "../../sessions/participant-events.js";
import { isMcpHarnessPeerId } from "../../sessions/remote-author.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import type { A2aContext } from "../store/types.js";
import type { A2aSpeaker, A2aSpeakerContact } from "./speaker-contact.js";

type Conversation = Pick<A2aContext, "contextKey" | "localSessionKey">;

/** How many speakers one conversation keeps; the entry written longest ago goes first. */
export const MAX_A2A_SPEAKERS_PER_CONVERSATION = 20;

/** The speaker's stable key, and the test seam for the catalogue mirror's writer. */
export type ParticipantWriteOptions = {
  /**
   * The key the contact lookup files the speaker under
   * (`a2aParticipantSpeakerKey`). Absent: their kind and name.
   */
  speakerKey?: string;
  setParticipantCount?: (sessionKey: string, participantCount: number) => Promise<unknown>;
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * The stable key of an arriving speaker within their conversation, from what
 * the contact lookup keys them by: the subject id their instance sent, or the
 * visitor id of a public-link caller, each digested so no sender id is kept on
 * the entry. Undefined when there is neither (an older peer): the entry is then
 * keyed by kind and name.
 */
export function a2aParticipantSpeakerKey(speaker: A2aSpeaker | undefined): string | undefined {
  if (!speaker) {
    return undefined;
  }
  if (speaker.channel === "open-link") {
    return `v:${digest(speaker.visitorId)}`;
  }
  return speaker.subjectId ? `s:${digest(speaker.subjectId)}` : undefined;
}

/** The kind-and-name key: the last rung, and what an entry from before speaker keys reads as. */
function nameKey(participant: Pick<SessionParticipant, "kind" | "displayName">): string {
  return `n:${participant.kind}:${participant.displayName}`;
}

/** An entry's speaker key, for an entry written before there was one too. */
export function participantSpeakerKey(participant: SessionParticipant): string {
  return participant.speaker ?? nameKey(participant);
}

function participantFor(
  contextKey: string,
  author: TeamChatRemoteAuthor,
  contact: A2aSpeakerContact | undefined,
  speakerKey: string | undefined,
): SessionParticipant | null {
  // A notice is this instance's own runtime speaking about a connection, not
  // somebody on the other side, so it is never who a send goes to.
  if (author.kind === "notice") {
    return null;
  }
  return {
    id: contextKey,
    speaker: speakerKey ?? nameKey({ kind: author.kind, displayName: author.displayName }),
    kind: author.kind,
    displayName: author.displayName,
    peerId: author.peerId,
    ...(author.avatarRef ? { avatarRef: author.avatarRef } : {}),
    ...(contact ? { contactId: contact.contactId, channelId: contact.channelId, isAgent: contact.isAgent } : {}),
  };
}

/** The stored entry is the arriving speaker: same conversation, and any rung of the key agrees. */
function isSameSpeaker(existing: SessionParticipant, incoming: SessionParticipant): boolean {
  if (existing.id !== incoming.id) {
    return false;
  }
  if (existing.contactId !== undefined && existing.contactId === incoming.contactId) {
    return true;
  }
  if (participantSpeakerKey(existing) === incoming.speaker) {
    return true;
  }
  // An entry from before speaker keys was keyed by kind and name alone.
  return existing.speaker === undefined && nameKey(existing) === nameKey(incoming);
}

function sameParticipant(a: SessionParticipant, b: SessionParticipant): boolean {
  return (
    a.speaker === b.speaker &&
    a.kind === b.kind &&
    a.displayName === b.displayName &&
    a.peerId === b.peerId &&
    (a.avatarRef ?? "") === (b.avatarRef ?? "") &&
    a.contactId === b.contactId &&
    a.channelId === b.channelId &&
    a.isAgent === b.isAgent
  );
}

/** Drop the conversation's entries written longest ago until it is within the cap. */
function withinCap(participants: SessionParticipant[], contextKey: string): SessionParticipant[] {
  let excess =
    participants.filter((participant) => participant.id === contextKey).length - MAX_A2A_SPEAKERS_PER_CONVERSATION;
  if (excess <= 0) {
    return participants;
  }
  return participants.filter((participant) => {
    if (excess > 0 && participant.id === contextKey) {
      excess -= 1;
      return false;
    }
    return true;
  });
}

function withParticipant(entry: SessionEntry, incoming: SessionParticipant): SessionEntry | undefined {
  const current = entry.participants ?? [];
  const matches = current.filter((participant) => isSameSpeaker(participant, incoming));
  // A contacts store that failed this once does not take the contact off the
  // same speaker: the speaker is unchanged, so the contact is too.
  const held = matches.findLast((participant) => participant.contactId !== undefined);
  const next: SessionParticipant =
    incoming.contactId === undefined && held
      ? {
          ...incoming,
          contactId: held.contactId,
          ...(held.channelId === undefined ? {} : { channelId: held.channelId }),
          ...(held.isAgent === undefined ? {} : { isAgent: held.isAgent }),
        }
      : incoming;
  const [only] = matches;
  if (matches.length === 1 && only && sameParticipant(only, next)) {
    return undefined;
  }
  const others = current.filter((participant) => !matches.includes(participant));
  return { ...entry, participants: withinCap([...others, next], next.id) };
}

/**
 * How many other sides a chat has: its conversations with another instance or
 * a public link, whoever and however many spoke in each.
 *
 * A CODING HARNESS IS NOT ONE. It is kept as a participant so its face, name
 * and contact tag resolve in the chat it spoke in, but it is the operator's
 * own tool on their own machine and reads the whole chat (`chat_read`), so a
 * chat it wrote in is not shared with anybody. This count is what the chat
 * list's `room` marker is derived from, so it stays driven by connections
 * alone.
 */
export function countA2aOtherSides(participants: readonly SessionParticipant[]): number {
  return new Set(
    participants.filter((participant) => !isMcpHarnessPeerId(participant.peerId)).map((participant) => participant.id),
  ).size;
}

/**
 * Keep this speaker of the conversation on its chat, when they are new or
 * changed. Answers whether it wrote. The A2A ingress's half: it builds the
 * participant from the author it delivered and the contact it found, then
 * writes it through `recordSessionParticipant`.
 */
export async function recordA2aConversationParticipant(
  conversation: Conversation,
  author: TeamChatRemoteAuthor,
  contact?: A2aSpeakerContact,
  options?: ParticipantWriteOptions,
): Promise<boolean> {
  const next = participantFor(conversation.contextKey, author, contact, options?.speakerKey);
  if (!next) {
    return false;
  }
  return await recordSessionParticipant(conversation.localSessionKey, next, options);
}

/**
 * Keep one participant on a chat's entry, when they are new or changed.
 * Answers whether it wrote.
 *
 * ANY CHAT, ANY SPEAKER WHO IS NOT THE OPERATOR. The A2A ingress writes a
 * connected instance's speakers here, and `chat.send` writes a coding harness
 * that spoke into an operator's chat (private-repo/1p/plans/easy-mcp/PLAN.md), so the
 * contact tag resolves wherever the speaker spoke
 * (`speaker-label.ts`). The participant's `id` is its conversation: an A2A
 * context key, or a harness's own peer id. A harness never makes the chat a
 * shared one (`countA2aOtherSides`).
 *
 * No entry, no write: the chat's entry is created with the chat, and a
 * participant is not a reason to create one.
 *
 * AND SAYS SO, ONCE PER WRITE. The chat's catalogue row mirrors how many OTHER
 * SIDES it has (`participantCount`, from which the list row's `room` marker is
 * derived: `shared` for one, `team` for two or more). That is the number of its
 * conversations with a speaker, not the number of speakers: one party whose
 * operator and agent both speak is still one other side, and a chat is a team
 * room only when a second party joined (`countA2aOtherSides`). The chat's open
 * pages are told to read `session.participants.get` again
 * (`session.participants.changed`). Both here, beside the one write, because
 * this is the only place participants change: nothing counts them on a list
 * call and nothing polls them. A catalogue that will not take the count costs
 * the marker until the next write, never the participant.
 */
export async function recordSessionParticipant(
  sessionKey: string,
  next: SessionParticipant,
  options?: Pick<ParticipantWriteOptions, "setParticipantCount">,
): Promise<boolean> {
  const loaded = loadSessionEntry(sessionKey);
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
    await (options?.setParticipantCount ?? sessionIndexSetParticipantCountAsync)(
      loaded.canonicalKey,
      countA2aOtherSides(written),
    );
  } catch {
    // The marker is a mirror; the participant is written.
  }
  emitSessionParticipantsChanged({ sessionKey: loaded.canonicalKey });
  return true;
}

/** A speaker's entry as the author block a send's row names its addressee by, with the contact the entry names. */
export function participantAuthor(participant: SessionParticipant): TeamChatRemoteAuthor {
  return {
    kind: participant.kind,
    displayName: participant.displayName,
    peerId: participant.peerId,
    ...(participant.avatarRef ? { avatarRef: participant.avatarRef } : {}),
    ...(participant.contactId ? { contactId: participant.contactId } : {}),
  };
}
