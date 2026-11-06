/**
 * Everybody who talks to an agent here is a contact, found or made at ingress.
 *
 * `private-repo/1p/plans/a2a-agent-sharing/sections/11-contacts.md` decided it: a
 * remote party is a row in the contacts directory, keyed by a channel whose
 * address is the stable id the speaker arrived with, created the first time
 * they speak. This module turns one arriving speaker into that address and
 * that row. The ingress calls it once per delivered message.
 *
 * TWO CHANNELS.
 *
 *   `a2a`        a person or an agent on a connected instance. The address is
 *                `<installation key id>/<subjectId>`: the key that signed the
 *                request, and the sender's opaque id for the speaker
 *                (`../subject-id.ts`). A peer can only name speakers under its
 *                own key, so it cannot claim somebody else's contact. An older
 *                peer sends no subject id, and the speaker is keyed
 *                `<key id>/~<kind>.<name digest>` instead: stable while the
 *                name is, never verified, and re-keyed onto the real address
 *                the first time the same speaker arrives with a subject id
 *                (`ensureChannelContact` `rekeyFrom`). The `~` cannot occur in
 *                a subject id, so the two can never collide and the address
 *                itself says which it is.
 *   `open-link`  a caller on a public link. The address is
 *                `<publicationId>/v.<digest>` when the conversation began
 *                with a declared visitor id (`../open/visitor-declaration.ts`:
 *                a keyed digest, never the id), so a returning visitor is one
 *                contact across conversations and two publications never
 *                share one. Without a declaration it is
 *                `<publicationId>/<visitor id>`, where the visitor id is the
 *                stored digest of the conversation id this instance issued
 *                (`../open/visitor-ids.ts`): one contact per conversation.
 *                Which of the two is in the contact's metadata (`visitorKey`),
 *                and the `v.` in the address says it too.
 *
 * ONE TRUST BIT. An `a2a` channel is created verified, by the platform, only
 * when it carries a real subject id AND arrived on a request this instance
 * checked the signature of. A reply read back on a request we made is not
 * signed by the peer's key, so it creates an unverified channel, which a later
 * signed message upgrades. The fallback key and every `open-link` channel are
 * unverified: a name is a claim, and a public caller's declaration is theirs.
 *
 * AGENT OR PERSON is a column (`contacts.isAgent`), set once when the contact
 * is created: from the wire author's kind on a connection, from the caller's
 * own declaration on a public link (a person when it declares nothing). `kind`
 * stays the relationship, and a party created here is `external`.
 *
 * A PICTURE, when the speaker's author carries one: the local copy the ingress
 * already made of an agent's face (`profile/peer-picture.ts` on a connection we
 * host; the imported agent's stored picture on one we imported). Filed with a
 * new contact in the same insert, and on a known one only when it differs from
 * the stored picture: the one read already returns it, so an unchanged face
 * costs nothing and a changed one is one point write (`setContactAvatarRef`).
 * No author picture never clears one, and a picture the operator uploaded on
 * the Contacts page is never replaced.
 *
 * WHEN THEY WERE LAST HEARD FROM (`contacts.lastSeenAt`): set in the insert
 * that files somebody new, and for anybody else at most once a minute, decided
 * from the same one read (`touchContactLastSeen`), off the message's path.
 *
 * NEVER IN THE WAY OF A MESSAGE. One indexed read per message, one write only
 * for somebody new, a changed picture, or a last-seen time over a minute old.
 * Any failure is one log line and an undefined answer; the
 * message is delivered regardless, because the directory is a record of who
 * spoke and never a condition of being heard.
 */

import { createHash } from "node:crypto";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import {
  type ChannelContactRef,
  ensureChannelContact,
  findChannelContactRef,
  PLATFORM_VERIFIER,
  setContactAvatarRef,
  touchContactLastSeen,
} from "../../flowdown/runtime/contacts.js";
import type { Contact, ContactKind } from "../../flowdown/runtime/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { UNNAMED_REMOTE_HUMAN_DISPLAY_NAME } from "../../sessions/remote-author.js";
import { a2aGranteeLabel } from "../open/types.js";
import { A2A_OPEN_DECLARED_VISITOR_KEY_MARK, isA2aOpenDeclaredVisitorKey } from "../open/visitor-declaration.js";
import { getA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant } from "../store/types.js";

