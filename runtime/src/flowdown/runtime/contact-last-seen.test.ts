/**
 * When a contact was last heard from (`lastSeenAt`), and the list sorted by
 * it. Real store, in-memory SQLite.
 *
 * The cases that bite: the ingress calls the writer on every message, so a
 * speaker heard from within the minute must cost no write at all, and two
 * messages at once must write once; and "last seen" is not an edit, so it
 * never moves the "last changed" sort and never tells the pages it changed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { onContactsChanged } from "./contact-events.js";
import {
  CONTACT_LAST_SEEN_WRITE_THROTTLE_MS,
  createContact,
  getContact,
  listContacts,
  MAIN_LIST_ID,
  touchContactLastSeen,
} from "./contacts.js";

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

const T0 = Date.parse("2026-09-24T10:00:00.000Z");

function storedLastSeen(id: string): unknown {
  return (
    getOrchestrationDb().prepare("SELECT lastSeenAt FROM contacts WHERE id = ?").get(id) as { lastSeenAt?: unknown }
  )?.lastSeenAt;
}

describe("touchContactLastSeen", () => {
  it("stamps a contact nobody has heard from, and leaves a stamp inside the minute alone", async () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external" });
    expect(getContact(betsy.id)).not.toHaveProperty("lastSeenAt");

    expect(await touchContactLastSeen(betsy.id, undefined, T0)).toBe(true);
    expect(getContact(betsy.id)?.lastSeenAt).toBe(new Date(T0).toISOString());

    // The caller's read says it is fresh: nothing is written.
    const inside = T0 + CONTACT_LAST_SEEN_WRITE_THROTTLE_MS - 1;
    expect(await touchContactLastSeen(betsy.id, new Date(T0).toISOString(), inside)).toBe(false);
    expect(storedLastSeen(betsy.id)).toBe(new Date(T0).toISOString());

    const after = T0 + CONTACT_LAST_SEEN_WRITE_THROTTLE_MS;
    expect(await touchContactLastSeen(betsy.id, new Date(T0).toISOString(), after)).toBe(true);
    expect(storedLastSeen(betsy.id)).toBe(new Date(after).toISOString());
  });

  it("writes once for two messages at once, whatever each caller read", async () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external" });
    // Both read "never seen"; the lock sees the first one's stamp.
    const results = await Promise.all([
      touchContactLastSeen(betsy.id, null, T0),
      touchContactLastSeen(betsy.id, null, T0 + 1_000),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(storedLastSeen(betsy.id)).toBe(new Date(T0).toISOString());
  });

  it("corrects a stamp from a clock that ran ahead", async () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external" });
    const ahead = new Date(T0 + 60 * 60_000).toISOString();
    getOrchestrationDb().prepare("UPDATE contacts SET lastSeenAt = ? WHERE id = ?").run(ahead, betsy.id);
    expect(await touchContactLastSeen(betsy.id, ahead, T0)).toBe(true);
    expect(storedLastSeen(betsy.id)).toBe(new Date(T0).toISOString());
  });

  it("is not an edit: the last changed time stays and no page is told", async () => {
    const betsy = createContact({ displayName: "Betsy", kind: "external" });
    const heard: string[][] = [];
    const stop = onContactsChanged((change) => heard.push([...change.ids]));
    try {
      await touchContactLastSeen(betsy.id, undefined, T0);
    } finally {
      stop();
    }
    expect(heard).toEqual([]);
    expect(getContact(betsy.id)?.updatedAt).toBe(betsy.updatedAt);
  });
});

describe("the last seen sort", () => {
  it("puts the contact heard from most recently first, and everybody never heard from after, by name", async () => {
    const amy = createContact({ displayName: "Amy", kind: "external" });
    const bob = createContact({ displayName: "Bob", kind: "external" });
    const cat = createContact({ displayName: "Cat", kind: "external" });
    const dan = createContact({ displayName: "Dan", kind: "external" });
    await touchContactLastSeen(cat.id, undefined, T0);
    await touchContactLastSeen(amy.id, undefined, T0 + 5 * 60_000);

    const names = listContacts({ listId: MAIN_LIST_ID, sort: "lastSeen" }).map((row) => row.displayName);
    expect(names).toEqual(["Amy", "Cat", "Bob", "Dan"]);
    expect(dan.id).toBeTruthy();
    expect(bob.id).toBeTruthy();
  });
});
