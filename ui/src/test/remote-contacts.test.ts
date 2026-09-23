import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  A2A_CONTACT_CHANNEL,
  CONNECTIONS_CONTACT_LIST_ID,
  MCP_CONTACT_CHANNEL,
  MCP_PEER_ID_PREFIX,
  OPEN_LINK_CONTACT_CHANNEL,
  contactHandle,
  contactPagePath,
  hasVerifiedChannel,
  isMcpHarnessPeerId,
  peerConnectionFilter,
  publicLinkConnectionFilter,
  readContactConnection,
  remoteChannelLabel,
  contactSpeakerKey,
  lookupSpeakerContact,
  remoteSpeakerKey,
  speakerContactIndex,
} from "@/lib/remoteContacts";

/**
 * The page's reading of the contacts the runtime files remote parties under.
 *
 * The list id and the two channel names are the runtime's and cannot be
 * imported across the wire, so the files that own them are read here and a
 * drifted copy turns this red rather than showing an empty tab. Paths are
 * relative to `ui/`, where vitest runs.
 */
describe("the runtime's names, copied", () => {
  it("files remote parties in the list the page reads", () => {
    const contacts = readFileSync("../runtime/src/flowdown/runtime/contacts.ts", "utf8");
    expect(contacts).toContain(`export const CONNECTIONS_LIST_ID = "${CONNECTIONS_CONTACT_LIST_ID}";`);
  });

  it("names the two channels the way the ingress writes them", () => {
    const speaker = readFileSync("../runtime/src/a2a/conversation/speaker-contact.ts", "utf8");
    expect(speaker).toContain(`export const A2A_CONTACT_CHANNEL = "${A2A_CONTACT_CHANNEL}";`);
    expect(speaker).toContain(`export const OPEN_LINK_CONTACT_CHANNEL = "${OPEN_LINK_CONTACT_CHANNEL}";`);
  });

  it("names a coding harness's channel and peer ids the way the runtime writes them", () => {
    const channels = readFileSync("../runtime/src/canon/channel-ids.ts", "utf8");
    expect(channels).toContain(`export const MCP_CHANNEL_ID = "${MCP_CONTACT_CHANNEL}";`);
    const author = readFileSync("../runtime/src/sessions/remote-author.ts", "utf8");
    expect(author).toContain("export const MCP_HARNESS_CHANNEL = MCP_CHANNEL_ID;");
    expect(author).toContain(`export const MCP_HARNESS_PEER_ID_PREFIX = "${MCP_PEER_ID_PREFIX}";`);
  });
});

describe("a coding harness", () => {
  it("is told apart from a connected installation by its peer id alone", () => {
    expect(isMcpHarnessPeerId("mcp:ak_laptop")).toBe(true);
    expect(isMcpHarnessPeerId("peer_1")).toBe(false);
    expect(isMcpHarnessPeerId("mcp:")).toBe(false);
    expect(isMcpHarnessPeerId(undefined)).toBe(false);
  });

  it("is drawn by its contact but makes nobody an other side, so a chat it wrote in is not shared", () => {
    const harness = { kind: "agent", displayName: "Claude Code", peerId: "mcp:ak_laptop", conversation: "3f2a9b00c0ffee00" };
    const contact = { id: "contact_laptop", listId: "list_connections", displayName: "Claude Code (laptop)", isAgent: true, verified: true };

    const alone = speakerContactIndex([{ ...harness, contact }]);
    expect(alone.otherSides).toBe(0);
    expect(alone.contacts.get(remoteSpeakerKey(harness))?.displayName).toBe("Claude Code (laptop)");

    const withPeer = speakerContactIndex([
      { ...harness, contact },
      { kind: "human", displayName: "Dana", peerId: "peer-1", conversation: "c0nversati0n0001" },
    ]);
    expect(withPeer.otherSides).toBe(1);
  });

  it("reads its channel as the kind of connection, never the key id it is filed under", () => {
    expect(remoteChannelLabel({ channel: MCP_CONTACT_CHANNEL }, null)).toEqual({ kind: "Harness (MCP)" });
    expect(remoteChannelLabel({ channel: "email" }, null)).toBeUndefined();
  });
});