const log = createSubsystemLogger("a2a-conversation");

/** The channel a person or agent on a connected instance is reached by. */
export const A2A_CONTACT_CHANNEL = "a2a";

/** The channel a caller on a public link is reached by. */
export const OPEN_LINK_CONTACT_CHANNEL = "open-link";

/** The relationship a party created on first contact starts with. */
const REMOTE_PARTY_CONTACT_KIND: ContactKind = "external";

/** What a public-link caller is called until somebody renames them. */
const OPEN_LINK_CONTACT_NAME = "Visitor";

/** Marks a fallback key; outside the subject id alphabet by construction. */
const FALLBACK_KEY_MARK = "~";

export type A2aSpeaker =
  | {
      channel: typeof A2A_CONTACT_CHANNEL;
      /** This instance's id for the connection, from the authenticated grant. */
      peerId: string;
      grant: A2aGrant;
      kind: "human" | "agent";
      /** The name as this instance shows it, after the degrade rule. */
      claimedName: string;
      /** From the envelope, already bounded by the wire reader. */
      subjectId?: string;
      /** The message arrived on a request whose signature this instance checked. */
      signedRequest: boolean;
      /** The local copy of their picture, as the author block carries it (a bare `/__avatars__/` path). */
      avatarRef?: string;
    }
  | {
      channel: typeof OPEN_LINK_CONTACT_CHANNEL;
      grant: A2aGrant;
      /** The stored digest of the conversation id this instance issued. */
      visitorId: string;
      /**
       * The conversation's bound key for a declared visitor id, `v.<digest>`
       * (`../open/visitor-declaration.ts`). Keys the contact in place of the
       * conversation when present.
       */
      visitorKey?: string;
      /** What the caller declared itself (`../open/caller-declaration.ts`). Undeclared is a person. */
      declared?: "agent" | "person";
    };

/** The contact a speaker resolved to, for the chat's participant row. */
export type A2aSpeakerContact = { contactId: string; channelId: string; isAgent: boolean };

/** The address of a speaker on a connected instance who sent a subject id. */
export function a2aSubjectContactAddress(peerKeyId: string, subjectId: string): string {
  return `${peerKeyId}/${subjectId}`;
}

/**
 * The address of a speaker whose instance sent no subject id.
 *
 * The name is digested so the address stays in one alphabet and one length
 * whatever the name contains; the kind is in it so a person and an agent who
 * share a name stay two contacts.
 */
export function a2aFallbackContactAddress(peerKeyId: string, kind: "human" | "agent", claimedName: string): string {
  const digest = createHash("sha256").update(claimedName.trim()).digest("hex").slice(0, 32);
  return `${peerKeyId}/${FALLBACK_KEY_MARK}${kind}.${digest}`;
}

/** Is this `a2a` address a fallback key, waiting to be re-keyed? */
export function isA2aFallbackContactAddress(address: string): boolean {
  return address.slice(address.indexOf("/") + 1).startsWith(FALLBACK_KEY_MARK);
}

/**
 * The address of a caller on a public link: its conversation's digest, or the
 * `v.` key of the visitor id it declared.
 */
export function openLinkContactAddress(publicationId: string, key: string): string {
  return `${publicationId}/${key}`;
}

/**
 * What a speaker on a connection is called when first filed: the claimed name
 * and the connection, "Player One (player-one.example)" (operator, 2026-09-23). A person
 * who gave no name is the other side's "Operator" here, not "Remote Operator":
 * the connection in brackets already says they are remote.
 */
function a2aAutoContactName(claimedName: string, connection: string): string {
  const name = claimedName === UNNAMED_REMOTE_HUMAN_DISPLAY_NAME ? "Operator" : claimedName;
  return `${name} (${connection})`;
}

/**
 * What a public-link caller is called when first filed. A short, stable suffix
 * so two visitors are two names in a list; the first hex of a digest is what
 * the logs already call a conversation by (`open/visitor-ids.ts`), so it
 * reveals nothing the journal does not. For a declared visitor id it is the
 * start of the keyed digest, which reveals nothing either.
 *
 * Takes the address's key, either kind, so the cleanup can work the name out
 * again from the address alone.
 */
