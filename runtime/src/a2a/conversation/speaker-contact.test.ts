import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONNECTIONS_LIST_ID,
  CONNECTIONS_LIST_NAME,
  createContact,
  createContactList,
  findChannelContactRef,
  getContact,
  getContactList,
  clearOperatorContactAvatarRef,
  listContacts,
  localContactAvatarRef,
  mergeContacts,
  setContactAvatarRef,
  setOperatorContactAvatarRef,
  touchContactLastSeen,
  updateChannel,
} from "../../flowdown/runtime/contacts.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { resolveOrchestrationDbPath } from "../../player-one-db/orchestration-store-path.js";
import { closeOrchestrationDb, getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { UNNAMED_REMOTE_HUMAN_DISPLAY_NAME } from "../../sessions/remote-author.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { a2aOpenDeclaredVisitorKey } from "../open/visitor-declaration.js";
import { ensureSelfA2aPeer } from "../service.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aGrant, A2aPeer } from "../store/types.js";
import {
  A2A_CONTACT_CHANNEL,
  type A2aSpeaker,
  a2aFallbackContactAddress,
  a2aSubjectContactAddress,
  isA2aFallbackContactAddress,
  OPEN_LINK_CONTACT_CHANNEL,
  openLinkContactAddress,
  resolveA2aSpeakerContact,
} from "./speaker-contact.js";

/**
 * Everybody who talks to an agent here becomes a contact, once.
 *
 * Over the REAL contacts store and the REAL A2A store. The cases that bite are
 * the two that make a directory wrong for ever: two first messages at once
 * creating two contacts for one person, and a claim (a name, a declaration, a
 * reply we asked for) being filed as something the platform proved.
 */

// The real store, with the picture write counted: an unchanged picture must
// not reach it at all.
vi.mock("../../flowdown/runtime/contacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../flowdown/runtime/contacts.js")>();
  return {
    ...actual,
    setContactAvatarRef: vi.fn(actual.setContactAvatarRef),
    touchContactLastSeen: vi.fn(actual.touchContactLastSeen),
  };
});

const REMOTE = createA2aTestKeys();
const SUBJECT = "Rae_subject-id_0123456789abcdefABCDEFxyz";
const OTHER_SUBJECT = "Dana_subject-id_0123456789abcdefABCDEFxy";

let env: A2aTestEnvironment;
let peer: A2aPeer;
let grant: A2aGrant;

async function setUp(label?: string, returnOrigin: string | null = "https://acme.example"): Promise<void> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, ...(label ? { label } : {}) });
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
    ...(returnOrigin ? { returnOrigin } : {}),
  });
}

function connected(overrides: Partial<Extract<A2aSpeaker, { channel: "a2a" }>> = {}): A2aSpeaker {
  return {
    channel: A2A_CONTACT_CHANNEL,
    peerId: peer.peerId,
    grant,
    kind: "agent",
    claimedName: "Rae",
    subjectId: SUBJECT,
    signedRequest: true,
    ...overrides,
  };
}

function visitor(visitorId: string, declared?: "agent" | "person"): A2aSpeaker {
  return { channel: OPEN_LINK_CONTACT_CHANNEL, grant, visitorId, ...(declared ? { declared } : {}) };
}

function connections() {
  return listContacts({ listId: CONNECTIONS_LIST_ID });
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-speaker-contact-");
});

afterEach(() => {
  closeOrchestrationDb();
  env.dispose();
});