describe("reading a remote party's contact", () => {
  it("links one contact on the Contacts page by its list and id", () => {
    expect(contactPagePath({ id: "contact 1", listId: "list_connections" })).toBe(
      "/manage/contacts?list=list_connections&contact=contact+1",
    );
  });

  it("is verified when any channel is, and not with none", () => {
    expect(hasVerifiedChannel({ channels: [{ verified: false }, { verified: true }] })).toBe(true);
    expect(hasVerifiedChannel({ channels: [{ verified: false }] })).toBe(false);
    expect(hasVerifiedChannel({})).toBe(false);
  });

  it("reads the connection it arrived over, and refuses half of one", () => {
    expect(
      readContactConnection({ connection: { channel: "a2a", peerId: "peer_1", peerKeyId: "k", name: "Nordvik" } }),
    ).toEqual({ channel: "a2a", peerId: "peer_1", name: "Nordvik" });
    expect(readContactConnection({ connection: { channel: "open-link", publicationId: "pub_1" } })).toEqual({
      channel: "open-link",
      publicationId: "pub_1",
    });
    expect(readContactConnection({ connection: { channel: "a2a" } })).toBeUndefined();
    expect(readContactConnection({ connection: { channel: "email", peerId: "x" } })).toBeUndefined();
    expect(readContactConnection(null)).toBeUndefined();
  });

  it("filters one connection by the id its speakers' addresses start with", () => {
    expect(peerConnectionFilter("key_1")).toEqual({ channel: "a2a", channelAddressPrefix: "key_1/" });
    expect(publicLinkConnectionFilter("pub_1")).toEqual({ channel: "open-link", channelAddressPrefix: "pub_1/" });
  });

  it("shows a handle only when there is one", () => {
    expect(contactHandle({ handle: " c-7kq2 " })).toBe("c-7kq2");
    expect(contactHandle({ handle: "" })).toBeUndefined();
    expect(contactHandle({ handle: null })).toBeUndefined();
    expect(contactHandle({})).toBeUndefined();
  });
});