function openLinkAutoContactName(key: string): string {
  const digest = isA2aOpenDeclaredVisitorKey(key) ? key.slice(A2A_OPEN_DECLARED_VISITOR_KEY_MARK.length) : key;
  return `${OPEN_LINK_CONTACT_NAME} ${digest.slice(0, 6)}`;
}

/** The publication and the key in an `open-link` address. */
export function parseOpenLinkContactAddress(address: string): { publicationId: string; key: string } | null {
  const slash = address.indexOf("/");
  return slash > 0 && slash < address.length - 1
    ? { publicationId: address.slice(0, slash), key: address.slice(slash + 1) }
    : null;
}

/**
 * The name this module gave a contact it created, worked out again from what
 * it filed with it (the claimed name and the connection's name in its
 * metadata, or the visitor id in its channel address). Null for a contact this
 * module did not create. The cleanup compares it with the contact's current
 * name to tell a contact nobody renamed.
 */
export function autoContactDisplayName(contact: Contact): string | null {
  const metadata = contact.metadata;
  const connection = metadata?.connection;
  if (!connection || typeof connection !== "object" || Array.isArray(connection)) {
    return null;
  }
  const { channel, name } = connection as { channel?: unknown; name?: unknown };
  if (channel === A2A_CONTACT_CHANNEL) {
    const claimed = metadata?.claimedName;
    return typeof claimed === "string" && typeof name === "string" ? a2aAutoContactName(claimed, name) : null;
  }
  if (channel === OPEN_LINK_CONTACT_CHANNEL) {
    const address = contact.channels.find((row) => row.channel === OPEN_LINK_CONTACT_CHANNEL)?.address;
    const parsed = address ? parseOpenLinkContactAddress(address) : null;
    return parsed ? openLinkAutoContactName(parsed.key) : null;
  }
  return null;
}

/**
 * What this instance calls the connection, for a new contact's name.
 *
 * The same answer every operator surface gives (`open/types.ts`
 * `a2aGranteeLabel`): our person's label for the peer, else the host it is
 * reached at, else its key. On a connection we host that is the address it
 * asked to be called back at; on one we imported, the host of the agent's
 * endpoint.
 */
function connectionName(grant: A2aGrant, peer: { peerId: string; label?: string; keyId: string }): string {
  const origin =
    grant.direction === A2A_INCOMING_GRANT_DIRECTION
      ? grant.returnOrigin
      : getA2aPublishedAgent(grant.publicationId)?.cardUrl;
  return a2aGranteeLabel(peer.peerId, peer, origin);
}

/**
 * The speaker's picture onto their contact, when it differs from the stored
 * one. Compared against what the one read returned, so an unchanged picture
 * writes nothing; no picture on the author leaves the stored one alone, and
 * neither does a picture the operator chose (`avatarSource: "operator"`),
 * which costs no write either (`setContactAvatarRef` refuses it again under
 * the lock).
 */
async function fileChangedPicture(ref: ChannelContactRef, avatarRef: string | undefined): Promise<void> {
  if (avatarRef && avatarRef !== ref.avatarRef && ref.avatarSource !== "operator") {
    await setContactAvatarRef(ref.contactId, avatarRef);
  }
}

function toSpeakerContact(ref: ChannelContactRef): A2aSpeakerContact {
  return { contactId: ref.contactId, channelId: ref.channelId, isAgent: ref.isAgent };
}

/**
 * The speaker was just heard from. Decided from the read already made, so a
 * speaker heard from within the minute costs nothing; otherwise one throttled
 * write, not awaited, because when somebody was last seen is never a reason to
 * hold their message.
 */