describe("a connected instance's speaker", () => {
  it("files the connection by its host, else plain words, and never by the start of its key", async () => {
    // Operator, 2026-09-23: a key fragment is not a name, and a contact's
    // connection name outlives any later rename of the installation.
    await setUp(undefined, null);
    const filed = await resolveA2aSpeakerContact(connected());
    const contact = getContact(filed!.contactId)!;
    expect(contact.metadata).toMatchObject({ connection: { name: "Another installation" } });
    expect(contact.displayName).not.toContain(peer.keyId.slice(0, 8));
    expect(JSON.stringify(contact.metadata?.connection)).not.toMatch(/"name":"[0-9a-f]{8,}/);
  });

  it("becomes one verified agent contact on the first message and is found, not made, after", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected());
    expect(first).toEqual({ contactId: expect.any(String), channelId: expect.any(String), isAgent: true });

    const contact = getContact(first!.contactId)!;
    expect(contact).toMatchObject({
      listId: CONNECTIONS_LIST_ID,
      displayName: "Rae (acme)",
      kind: "external",
      isAgent: true,
      metadata: {
        claimedName: "Rae",
        connection: { channel: "a2a", peerId: peer.peerId, peerKeyId: peer.keyId, name: "acme" },
      },
    });
    expect(contact.channels).toEqual([
      expect.objectContaining({
        channel: "a2a",
        address: a2aSubjectContactAddress(peer.keyId, SUBJECT),
        verified: true,
        verifiedBy: "platform",
        verifiedAt: expect.any(String),
      }),
    ]);
    expect(getContactList(CONNECTIONS_LIST_ID)?.name).toBe(CONNECTIONS_LIST_NAME);

    // The same speaker under another name is the same contact: the key is
    // the subject id, not the name.
    expect(await resolveA2aSpeakerContact(connected({ claimedName: "Rae (renamed)" }))).toEqual(first);
    expect(connections()).toHaveLength(1);
  });

  // THE ONE THAT BITES.
  it("creates one contact when two first messages arrive at once", async () => {
    await setUp("acme");
    // Both messages must MISS before either writes, or this is two messages
    // in a row. Another writer holding the store's write lock (as a second
    // process would) makes both look the address up, find nothing, and queue
    // for the lock; only then is it released.
    getOrchestrationDb();
    const { DatabaseSync } = requireNodeSqlite();
    const blocker = new DatabaseSync(resolveOrchestrationDbPath());
    blocker.exec("BEGIN IMMEDIATE");
    const racing = [
      resolveA2aSpeakerContact(connected()),
      resolveA2aSpeakerContact(connected()),
      resolveA2aSpeakerContact(connected()),
    ];
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(findChannelContactRef({ channel: "a2a", address: a2aSubjectContactAddress(peer.keyId, SUBJECT) })).toBe(
      null,
    );
    blocker.exec("COMMIT");
    blocker.close();

    const results = await Promise.all(racing);
    expect(results[0]).toBeDefined();
    expect(new Set(results.map((row) => row?.contactId)).size).toBe(1);
    expect(connections()).toHaveLength(1);
  });

  it("files a person as a person, and names the connection by its host when nobody labelled it", async () => {
    await setUp();
    const dana = await resolveA2aSpeakerContact(
      connected({ kind: "human", claimedName: "Dana", subjectId: OTHER_SUBJECT }),
    );
    expect(dana?.isAgent).toBe(false);
    expect(getContact(dana!.contactId)).toMatchObject({ displayName: "Dana (acme.example)", isAgent: false });
  });

  it("files a person who gave no name as the other side's Operator, with the connection in brackets", async () => {
    await setUp();
    const unnamed = await resolveA2aSpeakerContact(
      connected({ kind: "human", claimedName: UNNAMED_REMOTE_HUMAN_DISPLAY_NAME, subjectId: OTHER_SUBJECT }),
    );
    expect(getContact(unnamed!.contactId)).toMatchObject({ displayName: "Operator (acme.example)", isAgent: false });
  });

  it("does not verify a subject id it read back on its own request, and upgrades it on a signed one", async () => {
    await setUp("acme");
    const unsigned = await resolveA2aSpeakerContact(connected({ signedRequest: false }));
    const channel = () => getContact(unsigned!.contactId)!.channels[0];
    expect(channel()).toMatchObject({ verified: false, verifiedBy: null, verifiedAt: null });

    expect(await resolveA2aSpeakerContact(connected())).toEqual(unsigned);
    expect(channel()).toMatchObject({ verified: true, verifiedBy: "platform" });
  });

  it("leaves a channel alone that somebody has decided about", async () => {
    await setUp("acme");
    const unsigned = await resolveA2aSpeakerContact(connected({ signedRequest: false }));
    const channelId = getContact(unsigned!.contactId)!.channels[0].id;
    updateChannel(channelId, { verified: true, verifiedBy: "operator" });
    updateChannel(channelId, { verified: false, verifiedBy: "operator" });

    await resolveA2aSpeakerContact(connected());
    expect(getContact(unsigned!.contactId)!.channels[0]).toMatchObject({ verified: false, verifiedBy: "operator" });
  });

  it("keys an older peer's speaker by name, unverified, and re-keys it when a subject id arrives", async () => {
    await setUp("acme");
    const legacy = await resolveA2aSpeakerContact(connected({ subjectId: undefined }));
    const address = () => getContact(legacy!.contactId)!.channels[0];
    expect(address()).toMatchObject({
      address: a2aFallbackContactAddress(peer.keyId, "agent", "Rae"),
      verified: false,
      verifiedBy: null,
    });
    expect(isA2aFallbackContactAddress(address().address)).toBe(true);
    // Stable while the name is.
    expect(await resolveA2aSpeakerContact(connected({ subjectId: undefined }))).toEqual(legacy);
    // A person of the same name is somebody else.
    const person = await resolveA2aSpeakerContact(connected({ subjectId: undefined, kind: "human" }));
    expect(person?.contactId).not.toBe(legacy?.contactId);

    // The peer upgraded: the same contact, moved onto the real key.
    expect(await resolveA2aSpeakerContact(connected())).toEqual(legacy);
    expect(address()).toMatchObject({
      address: a2aSubjectContactAddress(peer.keyId, SUBJECT),
      verified: true,
      verifiedBy: "platform",
    });
    expect(isA2aFallbackContactAddress(address().address)).toBe(false);
    expect(connections()).toHaveLength(2);
  });

  it("files the next message after a merge under the contact it was merged into, creating nobody", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected());
    const kept = createContact({ displayName: "Rae Example", kind: "customer", isAgent: true });
    expect((await mergeContacts({ from: first!.contactId, into: kept.id, by: "operator" })).ok).toBe(true);

    const next = await resolveA2aSpeakerContact(connected());

    // The channel moved with the merge, so the one indexed read finds the kept contact.
    expect(next).toEqual({ contactId: kept.id, channelId: first!.channelId, isAgent: true });
    expect(connections()).toHaveLength(0);
    expect(getContact(kept.id)?.channels.map((row) => row.verified)).toEqual([true]);
  });

  it("files the list under another name when an operator already has one called Connections", async () => {
    await setUp("acme");
    createContactList({ name: CONNECTIONS_LIST_NAME });
    await resolveA2aSpeakerContact(connected());
    const list = getContactList(CONNECTIONS_LIST_ID);
    expect(list?.name).not.toBe(CONNECTIONS_LIST_NAME);
    expect(list?.name.startsWith(CONNECTIONS_LIST_NAME)).toBe(true);
    expect(connections()).toHaveLength(1);
  });
});

