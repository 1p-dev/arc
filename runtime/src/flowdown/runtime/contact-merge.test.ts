/**
 * Merging two contacts into one (`mergeContacts`): the same person seen
 * through two channels, linked by the operator or an agent. Real store,
 * in-memory SQLite.
 *
 * The cases that bite: a merged contact's id or handle must keep naming
 * somebody (chats hold it and are never rewritten), a merge must never leave a
 * chain two hops deep, and a refusal must write nothing at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  addChannel,
  CONTACT_NOTES_MAX_LENGTH,
  countContacts,
  createContact,
  createContactList,
  deleteContact,
  deleteContactList,
  getContact,
  getPrimaryContact,
  listContacts,
  MAIN_LIST_ID,
  mergeContacts,
  readContactModelLabel,
  resolveContactRef,
  setContactAvatarRef,
  setOperatorContactAvatarRef,
  updateContact,
} from "./contacts.js";

const removed = vi.hoisted(() => [] as string[]);
vi.mock("../../a2a/profile/avatar-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../a2a/profile/avatar-store.js")>();
  return {
    ...actual,
    removeA2aSharedAvatar: vi.fn(async (key: string) => {
      removed.push(key);
    }),
  };
});

beforeEach(() => {
  setDbPathForTests(":memory:");
  removed.length = 0;
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

function rawRow(id: string): Record<string, unknown> | undefined {
  return getOrchestrationDb().prepare("SELECT * FROM contacts WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
}

function remote(id: string, displayName: string) {
  createContactList({ id: "list_connections", name: "Connections" });
  return createContact({ id, listId: "list_connections", displayName, kind: "external" });
}

describe("a merge moves everything onto the target", () => {
  it("moves the channels into the target's list, hides the merged contact, and resolves its id and handle to the target", async () => {
    const betsy = remote("betsy-remote", "Betsy (acme)");
    addChannel({
      contactId: betsy.id,
      channel: "a2a",
      address: "key1/subject1",
      verified: true,
      verifiedBy: "platform",
    });
    const target = createContact({ id: "betsy", displayName: "Betsy Example", kind: "customer" });
    addChannel({ contactId: target.id, channel: "email", address: "betsy@example.com" });

    const result = await mergeContacts({ from: betsy.handle, into: target.id, by: "operator" });

    expect(result).toMatchObject({ ok: true, movedChannels: 1, droppedChannels: 0 });
    const merged = getContact(target.id)!;
    // The target's own channels keep their places; a moved one goes after them (#680, N-05).
    expect(merged.channels.map((row) => [row.channel, row.listId, row.contactId])).toEqual([
      ["email", MAIN_LIST_ID, target.id],
      ["a2a", MAIN_LIST_ID, target.id],
    ]);
    // Hidden from every list, count and search, in either list.
    expect(listContacts({ listId: "list_connections" })).toEqual([]);
    expect(listContacts({ listId: MAIN_LIST_ID }).map((row) => row.id)).toEqual([target.id]);
    expect(countContacts({ listId: MAIN_LIST_ID })).toBe(1);
    expect(listContacts({ listId: MAIN_LIST_ID, query: "acme" })).toEqual([]);
    // Kept as a tombstone, in the target's list, pointing at it.
    expect(rawRow(betsy.id)).toMatchObject({ mergedInto: target.id, listId: MAIN_LIST_ID });
    // Its id and handle name the target.
    expect(resolveContactRef(betsy.id)).toBe(target.id);
    expect(resolveContactRef(betsy.handle)).toBe(target.id);
    expect(getContact(betsy.id)?.id).toBe(target.id);
    // A chat's old participant row (the merged id and its channel) draws the target.
    const channelId = merged.channels.find((row) => row.channel === "a2a")!.id;
    expect(readContactModelLabel(betsy.id, channelId)).toEqual({
      handle: target.handle,
      displayName: "Betsy Example",
      isAgent: false,
      verified: true,
    });
  });

  it("keeps one copy of an address both hold: the verified one", async () => {
    const from = remote("a", "A");
    const into = createContact({ id: "b", displayName: "B", kind: "customer" });
    const verified = addChannel({
      contactId: from.id,
      channel: "sms",
      address: "+15550100",
      verified: true,
      verifiedBy: "operator",
    });
    const plain = addChannel({ contactId: into.id, channel: "sms", address: "+15550100", priority: 3 });

    const result = await mergeContacts({ from: from.id, into: into.id, by: "operator" });

    expect(result).toMatchObject({ ok: true, movedChannels: 1, droppedChannels: 1 });
    expect(getContact(into.id)!.channels.map((row) => [row.id, row.verified])).toEqual([[verified.id, true]]);
    expect(plain.id).not.toBe(verified.id);
  });

  it("keeps the target's copy when neither or both are verified", async () => {
    const from = remote("a", "A");
    const into = createContact({ id: "b", displayName: "B", kind: "customer" });
    addChannel({ contactId: from.id, channel: "email", address: "x@example.com" });
    const kept = addChannel({ contactId: into.id, channel: "email", address: "x@example.com" });

    expect(await mergeContacts({ from: from.id, into: into.id, by: "operator" })).toMatchObject({
      ok: true,
      movedChannels: 0,
      droppedChannels: 1,
    });
    expect(getContact(into.id)!.channels.map((row) => row.id)).toEqual([kept.id]);
  });

  it("unites the tags, appends the notes and description under a merged-from line, and records who merged", async () => {
    const from = createContact({
      id: "a",
      displayName: "Betsy (acme)",
      kind: "external",
      description: "Buyer at Acme",
      metadata: { notes: "Prefers mornings." },
      tags: ["vip", "acme"],
    });
    const into = createContact({
      id: "b",
      displayName: "Betsy Example",
      kind: "customer",
      metadata: { notes: "Met at the fair.", timezone: "Europe/London" },
      tags: ["customer", "vip"],
    });

    const result = await mergeContacts({ from: from.id, into: into.id, by: "agent:main" });

    expect(result.ok).toBe(true);
    const merged = getContact(into.id)!;
    expect(merged.tags).toEqual(["customer", "vip", "acme"]);
    expect(merged.metadata).toMatchObject({
      timezone: "Europe/London",
      notes: `Met at the fair.\n\nMerged from Betsy (acme) (${from.handle})\nBuyer at Acme\nPrefers mornings.`,
      mergedFrom: [{ id: from.id, handle: from.handle, displayName: "Betsy (acme)" }],
      mergedAt: expect.any(String),
      mergedBy: "agent:main",
    });
  });

  it("keeps the target's picture, and takes the merged contact's with who filed it when the target has none", async () => {
    const withFace = createContact({ id: "face", displayName: "Face", kind: "external" });
    setOperatorContactAvatarRef(withFace.id, "/__avatars__/shared/contact-face.webp?v=1");
    const bare = createContact({ id: "bare", displayName: "Bare", kind: "customer" });
    const peerFace = createContact({ id: "peer", displayName: "Peer", kind: "external" });
    await setContactAvatarRef(peerFace.id, "/__avatars__/shared/peer.webp?v=2");
    const target = createContact({ id: "target", displayName: "Target", kind: "customer" });
    setOperatorContactAvatarRef(target.id, "/__avatars__/shared/contact-target.webp?v=3");

    await mergeContacts({ from: withFace.id, into: bare.id, by: "operator" });
    expect(getContact(bare.id)).toMatchObject({
      avatarRef: "/__avatars__/shared/contact-face.webp?v=1",
      avatarSource: "operator",
    });
    // Taken: the upload is the target's picture now, so it is not removed.
    expect(removed).toEqual([]);

    await mergeContacts({ from: peerFace.id, into: target.id, by: "operator" });
    expect(getContact(target.id)).toMatchObject({
      avatarRef: "/__avatars__/shared/contact-target.webp?v=3",
      avatarSource: "operator",
    });
  });

  it("removes the merged contact's own upload when the target keeps its picture", async () => {
    const from = createContact({ id: "from", displayName: "From", kind: "external" });
    setOperatorContactAvatarRef(from.id, "/__avatars__/shared/contact-from.webp?v=1");
    const into = createContact({ id: "into", displayName: "Into", kind: "customer" });
    setOperatorContactAvatarRef(into.id, "/__avatars__/shared/contact-into.webp?v=1");

    await mergeContacts({ from: from.id, into: into.id, by: "operator" });

    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatch(/^contact-[0-9a-f]{40}$/);
  });

  it("carries the connection a remote contact arrived over when the target has none, so a moved channel still names it", async () => {
    const from = createContact({
      id: "from",
      displayName: "Rae (acme)",
      kind: "external",
      metadata: { claimedName: "Rae", connection: { channel: "a2a", name: "acme" } },
    });
    const into = createContact({ id: "into", displayName: "Rae Example", kind: "customer" });
    await mergeContacts({ from: from.id, into: into.id, by: "operator" });
    expect(getContact(into.id)!.metadata).toMatchObject({
      claimedName: "Rae",
      connection: { channel: "a2a", name: "acme" },
    });
  });

  it("collapses chains: what was merged into the merged contact now points at the target", async () => {
    const first = createContact({ id: "first", displayName: "First", kind: "external" });
    const middle = createContact({ id: "middle", displayName: "Middle", kind: "external" });
    const last = createContact({ id: "last", displayName: "Last", kind: "customer" });

    await mergeContacts({ from: first.id, into: middle.id, by: "operator" });
    await mergeContacts({ from: middle.id, into: last.id, by: "operator" });

    expect(rawRow(first.id)).toMatchObject({ mergedInto: last.id });
    expect(resolveContactRef(first.handle)).toBe(last.id);
    expect(getContact(first.id)?.id).toBe(last.id);
    const history = (getContact(last.id)?.metadata?.mergedFrom ?? []) as Array<{ id: string }>;
    expect(history.map((row) => row.id)).toEqual([middle.id, first.id]);
  });

  it("never leaves a primary behind: the merged contact stops being one", async () => {
    createContactList({ id: "list_b", name: "B" });
    const primary = createContact({ id: "p", listId: "list_b", displayName: "P", kind: "customer", isPrimary: true });
    const into = createContact({ id: "into", displayName: "Into", kind: "customer", isPrimary: true });
    expect((await mergeContacts({ from: primary.id, into: into.id, by: "operator" })).ok).toBe(true);
    expect(rawRow(primary.id)).toMatchObject({ isPrimary: 0 });
    expect(getPrimaryContact({ listId: "list_b" }, "customer")).toBeNull();
  });
});

describe("a merge is refused, writing nothing", () => {
  function snapshot() {
    const db = getOrchestrationDb();
    return {
      contacts: db.prepare("SELECT * FROM contacts ORDER BY id").all(),
      channels: db.prepare("SELECT * FROM contact_channels ORDER BY id").all(),
    };
  }

  it("for the same contact on both sides", async () => {
    const one = createContact({ id: "one", displayName: "One", kind: "customer" });
    expect(await mergeContacts({ from: one.id, into: one.handle, by: "operator" })).toMatchObject({
      ok: false,
      error: "same_contact",
    });
  });

  it("for the operator's card, in either direction", async () => {
    const card = createContact({ id: "me", displayName: "Me", kind: "operator", isPrimary: true });
    const other = createContact({ id: "other", displayName: "Other", kind: "customer" });
    const before = snapshot();
    expect(await mergeContacts({ from: card.id, into: other.id, by: "operator" })).toMatchObject({
      ok: false,
      error: "operator_card_protected",
    });
    expect(await mergeContacts({ from: other.id, into: card.id, by: "operator" })).toMatchObject({
      ok: false,
      error: "operator_card_protected",
    });
    expect(snapshot()).toEqual(before);
  });

  it("for a side already merged, target or source", async () => {
    const a = createContact({ id: "a", displayName: "A", kind: "customer" });
    const b = createContact({ id: "b", displayName: "B", kind: "customer" });
    const c = createContact({ id: "c", displayName: "C", kind: "customer" });
    await mergeContacts({ from: a.id, into: b.id, by: "operator" });
    const before = snapshot();
    expect(await mergeContacts({ from: c.id, into: a.id, by: "operator" })).toMatchObject({
      ok: false,
      error: "already_merged",
    });
    expect(await mergeContacts({ from: a.handle, into: c.id, by: "operator" })).toMatchObject({
      ok: false,
      error: "already_merged",
    });
    expect(snapshot()).toEqual(before);
  });

  it("for notes that would pass the cap, rather than cutting them", async () => {
    const from = createContact({
      id: "from",
      displayName: "From",
      kind: "customer",
      metadata: { notes: "x".repeat(CONTACT_NOTES_MAX_LENGTH / 2) },
    });
    addChannel({ contactId: from.id, channel: "email", address: "from@example.com" });
    const into = createContact({
      id: "into",
      displayName: "Into",
      kind: "customer",
      metadata: { notes: "y".repeat(CONTACT_NOTES_MAX_LENGTH / 2) },
    });
    const before = snapshot();
    expect(await mergeContacts({ from: from.id, into: into.id, by: "operator" })).toMatchObject({
      ok: false,
      error: "notes_too_long",
    });
    expect(snapshot()).toEqual(before);
  });

  it("for an address another contact in the target's list already holds, rolling back the channels it had moved", async () => {
    createContactList({ id: "list_b", name: "B" });
    const from = createContact({ id: "from", listId: "list_b", displayName: "From", kind: "customer" });
    addChannel({ contactId: from.id, channel: "email", address: "a@example.com" });
    addChannel({ contactId: from.id, channel: "email", address: "taken@example.com" });
    const into = createContact({ id: "into", displayName: "Into", kind: "customer" });
    const holder = createContact({ id: "holder", displayName: "Holder", kind: "customer" });
    addChannel({ contactId: holder.id, channel: "email", address: "taken@example.com" });
    const before = snapshot();
    expect(await mergeContacts({ from: from.id, into: into.id, by: "operator" })).toMatchObject({
      ok: false,
      error: "address_in_use",
    });
    expect(snapshot()).toEqual(before);
  });

  it("for a contact nobody has", async () => {
    const one = createContact({ id: "one", displayName: "One", kind: "customer" });
    expect(await mergeContacts({ from: "nobody", into: one.id, by: "operator" })).toMatchObject({
      ok: false,
      error: "not_found",
    });
  });
});

describe("after a merge, the merged id names the target everywhere", () => {
  it("adds a channel and updates through the merged id onto the target", async () => {
    const from = createContact({ id: "from", displayName: "From", kind: "external" });
    const into = createContact({ id: "into", displayName: "Into", kind: "customer" });
    await mergeContacts({ from: from.id, into: into.id, by: "operator" });

    const channel = addChannel({ contactId: from.id, channel: "email", address: "later@example.com" });
    expect(channel.contactId).toBe(into.id);
    expect(updateContact(from.id, { displayName: "Renamed" })?.id).toBe(into.id);
    expect(getContact(into.id)?.displayName).toBe("Renamed");
    expect(rawRow(from.id)).toMatchObject({ displayName: "From" });
  });

  it("takes the tombstones with the target when it moves list or is deleted", async () => {
    createContactList({ id: "list_b", name: "B" });
    const from = createContact({ id: "from", displayName: "From", kind: "external" });
    const into = createContact({ id: "into", displayName: "Into", kind: "customer" });
    await mergeContacts({ from: from.id, into: into.id, by: "operator" });

    updateContact(into.id, { listId: "list_b" });
    expect(rawRow(from.id)).toMatchObject({ listId: "list_b" });

    expect(deleteContact(into.id)).toBe(true);
    expect(rawRow(from.id)).toBeUndefined();
    expect(resolveContactRef(from.handle)).toBeNull();
    expect(deleteContactList("list_b")).toBe(true);
  });

  it("finds a contact by its handle in a search", () => {
    const one = createContact({ id: "one", displayName: "Somebody", kind: "customer" });
    expect(listContacts({ listId: MAIN_LIST_ID, query: one.handle }).map((row) => row.id)).toEqual([one.id]);
  });
});