function noteHeardFrom(ref: ChannelContactRef): void {
  void touchContactLastSeen(ref.contactId, ref.lastSeenAt).catch((error: unknown) => {
    log.debug(
      `evt=a2a_speaker_last_seen_failed contact=${ref.contactId}` +
        ` error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
  });
}

async function resolveConnectedSpeaker(
  speaker: Extract<A2aSpeaker, { channel: typeof A2A_CONTACT_CHANNEL }>,
): Promise<A2aSpeakerContact | undefined> {
  const peer = getA2aPeer(speaker.peerId);
  if (!peer) {
    return undefined;
  }
  const fallback = a2aFallbackContactAddress(peer.keyId, speaker.kind, speaker.claimedName);
  const address = speaker.subjectId ? a2aSubjectContactAddress(peer.keyId, speaker.subjectId) : fallback;
  const verified = Boolean(speaker.subjectId) && speaker.signedRequest;
  const held = findChannelContactRef({ channel: A2A_CONTACT_CHANNEL, address });
  // The common case, and all it costs: the speaker is known and there is
  // nothing to upgrade.
  if (held && !(verified && !held.verified && held.verifiedBy === null)) {
    await fileChangedPicture(held, speaker.avatarRef);
    noteHeardFrom(held);
    return toSpeakerContact(held);
  }
  const name = connectionName(speaker.grant, peer);
  const ensured = await ensureChannelContact({
    channel: A2A_CONTACT_CHANNEL,
    address,
    create: {
      displayName: a2aAutoContactName(speaker.claimedName, name),
      kind: REMOTE_PARTY_CONTACT_KIND,
      isAgent: speaker.kind === "agent",
      ...(speaker.avatarRef ? { avatarRef: speaker.avatarRef } : {}),
      metadata: {
        claimedName: speaker.claimedName,
        connection: { channel: A2A_CONTACT_CHANNEL, peerId: peer.peerId, peerKeyId: peer.keyId, name },
      },
    },
    verified,
    ...(verified ? { verifiedBy: PLATFORM_VERIFIER } : {}),
    ...(speaker.subjectId ? { rekeyFrom: fallback } : {}),
  });
  if (!ensured.created) {
    await fileChangedPicture(ensured, speaker.avatarRef);
    noteHeardFrom(ensured);
  }
  return toSpeakerContact(ensured);
}

async function resolveOpenLinkSpeaker(
  speaker: Extract<A2aSpeaker, { channel: typeof OPEN_LINK_CONTACT_CHANNEL }>,
): Promise<A2aSpeakerContact | undefined> {
  const publicationId = speaker.grant.publicationId;
  const key = speaker.visitorKey ?? speaker.visitorId;
  const address = openLinkContactAddress(publicationId, key);
  const held = findChannelContactRef({ channel: OPEN_LINK_CONTACT_CHANNEL, address });
  if (held) {
    noteHeardFrom(held);
    return toSpeakerContact(held);
  }
  const publication = getA2aPublishedAgent(publicationId);
  const ensured = await ensureChannelContact({
    channel: OPEN_LINK_CONTACT_CHANNEL,
    address,
    create: {
      displayName: openLinkAutoContactName(key),
      kind: REMOTE_PARTY_CONTACT_KIND,
      isAgent: speaker.declared === "agent",
      metadata: {
        claimedName: OPEN_LINK_CONTACT_NAME,
        declared: speaker.declared ?? null,
        // Which key the address holds, for the later site-key work: a visitor
        // id the caller declared, or the conversation. Neither is verified.
        visitorKey: speaker.visitorKey ? "declared" : "conversation",
        connection: {
          channel: OPEN_LINK_CONTACT_CHANNEL,
          publicationId,
          name: publication?.displayName ?? publication?.hostAgentId ?? null,
        },
      },
    },
    verified: false,
  });
  if (!ensured.created) {
    noteHeardFrom(ensured);
  }
  return toSpeakerContact(ensured);
}

/**
 * The contact behind one arriving speaker, created on first contact.
 *
 * Never throws: a failure is logged once and answered with undefined, and the
 * caller delivers the message as it would have anyway.
 */
export async function resolveA2aSpeakerContact(speaker: A2aSpeaker): Promise<A2aSpeakerContact | undefined> {
  try {
    return speaker.channel === A2A_CONTACT_CHANNEL
      ? await resolveConnectedSpeaker(speaker)
      : await resolveOpenLinkSpeaker(speaker);
  } catch (error) {
    log.warn(
      `evt=a2a_speaker_contact_failed channel=${speaker.channel} grant=${speaker.grant.grantId}` +
        ` error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return undefined;
  }
}