describe("a speaker's picture", () => {
  const FACE = "/__avatars__/shared/peer-0123456789abcdef0123456789abcdef01234567?v=1";
  const NEW_FACE = "/__avatars__/shared/peer-0123456789abcdef0123456789abcdef01234567?v=2";
  const pictureWrites = vi.mocked(setContactAvatarRef);

  beforeEach(() => {
    pictureWrites.mockClear();
  });

  it("is filed with a new contact in the same insert", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    expect(getContact(first!.contactId)).toMatchObject({ avatarRef: FACE, avatarSource: "peer" });
    expect(pictureWrites).not.toHaveBeenCalled();
  });

  it("never replaces the operator's picture, at no write, and fills the contact again once it is removed", async () => {
    const OPERATOR_FACE = "/__avatars__/shared/contact-0123456789abcdef0123456789abcdef01234567?v=1";
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    expect(setOperatorContactAvatarRef(first!.contactId, OPERATOR_FACE)).toMatchObject({
      avatarRef: OPERATOR_FACE,
      avatarSource: "operator",
    });

    await resolveA2aSpeakerContact(connected({ avatarRef: NEW_FACE }));
    expect(getContact(first!.contactId)).toMatchObject({ avatarRef: OPERATOR_FACE, avatarSource: "operator" });
    expect(pictureWrites, "an operator's picture cost the ingress a write").not.toHaveBeenCalled();

    clearOperatorContactAvatarRef(first!.contactId);
    expect(getContact(first!.contactId)).not.toHaveProperty("avatarRef");
    await resolveA2aSpeakerContact(connected({ avatarRef: NEW_FACE }));
    expect(getContact(first!.contactId)).toMatchObject({ avatarRef: NEW_FACE, avatarSource: "peer" });
  });

  it("costs nothing while it is unchanged, and one write when it changes", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    expect(pictureWrites, "an unchanged picture was written").not.toHaveBeenCalled();

    await resolveA2aSpeakerContact(connected({ avatarRef: NEW_FACE }));
    expect(pictureWrites).toHaveBeenCalledTimes(1);
    expect(getContact(first!.contactId)?.avatarRef).toBe(NEW_FACE);
    await resolveA2aSpeakerContact(connected({ avatarRef: NEW_FACE }));
    expect(pictureWrites).toHaveBeenCalledTimes(1);
  });

  it("is added to a contact filed before it had one, and kept when a message comes without one", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected());
    expect(getContact(first!.contactId)).not.toHaveProperty("avatarRef");

    await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    expect(getContact(first!.contactId)?.avatarRef).toBe(FACE);

    await resolveA2aSpeakerContact(connected());
    expect(getContact(first!.contactId)?.avatarRef).toBe(FACE);
    expect(pictureWrites).toHaveBeenCalledTimes(1);
  });

  it("reaches a contact found on the upgrade path too", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected({ signedRequest: false }));
    // Signed now, so the channel is upgraded through the write path, and the
    // picture rides the same resolution.
    await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    expect(getContact(first!.contactId)).toMatchObject({
      avatarRef: FACE,
      channels: [expect.objectContaining({ verified: true })],
    });
  });

  it("refuses anything but a path this instance serves, on a new contact and a known one", async () => {
    await setUp("acme");
    const refused = [
      "https://peer.example/avatar.png",
      "//peer.example/avatar.png",
      "/\\peer.example/avatar.png",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "__avatars__/relative.png",
      "/__avatars__/with space.png",
      `/${"a".repeat(600)}`,
    ];
    for (const [index, ref] of refused.entries()) {
      expect(localContactAvatarRef(ref), ref).toBeNull();
      const made = await resolveA2aSpeakerContact(
        connected({ subjectId: `${SUBJECT.slice(0, 30)}${index}`, avatarRef: ref }),
      );
      expect(getContact(made!.contactId), ref).not.toHaveProperty("avatarRef");
    }
    const known = await resolveA2aSpeakerContact(connected({ avatarRef: FACE }));
    for (const ref of refused) {
      await resolveA2aSpeakerContact(connected({ avatarRef: ref }));
      await expect(setContactAvatarRef(known!.contactId, ref)).resolves.toBe(false);
    }
    expect(getContact(known!.contactId)?.avatarRef).toBe(FACE);
    // Written round the guard, a row still never hands one out.
    getOrchestrationDb()
      .prepare("UPDATE contacts SET avatarRef = ? WHERE id = ?")
      .run("//peer.example/x", known!.contactId);
    expect(getContact(known!.contactId)).not.toHaveProperty("avatarRef");
  });
});

