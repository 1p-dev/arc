/**
 * Every write the contacts store makes that a page shows says which contacts
 * it touched (`contact-events.ts`), and a write that changed nothing says
 * nothing. Real store, in-memory SQLite.
 *
 * The cases that bite: a rename must reach an open page without a reload, so
 * each writer has to emit; and the ingress calls the store on every message, so
 * a known speaker whose face did not change must cost no event at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { type ContactsChange, emitContactsChanged, onContactsChanged } from "./contact-events.js";
import {
  addChannel,
  clearOperatorContactAvatarRef,
  CONNECTIONS_LIST_ID,
  createContact,
  deleteChannel,
  deleteContact,
  ensureChannelContact,
  getContact,
  listContacts,
  MAIN_LIST_ID,
  mergeContacts,
  setContactAvatarRef,
  setOperatorContactAvatarRef,
  updateChannel,
  updateContact,
} from "./contacts.js";

vi.mock("../../a2a/profile/avatar-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../a2a/profile/avatar-store.js")>();
  return { ...actual, removeA2aSharedAvatar: vi.fn(async () => undefined) };
});

let heard: string[][] = [];
let stop: () => void = () => {};

beforeEach(() => {
  setDbPathForTests(":memory:");
  heard = [];
  stop = onContactsChanged((change: ContactsChange) => heard.push([...change.ids]));
});

afterEach(() => {
  stop();
  closeDb();
  setDbPathForTests(null);
});

/** What was heard since the last call, and forget it. */
function take(): string[][] {
  const out = heard;
  heard = [];
  return out;
}

const FACE = "/__avatars__/shared/peer-0123456789abcdef0123456789abcdef01234567?v=1";

describe("contacts.changed from the store", () => {
  it("names the contact on create, rename, description and each channel write", () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external" });
    expect(take()).toEqual([[betsy.id]]);

    updateContact(betsy.id, { displayName: "Betsy Example" });
    updateContact(betsy.id, { description: "Buyer at Acme" });
    expect(take()).toEqual([[betsy.id], [betsy.id]]);

    const channel = addChannel({ contactId: betsy.id, channel: "email", address: "betsy@example.com" });
    updateChannel(channel.id, { verified: true, verifiedBy: "operator" });
    deleteChannel(channel.id);
    expect(take()).toEqual([[betsy.id], [betsy.id], [betsy.id]]);
  });

  it("names the contact when its picture changes, and says nothing when a peer shows the same face", async () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external" });
    take();

    await setContactAvatarRef(betsy.id, FACE);
    expect(take()).toEqual([[betsy.id]]);
    // The ingress's repeat: the same picture writes nothing and says nothing.
    await setContactAvatarRef(betsy.id, FACE);
    expect(take()).toEqual([]);

    setOperatorContactAvatarRef(betsy.id, "/__avatars__/shared/contact-abc?v=2");
    clearOperatorContactAvatarRef(betsy.id);
    expect(take()).toEqual([[betsy.id], [betsy.id]]);
    // Nothing of the operator's left to clear.
    clearOperatorContactAvatarRef(betsy.id);
    expect(take()).toEqual([]);
  });

  it("names both sides of a merge, and a deleted contact with the contacts merged into it", async () => {
    const first = createContact({ displayName: "Betsy (a)", kind: "external" });
    const second = createContact({ displayName: "Betsy (b)", kind: "external" });
    const third = createContact({ displayName: "Betsy (c)", kind: "external" });
    take();

    const merged = await mergeContacts({ from: first.id, into: second.id, by: "operator" });
    expect(merged.ok).toBe(true);
    expect(take()).toEqual([[first.id, second.id]]);

    await mergeContacts({ from: second.id, into: third.id, by: "operator" });
    take();
    expect(deleteContact(third.id)).toBe(true);
    const [deleted] = take();
    expect(deleted?.toSorted()).toEqual([first.id, second.id, third.id].toSorted());
  });

  it("names a speaker filed on first contact or upgraded, and nobody for a known one with nothing to change", async () => {
    const input = {
      channel: "a2a",
      address: "KEY1/subject-betsy",
      create: { displayName: "Betsy (max.example)", kind: "external" as const, isAgent: false },
      verified: false,
    };
    const created = await ensureChannelContact(input);
    expect(created.created).toBe(true);
    expect(take()).toEqual([[created.contactId]]);

    await ensureChannelContact(input);
    expect(take()).toEqual([]);

    await ensureChannelContact({ ...input, verified: true, verifiedBy: "platform" });
    expect(take()).toEqual([[created.contactId]]);
  });

  it("names a contact whose handle is issued on its first read", () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external" });
    getOrchestrationDb().prepare("UPDATE contacts SET handle = NULL WHERE id = ?").run(betsy.id);
    take();

    const read = getContact(betsy.id);
    expect(read?.handle).toMatch(/^c-/);
    expect(take()).toEqual([[betsy.id]]);
    getContact(betsy.id);
    expect(take()).toEqual([]);
  });

  it("drops blank and repeated ids, and sends nothing for none", () => {
    emitContactsChanged(["a", " a ", "", null, undefined, "b"]);
    emitContactsChanged([]);
    expect(take()).toEqual([["a", "b"]]);
  });
});

describe("listContacts with ids: a page's re-read of the contacts an event named", () => {
  it("reads just those contacts under the page's filters, leaves out a merged one, and matches nothing for none", async () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external", isAgent: false });
    const bot = createContact({ displayName: "Bot", kind: "external", isAgent: true });
    const other = createContact({ displayName: "Other", kind: "external" });
    const gone = createContact({ displayName: "Gone", kind: "external" });
    await mergeContacts({ from: gone.id, into: other.id, by: "operator" });

    const ids = (filter: Parameters<typeof listContacts>[0]) => listContacts(filter).map((row) => row.id);
    expect(ids({ listId: MAIN_LIST_ID, ids: [betsy.id, bot.id, gone.id] })).toEqual([betsy.id, bot.id]);
    // The page's own filter still applies: a contact renamed out of a search drops.
    expect(ids({ listId: MAIN_LIST_ID, ids: [betsy.id, bot.id], isAgent: true })).toEqual([bot.id]);
    expect(ids({ listId: MAIN_LIST_ID, ids: [betsy.id], query: "nobody" })).toEqual([]);
    // Another list's page does not see it.
    expect(ids({ listId: CONNECTIONS_LIST_ID, ids: [betsy.id] })).toEqual([]);
    expect(ids({ listId: MAIN_LIST_ID, ids: [] })).toEqual([]);
  });
});
