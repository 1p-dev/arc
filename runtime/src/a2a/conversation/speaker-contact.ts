/**
 * Everybody who talks to an agent here is a contact, found or made at ingress.
 *
 * `planning/a2a-agent-sharing/contacts-for-remote-parties.md` decided it: a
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
 *                `<publicationId>/<visitor id>`, where the visitor id is the
 *                stored digest of the conversation id this instance issued
 *                (`../open/visitor-ids.ts`): one contact per conversation
 *                until the web SDK brings a browser key.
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
 * NEVER IN THE WAY OF A MESSAGE. One indexed read per message, one write only
 * for somebody new. Any failure is one log line and an undefined answer; the
 * message is delivered regardless, because the directory is a record of who
 * spoke and never a condition of being heard.
 */

import { createHash } from "node:crypto";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import {
  type ChannelContactRef,
  ensureChannelContact,
  findChannelContactRef,
} from "../../flowdown/runtime/contacts.js";
import type { ContactKind } from "../../flowdown/runtime/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { a2aGranteeLabel } from "../open/types.js";
import { getA2aPeer } from "../store/peers.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant } from "../store/types.js";

const log = createSubsystemLogger("a2a-conversation");

/** The channel a person or agent on a connected instance is reached by. */
export const A2A_CONTACT_CHANNEL = "a2a";

/** The channel a caller on a public link is reached by. */
export const OPEN_LINK_CONTACT_CHANNEL = "open-link";

/** Who the platform says vouched for a channel it proved itself. */
export const PLATFORM_VERIFIER = "platform";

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
    }
  | {
      channel: typeof OPEN_LINK_CONTACT_CHANNEL;
      grant: A2aGrant;
      /** The stored digest of the conversation id this instance issued. */
      visitorId: string;
      /** What the caller declared itself (`../open/caller-declaration.ts`). Undeclared is a person. */
      declared?: "agent" | "person";
    };

/** The contact a speaker resolved to, for the chat's participant row. */
export type A2aSpeakerContact = { contactId: string; isAgent: boolean };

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

/** The address of a caller on a public link. */
export function openLinkContactAddress(publicationId: string, visitorId: string): string {
  return `${publicationId}/${visitorId}`;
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

function toSpeakerContact(ref: ChannelContactRef): A2aSpeakerContact {
  return { contactId: ref.contactId, isAgent: ref.isAgent };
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
    return toSpeakerContact(held);
  }
  const name = connectionName(speaker.grant, peer);
  const ensured = await ensureChannelContact({
    channel: A2A_CONTACT_CHANNEL,
    address,
    create: {
      displayName: `${speaker.claimedName} (of ${name})`,
      kind: REMOTE_PARTY_CONTACT_KIND,
      isAgent: speaker.kind === "agent",
      metadata: {
        claimedName: speaker.claimedName,
        connection: { channel: A2A_CONTACT_CHANNEL, peerId: peer.peerId, peerKeyId: peer.keyId, name },
      },
    },
    verified,
    ...(verified ? { verifiedBy: PLATFORM_VERIFIER } : {}),
    ...(speaker.subjectId ? { rekeyFrom: fallback } : {}),
  });
  return toSpeakerContact(ensured);
}

async function resolveOpenLinkSpeaker(
  speaker: Extract<A2aSpeaker, { channel: typeof OPEN_LINK_CONTACT_CHANNEL }>,
): Promise<A2aSpeakerContact | undefined> {
  const publicationId = speaker.grant.publicationId;
  const address = openLinkContactAddress(publicationId, speaker.visitorId);
  const held = findChannelContactRef({ channel: OPEN_LINK_CONTACT_CHANNEL, address });
  if (held) {
    return toSpeakerContact(held);
  }
  const publication = getA2aPublishedAgent(publicationId);
  const ensured = await ensureChannelContact({
    channel: OPEN_LINK_CONTACT_CHANNEL,
    address,
    create: {
      // A short, stable suffix so two visitors are two names in a list. The
      // first hex of a digest is what the logs already call a conversation
      // by (`open/visitor-ids.ts`), so it reveals nothing the journal does not.
      displayName: `${OPEN_LINK_CONTACT_NAME} ${speaker.visitorId.slice(0, 6)}`,
      kind: REMOTE_PARTY_CONTACT_KIND,
      isAgent: speaker.declared === "agent",
      metadata: {
        claimedName: OPEN_LINK_CONTACT_NAME,
        declared: speaker.declared ?? null,
        connection: {
          channel: OPEN_LINK_CONTACT_CHANNEL,
          publicationId,
          name: publication?.displayName ?? publication?.hostAgentId ?? null,
        },
      },
    },
    verified: false,
  });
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