describe("when a speaker was last heard from", () => {
  const touches = vi.mocked(touchContactLastSeen);
  const T0 = new Date("2026-09-24T10:00:00.000Z");

  beforeEach(() => {
    touches.mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** What the last touch did: true when it wrote. */
  async function lastTouch(): Promise<unknown> {
    return await touches.mock.results.at(-1)?.value;
  }

  it("is stamped in the insert that files them, then moved at most once a minute from the read already made", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(connected());
    expect(getContact(first!.contactId)?.lastSeenAt).toBe(T0.toISOString());
    // Filed now: the insert said so, and nothing else was asked.
    expect(touches).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(T0.getTime() + 30_000));
    await resolveA2aSpeakerContact(connected());
    expect(await lastTouch(), "a speaker heard from within the minute was written").toBe(false);
    expect(getContact(first!.contactId)?.lastSeenAt).toBe(T0.toISOString());

    const later = new Date(T0.getTime() + 61_000);
    vi.setSystemTime(later);
    await resolveA2aSpeakerContact(connected());
    expect(await lastTouch()).toBe(true);
    expect(getContact(first!.contactId)?.lastSeenAt).toBe(later.toISOString());
    expect(touches).toHaveBeenCalledTimes(2);
  });

  it("moves for a public link's caller too, and never moves the contact's last changed time", async () => {
    await setUp("acme");
    const first = await resolveA2aSpeakerContact(visitor("3f2a9b"));
    const changed = getContact(first!.contactId)?.updatedAt;

    const later = new Date(T0.getTime() + 5 * 60_000);
    vi.setSystemTime(later);
    await resolveA2aSpeakerContact(visitor("3f2a9b"));
    expect(await lastTouch()).toBe(true);
    expect(getContact(first!.contactId)).toMatchObject({ lastSeenAt: later.toISOString(), updatedAt: changed });
  });
});

