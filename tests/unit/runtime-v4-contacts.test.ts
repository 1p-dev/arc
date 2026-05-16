/**
 * Unit tests — runtime-v4 contacts directory.
 *
 * Exercises the data layer the v4 ask_human / notify_human paths
 * sit on top of. Verifies list-based partitioning, primary-per-(list,kind)
 * uniqueness, channel cascade-delete, and the reverse-lookup path
 * (findChannelByAddress) used by inbound enrichment + the gateway-
 * exposed flow.runtime.contacts.findByAddress verb.
 *
 * Note: workspace scoping was removed from contacts 2026-05-17.
 * Contacts are identified by id and grouped by listId only. The
 * `workspaceId` column / parameter still exists for back-compat
 * but is ignored by all reads. See
 * engram/inbox/2026-05-17-contacts-drop-workspace-scoping.md.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb } from "../../plugin/src/db.js";
import {
  DEFAULT_CONTACTS_WORKSPACE_ID,
  addChannel,
  createContact,
  deleteChannel,
  deleteContact,
  findChannelByAddress,
  getChannel,
  getContact,
  getPrimaryContact,
  listContactRefs,
  listContacts,
  updateChannel,
  updateContact,
} from "../../plugin/src/runtime-v4/contacts.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "v4-contacts-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true }); } catch { /* best effort */ }
});

const WS = DEFAULT_CONTACTS_WORKSPACE_ID;

describe("runtime-v4 contacts: directory CRUD", () => {
  it("createContact + getContact round-trip", () => {
    const created = createContact({
      workspaceId: WS,
      displayName: "Frank Smith",
      kind: "operator",
      isPrimary: true,
      metadata: { notes: "primary operator" },
    });
    expect(created.id).toMatch(/^contact_/);
    expect(created.kind).toBe("operator");
    expect(created.isPrimary).toBe(true);
    expect(created.metadata).toEqual({ notes: "primary operator" });
    expect(created.channels).toEqual([]); // no channel rows yet

    const fetched = getContact(created.id);
    expect(fetched).toEqual(created);
  });

  it("respects a caller-supplied stable id slug", () => {
    const c = createContact({
      id: "frank",
      workspaceId: WS,
      displayName: "Frank",
      kind: "operator",
    });
    expect(c.id).toBe("frank");
  });

  it("updateContact patches selected fields and updates timestamp", async () => {
    const c = createContact({ workspaceId: WS, displayName: "X", kind: "team" });
    await new Promise((r) => setTimeout(r, 10));
    const updated = updateContact(c.id, { displayName: "X2", isPrimary: true })!;
    expect(updated.displayName).toBe("X2");
    expect(updated.kind).toBe("team"); // unchanged
    expect(updated.isPrimary).toBe(true);
    expect(updated.updatedAt > c.updatedAt).toBe(true);
  });

  it("updateContact with metadata=null clears the JSON", () => {
    const c = createContact({
      workspaceId: WS,
      displayName: "X",
      kind: "team",
      metadata: { foo: "bar" },
    });
    const updated = updateContact(c.id, { metadata: null })!;
    expect(updated.metadata).toBeNull();
  });

  it("deleteContact cascades to channel rows", () => {
    const c = createContact({ workspaceId: WS, displayName: "X", kind: "external" });
    const ch = addChannel({
      contactId: c.id,
      channel: "telegram",
      address: "1234",
    });
    expect(getChannel(ch.id)).not.toBeNull();
    expect(deleteContact(c.id)).toBe(true);
    expect(getContact(c.id)).toBeNull();
    expect(getChannel(ch.id)).toBeNull(); // ON DELETE CASCADE
  });

  it("deleteContact returns false for unknown id", () => {
    expect(deleteContact("contact_missing")).toBe(false);
  });
});

