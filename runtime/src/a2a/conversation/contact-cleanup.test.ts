/**
 * A remote party's contact, filed automatically and never touched, goes with
 * its last conversation; one somebody named, tagged or verified stays.
 *
 * Over the real contacts store and the real A2A store, with contacts made the
 * way the ingress makes them (`resolveA2aSpeakerContact`).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import {
  createContact,
  getContact,
  mergeContacts,
  updateChannel,
  updateContact,
} from "../../flowdown/runtime/contacts.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPeer } from "../store/types.js";
import { isUntouchedAutoContact, releaseA2aConversationContacts } from "./contact-cleanup.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";
import { A2A_CONTACT_CHANNEL, OPEN_LINK_CONTACT_CHANNEL, resolveA2aSpeakerContact } from "./speaker-contact.js";

const REMOTE = createA2aTestKeys();
const CHAT = "agent:wanda:a2a:0123456789abcdef";
const OTHER_CHAT = "agent:wanda:a2a:fedcba9876543210";

let env: A2aTestEnvironment;
let peer: A2aPeer;
let grant: A2aGrant;

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-contact-cleanup-");
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: self.peer.peerId,
    hostAgentId: "wanda",
    displayName: "Shop assistant",
  });
  grant = await createA2aGrant({
    direction: "export",
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
});

afterEach(() => {
  closeOrchestrationDb();
  env.dispose();
});

async function visitorContact(visitorId: string): Promise<string> {
  const contact = await resolveA2aSpeakerContact({ channel: OPEN_LINK_CONTACT_CHANNEL, grant, visitorId });
  if (!contact) {
    throw new Error("no contact");
  }
  return contact.contactId;
}

/** A speaker on the connection who sent no subject id: unverified, like an older peer's. */
async function connectedContact(): Promise<string> {
  const contact = await resolveA2aSpeakerContact({
    channel: A2A_CONTACT_CHANNEL,
    peerId: peer.peerId,
    grant,
    kind: "agent",
    claimedName: "Rae",
    signedRequest: true,
  });
  if (!contact) {
    throw new Error("no contact");
  }
  return contact.contactId;
}

async function conversation(localSessionKey: string, peerContextId: string): Promise<void> {
  await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId,
    localSessionKey,
    localAgentId: "wanda",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
}

describe("releasing a deleted chat's contacts", () => {
  it("deletes an untouched public-link visitor with its conversation", async () => {
    const contactId = await visitorContact("3f2a9bdeadbeef00");
    expect(isUntouchedAutoContact(getContact(contactId)!)).toBe(true);

    expect(await releaseA2aConversationContacts({ sessionKey: CHAT, participants: [participant(contactId)] })).toEqual([
      contactId,
    ]);
    expect(getContact(contactId)).toBeNull();
  });

  it("keeps a visitor somebody renamed, tagged or verified", async () => {
    const renamed = await visitorContact("aaaaaaaaaaaaaaaa");
    updateContact(renamed, { displayName: "Betsy" });
    const tagged = await visitorContact("bbbbbbbbbbbbbbbb");
    updateContact(tagged, { tags: ["customer"] });
    const verified = await visitorContact("cccccccccccccccc");
    const channel = getContact(verified)!.channels[0];
    updateChannel(channel.id, { verified: true, verifiedBy: "agent:wanda" });

    const kept = [renamed, tagged, verified];
    expect(await releaseA2aConversationContacts({ sessionKey: CHAT, participants: kept.map(participant) })).toEqual([]);
    for (const id of kept) {
      expect(getContact(id)).not.toBeNull();
    }
  });

  it("keeps a connection's speaker while another conversation with that connection lives", async () => {
    const contactId = await connectedContact();
    expect(isUntouchedAutoContact(getContact(contactId)!)).toBe(true);
    await conversation(CHAT, "ctx-deleted");
    await conversation(OTHER_CHAT, "ctx-alive");

    expect(await releaseA2aConversationContacts({ sessionKey: CHAT, participants: [participant(contactId)] })).toEqual(
      [],
    );
    expect(getContact(contactId)).not.toBeNull();

    // Deleting the first chat ended its conversation, so when the other chat
    // goes too it was their last.
    expect(
      await releaseA2aConversationContacts({ sessionKey: OTHER_CHAT, participants: [participant(contactId)] }),
    ).toEqual([contactId]);
    expect(getContact(contactId)).toBeNull();
  });

  it("keeps a contact anything was merged into, and the merged contact's tombstone, though the kept one looks untouched", async () => {
    // The operator's own contact for Betsy merged into the visitor filed
    // automatically: the visitor keeps its automatic name, no tag and its one
    // unverified channel, so only the merge says somebody decided to keep it.
    const merged = createContact({ displayName: "Betsy", kind: "customer" }).id;
    const kept = await visitorContact("eeeeeeeeeeeeeeee");
    expect((await mergeContacts({ from: merged, into: kept, by: "operator" })).ok).toBe(true);
    expect(isUntouchedAutoContact(getContact(kept)!)).toBe(false);

    // One chat names the merged contact's old id, the other the kept one.
    expect(
      await releaseA2aConversationContacts({
        sessionKey: CHAT,
        participants: [participant(merged), participant(kept)],
      }),
    ).toEqual([]);
    expect(getContact(kept)?.id).toBe(kept);
    // The tombstone is still there, so the old id still names the kept contact.
    expect(getContact(merged)?.id).toBe(kept);
  });

  it("ignores participants with no contact and contacts that are already gone", async () => {
    expect(
      await releaseA2aConversationContacts({
        sessionKey: CHAT,
        participants: [{ id: "grant-1:ctx-1", kind: "human", displayName: "Dana", peerId: "peer-1" }],
      }),
    ).toEqual([]);
    expect(
      await releaseA2aConversationContacts({ sessionKey: CHAT, participants: [participant("contact_gone")] }),
    ).toEqual([]);
    expect(await releaseA2aConversationContacts({ sessionKey: CHAT, participants: undefined })).toEqual([]);
  });
});

function participant(contactId: string) {
  return { id: "grant-1:ctx-1", kind: "visitor" as const, displayName: "Visitor", peerId: "@open", contactId };
}