describe("a shared chat's participants, indexed by speaker", () => {
  it("keys each participant by connection, kind and stored name, with its contact when it has one", () => {
    const betsy = { kind: "human", displayName: "Betsy", peerId: "peer_1" };
    const old = { kind: "agent", displayName: "Helper", peerId: "peer_1" };
    const index = speakerContactIndex([
      { ...betsy, contact: { id: "c1", listId: "list_connections", displayName: "Betsy Smith", verified: true } },
      old,
      // Rows that will not read are dropped, never guessed at.
      { kind: "notice", displayName: "Acme", peerId: "peer_1" },
      { kind: "human", peerId: "peer_1" },
      { ...betsy, peerId: "peer_2", contact: { id: "c2", displayName: "No list" } },
      null,
      "row",
    ]);
    expect([...index.keys].sort()).toEqual(
      [remoteSpeakerKey(betsy), remoteSpeakerKey(old), remoteSpeakerKey({ ...betsy, peerId: "peer_2" })].sort(),
    );
    const betsySmith = { id: "c1", listId: "list_connections", displayName: "Betsy Smith", isAgent: false, verified: true };
    expect([...index.contacts.entries()]).toEqual([
      [remoteSpeakerKey(betsy), betsySmith],
      // And by the contact itself, for a row that names the contact that wrote it.
      [contactSpeakerKey("c1"), betsySmith],
    ]);
  });

  it("names each voice of one conversation by its own contact, and counts conversations as the other sides", () => {
    const rae = { kind: "agent", displayName: "Rae", peerId: "peer_1", conversation: "conv-a" };
    const dana = { kind: "human", displayName: "Dana", peerId: "peer_1", conversation: "conv-a" };
    const betsy = { kind: "human", displayName: "Betsy", peerId: "peer_2", conversation: "conv-b" };
    const contact = (id: string, displayName: string) => ({ id, listId: "list_connections", displayName });

    const one = speakerContactIndex([
      { ...rae, contact: contact("c_rae", "Rae (acme)") },
      { ...dana, contact: contact("c_dana", "Dana (acme)") },
    ]);
    expect(one.contacts.get(remoteSpeakerKey(rae))?.id).toBe("c_rae");
    expect(one.contacts.get(remoteSpeakerKey(dana))?.id).toBe("c_dana");
    // Two voices, one conversation: one other side.
    expect(one.otherSides).toBe(1);

    const two = speakerContactIndex([
      { ...rae, contact: contact("c_rae", "Rae (acme)") },
      { ...dana, contact: contact("c_dana", "Dana (acme)") },
      { ...betsy, contact: contact("c_betsy", "Betsy (beta)") },
    ]);
    expect(two.otherSides).toBe(2);
    expect(two.contacts.get(remoteSpeakerKey(betsy))?.id).toBe("c_betsy");
  });

  // Two people on one connection who arrive with the same kind and name share
  // an author key, which is why that key draws neither. A row that names the
  // contact that wrote it is drawn by that contact, so each keeps their own
  // name, handle and tick; a row from before rows carried one keeps the stored name.
  it("tells two same-named people on one connection apart by the contact each row names", () => {
    const sam = { kind: "human", displayName: "Sam", peerId: "peer_1", conversation: "conv-a" };
    const ortiz = { id: "c_ortiz", listId: "list_connections", displayName: "Sam Ortiz", handle: "c-0a1b", verified: true };
    const lee = { id: "c_lee", listId: "list_connections", displayName: "Sam Lee", handle: "c-9z8y", verified: true };
    const index = speakerContactIndex([
      { ...sam, contact: ortiz },
      { ...sam, contact: lee },
    ]);
    const author = { kind: "human", displayName: "Sam", peerId: "peer_1" };

    expect(lookupSpeakerContact(index.contacts, { ...author, contactId: "c_ortiz" })).toMatchObject({
      displayName: "Sam Ortiz",
      handle: "c-0a1b",
      verified: true,
    });
    expect(lookupSpeakerContact(index.contacts, { ...author, contactId: "c_lee" })).toMatchObject({
      displayName: "Sam Lee",
      handle: "c-9z8y",
      verified: true,
    });
    // An old row, with no contact of its own: the shared key draws nobody.
    expect(lookupSpeakerContact(index.contacts, author)).toBeUndefined();
    // A contact the chat has no participant for falls back to the author key.
    expect(lookupSpeakerContact(index.contacts, { ...author, contactId: "c_elsewhere" })).toBeUndefined();
  });

  it("draws the stored name for a key two different contacts share, never one of them", () => {
    const rae = { kind: "agent", displayName: "Rae", peerId: "peer_1" };
    const index = speakerContactIndex([
      { ...rae, conversation: "conv-a", contact: { id: "c_rae", listId: "list_connections", displayName: "Rae" } },
      { ...rae, conversation: "conv-b", contact: { id: "c_other", listId: "list_connections", displayName: "Other" } },
    ]);
    expect(index.keys.has(remoteSpeakerKey(rae))).toBe(true);
    expect(index.contacts.has(remoteSpeakerKey(rae))).toBe(false);
    // The same contact on two conversations is still them.
    const twice = speakerContactIndex([
      { ...rae, conversation: "conv-a", contact: { id: "c_rae", listId: "list_connections", displayName: "Rae" } },
      { ...rae, conversation: "conv-b", contact: { id: "c_rae", listId: "list_connections", displayName: "Rae" } },
    ]);
    expect(twice.contacts.get(remoteSpeakerKey(rae))?.id).toBe("c_rae");
  });
});