describe("runtime-v4 contacts: listing + primary lookup", () => {
  it("listContacts filters by listId + kind + query (case-insensitive)", () => {
    createContact({ displayName: "Frank Smith", kind: "operator" });
    createContact({ displayName: "Alice Roe", kind: "customer" });
    createContact({ displayName: "Bob Roe", kind: "customer" });
    // Different list -- proves listId is now the partitioning axis.
    createContact({ listId: "list_other", displayName: "Frank Other", kind: "operator" });

    const mainList = listContacts({});
    expect(mainList.map((c) => c.displayName).sort()).toEqual(["Alice Roe", "Bob Roe", "Frank Smith"]);

    const customers = listContacts({ kind: "customer" });
    expect(customers).toHaveLength(2);

    const roes = listContacts({ query: "roe" });
    expect(roes.map((c) => c.displayName).sort()).toEqual(["Alice Roe", "Bob Roe"]);

    const otherList = listContacts({ listId: "list_other" });
    expect(otherList.map((c) => c.displayName)).toEqual(["Frank Other"]);
  });

  it("listContacts ignores workspaceId (deprecated; back-compat only)", () => {
    // 2026-05-17: workspace scoping removed. Passing workspaceId
    // should not partition results -- the param is silently dropped.
    createContact({ workspaceId: "alpha", displayName: "AlphaPerson", kind: "operator" });
    createContact({ workspaceId: "beta", displayName: "BetaPerson", kind: "operator" });

    const everyone = listContacts({ workspaceId: "alpha" });
    expect(everyone.map((c) => c.displayName).sort()).toEqual(["AlphaPerson", "BetaPerson"]);
  });

  it("listContacts orders primary first then by name", () => {
    createContact({ displayName: "Zoe", kind: "operator" });
    createContact({ displayName: "Alice", kind: "operator" });
    createContact({ displayName: "Frank", kind: "operator", isPrimary: true });
    const rows = listContacts({});
    expect(rows[0].displayName).toBe("Frank"); // primary
    expect(rows.slice(1).map((c) => c.displayName)).toEqual(["Alice", "Zoe"]);
  });

  it("listContactRefs returns the compact projection", () => {
    const c = createContact({ displayName: "Frank", kind: "operator" });
    const refs = listContactRefs({});
    expect(refs).toEqual([{ id: c.id, displayName: "Frank", kind: "operator", listId: "list_main" }]);
  });

  it("getPrimaryContact returns the primary for a kind", () => {
    createContact({ displayName: "Alice", kind: "operator" });
    createContact({ displayName: "Frank", kind: "operator", isPrimary: true });
    const primary = getPrimaryContact({}, "operator")!;
    expect(primary.displayName).toBe("Frank");
  });

  it("getPrimaryContact returns null when no primary exists", () => {
    createContact({ displayName: "Alice", kind: "operator" });
    expect(getPrimaryContact({}, "operator")).toBeNull();
  });

  it("enforces at-most-one primary per (listId, kind) via the partial unique index", () => {
    createContact({ displayName: "Frank", kind: "operator", isPrimary: true });
    expect(() => createContact({
      displayName: "Alice",
      kind: "operator",
      isPrimary: true,
    })).toThrow(); // partial unique idx_contacts_primary_per_list_kind
  });

  it("allows the same kind to have a primary in DIFFERENT lists", () => {
    // Frank is primary operator in list_main; Alice is primary operator
    // in a separate guest list. Both legal because the unique index is
    // (listId, kind), not just (kind).
    expect(() =>
      createContact({ displayName: "Frank", kind: "operator", isPrimary: true }),
    ).not.toThrow();
    expect(() =>
      createContact({ listId: "list_guest", displayName: "Alice", kind: "operator", isPrimary: true }),
    ).not.toThrow();
  });

  it("allows multiple primaries across different kinds in the same list", () => {
    expect(() => createContact({ displayName: "Op", kind: "operator", isPrimary: true })).not.toThrow();
    expect(() => createContact({ displayName: "Team", kind: "team", isPrimary: true })).not.toThrow();
  });
});

