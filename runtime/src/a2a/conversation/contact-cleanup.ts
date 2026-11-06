/**
 * A contact made for a chat, and never touched, goes when the chat goes.
 *
 * `private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md` item 6: a contact
 * created automatically, with no verified channel, no name anybody gave it and
 * no tag, expires with its conversations. Everything else is kept: a contact
 * somebody renamed, tagged, verified or moved to another list is one somebody
 * decided to keep.
 *
 * WHEN. There is no retention sweep to hang this on: the open publication's
 * `retentionDays` is stored and editable but nothing enforces it yet, and a
 * conversation's row is marked deleted only when a late message finds its chat
 * gone. What does happen is the one door every chat leaves by, `sessions.delete`
 * removing the chat's runtime row (a permanent delete from Trash, or an
 * internal cleanup; moving to Trash leaves the row, so a chat can still come
 * back). That handler calls this with the entry it read before the delete,
 * because the entry is what says who the chat's speakers were.
 *
 * It first marks the chat's own conversations deleted, which is what they are
 * (`markA2aContextDeleted`: terminal, a late message is refused without
 * touching the session store). A late message would have found that out the
 * slow way; saying it now is what lets the NEXT chat's cleanup see that this
 * conversation is over.
 *
 * NO SCAN. The contacts come from the deleted entry's own participants, each is
 * one read by primary key and at most one delete by primary key. Whether it was
 * their last conversation:
 *
 *   `open-link`  keyed by its conversation: always, because the channel's
 *                address is the digest of this one conversation
 *                (`speaker-contact.ts`), so nothing else is theirs.
 *                Keyed by a declared visitor id (`v.` in the address): when
 *                no other live conversation of that visitor remains on the
 *                publication. One indexed probe
 *                (`hasOtherLiveA2aOpenVisitorConversation`), the same rule a
 *                connection gets, bounded by the visitor rather than by the
 *                link, because one link is shared by every visitor it has.
 *   `a2a`        when no other live conversation remains with that connection:
 *                one indexed probe per grant the connection holds. A chat is
 *                one of several a person or agent there may be in, and the
 *                entries only say who spoke last in each, so the connection is
 *                the honest bound: a contact is kept while anything with its
 *                connection lives.
 *
 * MERGED CONTACTS (`mergeContacts`). A merge is somebody's decision that two
 * contacts are one, so a contact anything was merged into is never untouched,
 * whatever the merged contacts were: it is kept, like one somebody renamed.
 * A merged contact itself is a tombstone that keeps its id resolving for the
 * chats that name it, and chats are exactly what reference it, by id, with no
 * index to ask; so this never deletes one (a participant naming a tombstone
 * resolves to the contact it went into, which is left alone), and nothing
 * scans for them. A tombstone goes only with the contact it points at
 * (`deleteContact`) or with its list.
 *
 * Never throws: a chat's deletion is never held up by its contacts.
 */

import type { SessionParticipant } from "../../config/sessions/types.js";
import { CONNECTIONS_LIST_ID, deleteContact, getContact } from "../../flowdown/runtime/contacts.js";
import type { Contact } from "../../flowdown/runtime/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { hasOtherLiveA2aOpenVisitorConversation } from "../open/store.js";
import { isA2aOpenDeclaredVisitorKey } from "../open/visitor-declaration.js";
import { hasLiveA2aContextOnGrant, listA2aContextsForSession, markA2aContextDeleted } from "../store/contexts.js";
import { listA2aGrants } from "../store/grants.js";
import {
  A2A_CONTACT_CHANNEL,
  autoContactDisplayName,
  OPEN_LINK_CONTACT_CHANNEL,
  parseOpenLinkContactAddress,
} from "./speaker-contact.js";

const log = createSubsystemLogger("a2a-conversation");

/** Something was merged into this contact: somebody decided it is one party. */
function isMergeTarget(contact: Contact): boolean {
  const mergedFrom = contact.metadata?.mergedFrom;
  return Array.isArray(mergedFrom) && mergedFrom.length > 0;
}