describe("a public link's caller", () => {
  const VISITOR = "3f9a2c".padEnd(64, "0");

  it("becomes an unverified person in the connections list when it declares nothing", async () => {
    await setUp("acme");
    const caller = await resolveA2aSpeakerContact(visitor(VISITOR));
    expect(caller?.isAgent).toBe(false);
    const contact = getContact(caller!.contactId)!;
    expect(contact).toMatchObject({
      listId: CONNECTIONS_LIST_ID,
      displayName: "Visitor 3f9a2c",
      kind: "external",
      isAgent: false,
      metadata: {
        claimedName: "Visitor",
        declared: null,
        connection: { channel: "open-link", publicationId: grant.publicationId, name: "Shop assistant" },
      },
    });
    expect(contact.channels).toEqual([
      expect.objectContaining({
        channel: "open-link",
        address: openLinkContactAddress(grant.publicationId, VISITOR),
        verified: false,
        verifiedBy: null,
      }),
    ]);
    expect(await resolveA2aSpeakerContact(visitor(VISITOR))).toEqual(caller);
  });

  it("becomes an agent when it declares one, and stays unverified", async () => {
    await setUp("acme");
    const bot = await resolveA2aSpeakerContact(visitor("b".repeat(64), "agent"));
    expect(bot?.isAgent).toBe(true);
    expect(getContact(bot!.contactId)).toMatchObject({ isAgent: true, metadata: { declared: "agent" } });
    expect(getContact(bot!.contactId)!.channels[0]?.verified).toBe(false);

    const person = await resolveA2aSpeakerContact(visitor("c".repeat(64), "person"));
    expect(person?.isAgent).toBe(false);
    expect(listContacts({ listId: CONNECTIONS_LIST_ID, isAgent: true }).map((row) => row.id)).toEqual([bot!.contactId]);
  });
});

describe("a public link's caller that declared a visitor id", () => {
  const BROWSER_ID = "browser-id_0123456789AB";
  const conversationA = "a".repeat(64);
  const conversationB = "b".repeat(64);

  function declared(visitorId: string, visitorKey: string, onGrant: A2aGrant = grant): A2aSpeaker {
    return { channel: OPEN_LINK_CONTACT_CHANNEL, grant: onGrant, visitorId, visitorKey };
  }

  it("is one unverified contact across its conversations, keyed by a digest and never by the id", async () => {
    await setUp("acme");
    const key = a2aOpenDeclaredVisitorKey(grant.publicationId, BROWSER_ID)!;
    expect(key).toMatch(/^v\.[A-Za-z0-9_-]{43}$/);

    const first = await resolveA2aSpeakerContact(declared(conversationA, key));
    const second = await resolveA2aSpeakerContact(declared(conversationB, key));
    expect(second).toEqual(first);
    expect(connections()).toHaveLength(1);

    const contact = getContact(first!.contactId)!;
    expect(contact).toMatchObject({
      displayName: `Visitor ${key.slice(2, 8)}`,
      isAgent: false,
      metadata: { visitorKey: "declared", connection: { channel: "open-link", publicationId: grant.publicationId } },
    });
    expect(contact.channels).toEqual([
      expect.objectContaining({
        channel: "open-link",
        address: openLinkContactAddress(grant.publicationId, key),
        verified: false,
        verifiedBy: null,
      }),
    ]);
    expect(JSON.stringify(contact)).not.toContain(BROWSER_ID);
    // A conversation keyed the old way is its own contact, and says so.
    const undeclared = await resolveA2aSpeakerContact(visitor(conversationA));
    expect(undeclared?.contactId).not.toBe(first?.contactId);
    expect(getContact(undeclared!.contactId)?.metadata).toMatchObject({ visitorKey: "conversation" });
  });

  it("is a different contact on another publication, whose key for the same id is unrelated", async () => {
    await setUp("acme");
    const self = await ensureSelfA2aPeer();
    const other = await upsertA2aPublishedAgent({
      hostPeerId: self.ok ? self.peer.peerId : "",
      hostAgentId: "wendy",
      displayName: "Returns desk",
    });
    const otherGrant = await createA2aGrant({
      direction: "export",
      granteePeerId: peer.peerId,
      publicationId: other.publicationId,
      state: "active",
    });
    const here = a2aOpenDeclaredVisitorKey(grant.publicationId, BROWSER_ID)!;
    const there = a2aOpenDeclaredVisitorKey(other.publicationId, BROWSER_ID)!;
    expect(there).not.toBe(here);

    const a = await resolveA2aSpeakerContact(declared(conversationA, here));
    const b = await resolveA2aSpeakerContact(declared(conversationB, there, otherGrant));
    expect(b?.contactId).not.toBe(a?.contactId);
    expect(connections()).toHaveLength(2);
  });
});

describe("a directory that cannot answer", () => {
  it("answers undefined rather than throwing", async () => {
    await setUp("acme");
    getOrchestrationDb().exec("DROP TABLE contact_channels");
    await expect(resolveA2aSpeakerContact(connected())).resolves.toBeUndefined();
    await expect(resolveA2aSpeakerContact(visitor("d".repeat(64)))).resolves.toBeUndefined();
  });
});