describe("runtime-v4 contacts: channel rows", () => {
  it("addChannel + getChannel + hydration via getContact.channels", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    const ch = addChannel({
      contactId: c.id,
      channel: "telegram",
      address: "1234",
      urgencies: ["normal", "critical"],
      priority: 5,
    });
    expect(ch.id).toMatch(/^cch_/);
    expect(ch.urgencies).toEqual(["normal", "critical"]);
    expect(ch.priority).toBe(5);
    expect(ch.verified).toBe(false);
    expect(ch.notifyVia).toBeNull();

    const hydrated = getContact(c.id)!;
    expect(hydrated.channels).toHaveLength(1);
    expect(hydrated.channels[0].id).toBe(ch.id);
  });

  it("UNIQUE(contactId, channel, address) prevents duplicate channel rows", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    addChannel({ contactId: c.id, channel: "telegram", address: "1234" });
    expect(() => addChannel({ contactId: c.id, channel: "telegram", address: "1234" })).toThrow();
    // Different address is fine.
    expect(() => addChannel({ contactId: c.id, channel: "telegram", address: "5678" })).not.toThrow();
  });

  it("updateChannel patches selected fields", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    const ch = addChannel({ contactId: c.id, channel: "telegram", address: "1234", priority: 0 });
    const updated = updateChannel(ch.id, { priority: 9, verified: true, urgencies: ["critical"] })!;
    expect(updated.priority).toBe(9);
    expect(updated.verified).toBe(true);
    expect(updated.urgencies).toEqual(["critical"]);
    expect(updated.address).toBe("1234"); // unchanged
  });

  it("deleteChannel removes a single row and leaves the contact intact", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    const ch = addChannel({ contactId: c.id, channel: "telegram", address: "1234" });
    expect(deleteChannel(ch.id)).toBe(true);
    expect(getChannel(ch.id)).toBeNull();
    expect(getContact(c.id)).not.toBeNull();
  });

  it("hydrated channels sort by priority desc then createdAt asc", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    addChannel({ contactId: c.id, channel: "telegram", address: "1", priority: 1 });
    addChannel({ contactId: c.id, channel: "email", address: "frank@example.com", priority: 9 });
    addChannel({ contactId: c.id, channel: "sms", address: "+1", priority: 5 });
    const hydrated = getContact(c.id)!;
    expect(hydrated.channels.map((r) => r.address)).toEqual([
      "frank@example.com",
      "+1",
      "1",
    ]);
  });
});

describe("runtime-v4 contacts: reverse lookup (findChannelByAddress)", () => {
  it("hits on exact (channel, address) match", () => {
    const c = createContact({ workspaceId: WS, displayName: "Alice", kind: "customer" });
    addChannel({ contactId: c.id, channel: "email", address: "alice@example.com" });
    const hit = findChannelByAddress({ channel: "email", address: "alice@example.com" });
    expect(hit?.contact.id).toBe(c.id);
    expect(hit?.channel.channel).toBe("email");
  });

  it("returns null on miss", () => {
    expect(findChannelByAddress({ channel: "email", address: "ghost@example.com" })).toBeNull();
  });

  it("account=null on the row matches inbound regardless of account string", () => {
    const c = createContact({ workspaceId: WS, displayName: "Alice", kind: "customer" });
    addChannel({ contactId: c.id, channel: "email", address: "alice@example.com", account: null });
    const hit = findChannelByAddress({
      channel: "email",
      address: "alice@example.com",
      account: "support@ours.com",
    });
    expect(hit?.contact.id).toBe(c.id);
  });

  it("when account is specified, account-bound rows match it", () => {
    const c = createContact({ workspaceId: WS, displayName: "Alice", kind: "customer" });
    addChannel({
      contactId: c.id,
      channel: "email",
      address: "alice@example.com",
      account: "support@ours.com",
    });
    const hit = findChannelByAddress({
      channel: "email",
      address: "alice@example.com",
      account: "support@ours.com",
    });
    expect(hit?.contact.id).toBe(c.id);
  });
});

describe("runtime-v4 contacts: DEFAULT_CONTACTS_WORKSPACE_ID", () => {
  it("exposes the expected v1 single-tenant constant", () => {
    expect(DEFAULT_CONTACTS_WORKSPACE_ID).toBe("default");
  });
});