/** Filed by the platform and left exactly as filed: nobody named, tagged, verified, moved or merged it. */
export function isUntouchedAutoContact(contact: Contact): boolean {
  return (
    contact.listId === CONNECTIONS_LIST_ID &&
    !isMergeTarget(contact) &&
    contact.tags.length === 0 &&
    contact.channels.every((channel) => !channel.verified) &&
    autoContactDisplayName(contact) === contact.displayName
  );
}

function connectionOf(contact: Contact): { channel: string; peerId?: string } | null {
  const connection = contact.metadata?.connection;
  if (!connection || typeof connection !== "object" || Array.isArray(connection)) {
    return null;
  }
  const { channel, peerId } = connection as { channel?: unknown; peerId?: unknown };
  return typeof channel === "string" ? { channel, ...(typeof peerId === "string" ? { peerId } : {}) } : null;
}

/**
 * A public-link visitor keyed by a declared id, with another live conversation
 * on the publication. A visitor keyed by its conversation has none by
 * construction, so it costs no read.
 */
function hasOtherOpenLinkConversation(contact: Contact, sessionKey: string): boolean {
  const address = contact.channels.find((row) => row.channel === OPEN_LINK_CONTACT_CHANNEL)?.address;
  const parsed = address ? parseOpenLinkContactAddress(address) : null;
  if (!parsed || !isA2aOpenDeclaredVisitorKey(parsed.key)) {
    return false;
  }
  return hasOtherLiveA2aOpenVisitorConversation({
    publicationId: parsed.publicationId,
    visitorKey: parsed.key,
    excludingSessionKey: sessionKey,
  });
}

/** Nothing else with this contact's connection is alive, so this was their last conversation. */
function wasLastConversation(contact: Contact, sessionKey: string): boolean {
  const connection = connectionOf(contact);
  if (connection?.channel === OPEN_LINK_CONTACT_CHANNEL) {
    return !hasOtherOpenLinkConversation(contact, sessionKey);
  }
  if (connection?.channel !== A2A_CONTACT_CHANNEL || !connection.peerId) {
    return false;
  }
  return !listA2aGrants({ granteePeerId: connection.peerId }).some((grant) =>
    hasLiveA2aContextOnGrant(grant.grantId, sessionKey),
  );
}

/**
 * A chat has just been deleted: end its conversations, and delete its
 * untouched automatic contacts when it was their last conversation. Answers
 * the contact ids deleted.
 */
export async function releaseA2aConversationContacts(params: {
  sessionKey: string;
  participants: readonly SessionParticipant[] | undefined;
}): Promise<string[]> {
  const contactIds = new Set(
    (params.participants ?? []).flatMap((participant) => (participant.contactId ? [participant.contactId] : [])),
  );
  if (contactIds.size === 0) {
    return [];
  }
  try {
    for (const row of listA2aContextsForSession(params.sessionKey)) {
      await markA2aContextDeleted(row.contextKey);
    }
  } catch (error) {
    log.warn(
      `evt=a2a_contact_cleanup_failed stage=conversations` +
        ` error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    // Without the conversations marked, a live row of this chat's would keep
    // its contacts; that is the safe side, so carry on.
  }
  const deleted: string[] = [];
  for (const contactId of contactIds) {
    try {
      const contact = getContact(contactId);
      // `contact.id` differs when the participant names a merged contact: the
      // read answered the contact it went into, and a tombstone is kept.
      if (
        contact?.id === contactId &&
        isUntouchedAutoContact(contact) &&
        wasLastConversation(contact, params.sessionKey)
      ) {
        if (deleteContact(contactId)) {
          deleted.push(contactId);
        }
      }
    } catch (error) {
      log.warn(
        `evt=a2a_contact_cleanup_failed contact=${contactId}` +
          ` error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }
  return deleted;
}
