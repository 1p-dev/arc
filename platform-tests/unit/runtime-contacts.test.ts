/**
 * Unit tests — runtime contacts directory.
 *
 * Exercises the data layer the v4 ask_human / notify_human paths
 * sit on top of. Verifies list-based partitioning, primary-per-(list,kind)
 * uniqueness, channel cascade-delete, and the reverse-lookup path
 * (findChannelByAddress) used by inbound enrichment + the runtime-
 * exposed flow.runtime.contacts.findByAddress verb.
 *
 * Note: workspace scoping was removed from contacts 2026-05-17.
 * Contacts are identified by id and grouped by listId only. The
 * `workspaceId` column / parameter still exists for back-compat
 * but is ignored by all reads. See
 * engram/inbox/2026-05-17-contacts-drop-workspace-scoping.md.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  ContactChannelAddressInUseError,
  DEFAULT_CONTACTS_WORKSPACE_ID,
  MAIN_LIST_ID,
  SelfRegisteredChannelError,
  addChannel,
  countContacts,
  createContact,
  createContactList,
  deleteChannel,
  deleteContact,
  deleteContactList,
  findChannelByAddress,
  getChannel,
  getContact,
  getContactList,
  getContactListByName,
  getPrimaryContact,
  listAllContacts,
  listContactCardChannelRows,
  listContactLists,
  listContactRefs,
  listContacts,
  reorderChannels,
  updateChannel,
  updateContact,
  updateContactList,
} from "../../runtime/src/flowdown/runtime/contacts.js";
import { listOperatorCardChannelRows } from "../../runtime/src/flowdown/runtime/operator-card.js";
import { createContactListsManageTool } from "../../runtime/src/gateway/player-one-registrations/runtime/contactsAgentTools.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../runtime/src/notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  setOrchestrationDbPathForTests as setDbPathForTests,
  closeOrchestrationDb as closeDb,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { bulkMembership, createProject, setSessionProjectId } from "../../runtime/src/projects/store.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "v4-contacts-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  setPlayerOneDbPathForTests(nodePath.join(dir, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const WS = DEFAULT_CONTACTS_WORKSPACE_ID;

describe("runtime contacts: directory CRUD", () => {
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

describe("runtime contacts: project-linked lists", () => {
  it("assigns a new contact list to the requested projects", () => {
    const created = createContactList({
      id: "list_project",
      name: "Project contacts",
      projectIds: ["00000000-0000-0000-0000-000000000000"],
    });

    expect(getContactList(created.id)).toEqual(created);
    expect(bulkMembership("contact_list")[created.id]).toEqual(["00000000-0000-0000-0000-000000000000"]);
  });

  it("removes contact-list memberships when the list is deleted", () => {
    const created = createContactList({ id: "list_disposable", name: "Disposable" });
    expect(bulkMembership("contact_list")[created.id]).toBeDefined();

    expect(deleteContactList(created.id)).toBe(true);
    expect(getContactList(created.id)).toBeNull();
    expect(bulkMembership("contact_list")[created.id]).toBeUndefined();
  });

  // The agent tool files a new list in the calling chat's Project and has no
  // parameter to place it elsewhere (#629). The UI creates lists through the
  // `contacts.lists.create` RPC instead, which still carries the operator's
  // selected Project, so this cut does not touch it.
  it("files an agent-created list in the calling chat's Project, ignoring a project_id", async () => {
    const here = createProject({ name: "Contacts Here" }).id;
    const elsewhere = createProject({ name: "Contacts Elsewhere" }).id;
    const sessionKey = "agent:main:aa:contacts-chat";
    setSessionProjectId(sessionKey, here);

    const result = (await createContactListsManageTool(undefined, sessionKey).execute("t", {
      action: "create",
      id: "list_from_agent",
      name: "Agent list",
      project_id: elsewhere,
    })) as { status: string };

    expect(result.status).toBe("ok");
    expect(bulkMembership("contact_list")["list_from_agent"]).toEqual([here]);
  });

  it("does not link individual contacts", () => {
    createContactList({ id: "list_people", name: "People" });
    const contact = createContact({
      id: "contact_project_boundary",
      listId: "list_people",
      displayName: "Project member",
      kind: "team",
    });

    expect(bulkMembership("contact_list")["list_people"]).toBeDefined();
    expect(bulkMembership("contact_list")[contact.id]).toBeUndefined();
  });
});

describe("runtime contacts: listing + primary lookup", () => {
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
    expect(() =>
      createContact({
        displayName: "Alice",
        kind: "operator",
        isPrimary: true,
      }),
    ).toThrow(); // partial unique idx_contacts_primary_per_list_kind
  });

  it("allows the same kind to have a primary in DIFFERENT lists", () => {
    // Frank is primary operator in list_main; Alice is primary operator
    // in a separate guest list. Both legal because the unique index is
    // (listId, kind), not just (kind).
    expect(() => createContact({ displayName: "Frank", kind: "operator", isPrimary: true })).not.toThrow();
    expect(() =>
      createContact({ listId: "list_guest", displayName: "Alice", kind: "operator", isPrimary: true }),
    ).not.toThrow();
  });

  it("allows multiple primaries across different kinds in the same list", () => {
    expect(() => createContact({ displayName: "Op", kind: "operator", isPrimary: true })).not.toThrow();
    expect(() => createContact({ displayName: "Team", kind: "team", isPrimary: true })).not.toThrow();
  });
});

describe("runtime contacts: paged retrieval (countContacts / listAllContacts / paging)", () => {
  // Seed N team contacts in list_main. Names zero-padded so ORDER BY
  // displayName is deterministic across pages.
  function seedTeam(n: number, listId?: string) {
    for (let i = 0; i < n; i++) {
      const idx = String(i).padStart(3, "0");
      createContact({
        id: `m_${idx}${listId ? "_" + listId : ""}`,
        listId,
        displayName: `Member ${idx}`,
        kind: "team",
      });
    }
  }

  it("countContacts counts the listId/kind/query predicate", () => {
    seedTeam(7);
    createContact({ displayName: "An Operator", kind: "operator" });
    createContact({ listId: "list_other", displayName: "Elsewhere", kind: "team" });
    expect(countContacts({})).toBe(8); // 7 team + 1 operator in list_main
    expect(countContacts({ kind: "team" })).toBe(7);
    expect(countContacts({ listId: "list_other" })).toBe(1);
    expect(countContacts({ kind: "team", query: "member 00" })).toBe(7); // "Member 000".."006" all match "member 00"
    expect(countContacts({ kind: "team", query: "member 005" })).toBe(1);
  });

  it("listContacts pages with limit+offset, no overlap, covers every row", () => {
    seedTeam(12);
    const page1 = listContacts({ kind: "team", limit: 5, offset: 0 });
    const page2 = listContacts({ kind: "team", limit: 5, offset: 5 });
    const page3 = listContacts({ kind: "team", limit: 5, offset: 10 });
    expect(page1).toHaveLength(5);
    expect(page2).toHaveLength(5);
    expect(page3).toHaveLength(2);
    const all = [...page1, ...page2, ...page3].map((c) => c.id);
    expect(new Set(all).size).toBe(12); // no overlap
    expect(all).toEqual([...all].sort()); // deterministic ascending order
  });

  it("hasMore math: offset + returned < total signals another page", () => {
    seedTeam(12);
    const total = countContacts({ kind: "team" });
    expect(total).toBe(12);
    const page = listContacts({ kind: "team", limit: 5, offset: 0 });
    expect(0 + page.length < total).toBe(true); // hasMore
    const last = listContacts({ kind: "team", limit: 5, offset: 10 });
    expect(10 + last.length < total).toBe(false); // no more
  });

  it("listAllContacts returns every member across internal page boundaries", () => {
    seedTeam(23); // > one 500 page is overkill; cross the 5-row boundary instead
    const all = listAllContacts({ kind: "team" });
    expect(all).toHaveLength(23);
    expect(new Set(all.map((c) => c.id)).size).toBe(23);
  });

  it("listAllContacts respects the max cap", () => {
    seedTeam(10);
    const capped = listAllContacts({ kind: "team" }, 4);
    expect(capped).toHaveLength(4);
  });

  it("tag filter is applied BEFORE the slice (paging over tagged results is correct)", () => {
    // 6 tagged 'vip', interleaved with 6 untagged. A naive slice-then-filter
    // would drop tagged rows that fall outside the first page window.
    for (let i = 0; i < 6; i++) {
      createContact({
        id: `vip_${i}`,
        displayName: `VIP ${String(i).padStart(2, "0")}`,
        kind: "customer",
        tags: ["vip"],
      });
      createContact({ id: `plain_${i}`, displayName: `Plain ${String(i).padStart(2, "0")}`, kind: "customer" });
    }
    const page1 = listContacts({ kind: "customer", tags: ["vip"], limit: 4, offset: 0 });
    const page2 = listContacts({ kind: "customer", tags: ["vip"], limit: 4, offset: 4 });
    expect(page1).toHaveLength(4);
    expect(page2).toHaveLength(2);
    const ids = [...page1, ...page2].map((c) => c.id);
    expect(new Set(ids).size).toBe(6);
    expect(ids.every((id) => id.startsWith("vip_"))).toBe(true);
  });
});

describe("runtime contacts: channel rows", () => {
  afterEach(() => {
    clearNotificationChannelsForTests();
  });

  it("addChannel + getChannel + hydration via getContact.channels stores rollback-only urgencies/priority and assigns sequential position", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    const ch = addChannel({
      contactId: c.id,
      channel: "telegram",
      address: "1234",
      label: "personal",
      targetMetadata: { note: "primary" },
      urgencies: ["normal", "critical"],
      priority: 5,
    });
    expect(ch.id).toMatch(/^cch_/);
    // D10 / N-05: rollback-only urgencies/priority stay '[]' / 0 on new rows; position & label/targetMetadata are authoritative.
    expect(ch.urgencies).toEqual([]);
    expect(ch.priority).toBe(0);
    expect(ch.position).toBe(0);
    expect(ch.label).toBe("personal");
    expect(ch.targetMetadata).toEqual({ note: "primary" });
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

  it("updateChannel patches selected fields (label, targetMetadata, verified) while ignoring legacy priority/urgencies", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    const ch = addChannel({ contactId: c.id, channel: "telegram", address: "1234" });
    const updated = updateChannel(ch.id, {
      priority: 9,
      verified: true,
      urgencies: ["critical"],
      label: "work",
      targetMetadata: { thread: "t1" },
    })!;
    expect(updated.priority).toBe(0);
    expect(updated.urgencies).toEqual([]);
    expect(updated.verified).toBe(true);
    expect(updated.label).toBe("work");
    expect(updated.targetMetadata).toEqual({ thread: "t1" });
    expect(updated.address).toBe("1234"); // unchanged
  });

  it("deleteChannel removes a single row and leaves the contact intact", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    const ch = addChannel({ contactId: c.id, channel: "telegram", address: "1234" });
    expect(deleteChannel(ch.id)).toBe(true);
    expect(getChannel(ch.id)).toBeNull();
    expect(getContact(c.id)).not.toBeNull();
  });

  it("hydrated channels sort by explicit position and reorderChannels updates row order", () => {
    const c = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator" });
    const ch1 = addChannel({ contactId: c.id, channel: "telegram", address: "1", priority: 1 });
    const ch2 = addChannel({ contactId: c.id, channel: "email", address: "frank@example.com", priority: 9 });
    const ch3 = addChannel({ contactId: c.id, channel: "sms", address: "+1", priority: 5 });
    expect(getContact(c.id)!.channels.map((r) => r.address)).toEqual(["1", "frank@example.com", "+1"]);

    const reordered = reorderChannels(c.id, [ch2.id, ch3.id, ch1.id])!;
    expect(reordered.map((r) => r.address)).toEqual(["frank@example.com", "+1", "1"]);
    expect(reordered.map((r) => r.position)).toEqual([0, 1, 2]);
    expect(getContact(c.id)!.channels.map((r) => r.address)).toEqual(["frank@example.com", "+1", "1"]);
  });

  it("synthesises self-registered rows on the operator card, allows reordering them, and refuses manual add/update/delete", () => {
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => false,
        emitAlert: () => {},
      }),
    );
    const op = createContact({ workspaceId: WS, displayName: "Frank", kind: "operator", isPrimary: true });
    const tg = addChannel({ contactId: op.id, channel: "telegram", address: "1234" });

    const before = listOperatorCardChannelRows();
    expect(before.map((r) => ({ id: r.id, channel: r.channel, self: r.selfRegistered }))).toEqual([
      { id: tg.id, channel: "telegram", self: false },
      { id: "self:in-app", channel: "in-app", self: true },
    ]);

    // Manual add/update/delete on self-registered channel is refused cleanly.
    expect(() => addChannel({ contactId: op.id, channel: "in-app", address: "x" })).toThrow(SelfRegisteredChannelError);
    expect(() => updateChannel("self:in-app", { address: "x" })).toThrow(SelfRegisteredChannelError);
    expect(() => deleteChannel("self:in-app")).toThrow(SelfRegisteredChannelError);

    // Reordering persists an order marker row for in-app at position 0.
    const after = reorderChannels(op.id, ["self:in-app", tg.id])!;
    expect(after.map((r) => ({ channel: r.channel, pos: r.position, self: r.selfRegistered }))).toEqual([
      { channel: "in-app", pos: 0, self: true },
      { channel: "telegram", pos: 1, self: false },
    ]);
    const persistedMarkerId = after[0].id;
    expect(persistedMarkerId).toMatch(/^cch_/);
    expect(() => updateChannel(persistedMarkerId, { label: "nope" })).toThrow(SelfRegisteredChannelError);
    expect(() => deleteChannel(persistedMarkerId)).toThrow(SelfRegisteredChannelError);
    expect(listContactCardChannelRows(op.id).map((r) => r.channel)).toEqual(["in-app", "telegram"]);
  });
});

describe("runtime contacts: reverse lookup (findChannelByAddress)", () => {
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

describe("runtime contacts: DEFAULT_CONTACTS_WORKSPACE_ID", () => {
  it("exposes the expected v1 single-tenant constant", () => {
    expect(DEFAULT_CONTACTS_WORKSPACE_ID).toBe("default");
  });
});

/**
 * The contact-list surface the directory UI and the `contact_lists_manage`
 * tool sit on. `updateContactList`, `getContactListByName`, `listContactLists`
 * and `MAIN_LIST_ID` had no test naming them, and neither did the typed
 * address-collision error the channel writer throws (chunk 17, series 17c).
 */
describe("runtime contacts: the contact-list surface", () => {
  it("seeds the main list under a stable id every other default depends on", () => {
    expect(MAIN_LIST_ID).toBe("list_main");
    // Seeded on first touch of the store, not created by the caller.
    expect(getContactList(MAIN_LIST_ID)).not.toBeNull();
  });

  it("updateContactList patches name and description independently", () => {
    const list = createContactList({ name: "Finance", description: "money people" });

    const renamed = updateContactList(list.id, { name: "Finance Team" })!;
    expect(renamed.name).toBe("Finance Team");
    // An omitted key leaves the field alone; only an explicit value changes it.
    expect(renamed.description).toBe("money people");

    const cleared = updateContactList(list.id, { description: null })!;
    expect(cleared.description).toBeNull();
    expect(cleared.name).toBe("Finance Team");
    expect(cleared.updatedAt >= list.updatedAt).toBe(true);
  });

  it("updateContactList answers null for a list that is not there", () => {
    expect(updateContactList("clist_missing", { name: "x" })).toBeNull();
  });

  it("refuses to rename a list onto another list's name, with the name in the message", () => {
    createContactList({ name: "Finance" });
    const other = createContactList({ name: "Ops" });
    expect(() => updateContactList(other.id, { name: "Finance" })).toThrow(
      "A contact list named 'Finance' already exists.",
    );
    // The refusal leaves the row alone rather than half-applying.
    expect(getContactList(other.id)!.name).toBe("Ops");
  });

  it("getContactListByName is exact, not fuzzy or case-insensitive", () => {
    const list = createContactList({ name: "Finance" });
    expect(getContactListByName("Finance")!.id).toBe(list.id);
    expect(getContactListByName("finance")).toBeNull();
    expect(getContactListByName("Fin")).toBeNull();
  });

  it("listContactLists puts main first and orders the rest by name", () => {
    createContactList({ name: "Ops" });
    createContactList({ name: "Alpha" });
    createContactList({ name: "finance" });
    // list_main first regardless of its name (which is "Main", capitalised --
    // the id is the stable thing, not the label), then plain name ASC. The
    // ordering is SQLite's default BINARY collation, so it is case-sensitive
    // and a lower-case name sorts after every capitalised one.
    expect(listContactLists().map((row) => row.name)).toEqual(["Main", "Alpha", "Ops", "finance"]);
    expect(listContactLists()[0].id).toBe(MAIN_LIST_ID);
  });

  it("addChannel refuses a duplicate address in the same list with a typed error", () => {
    const one = createContact({ displayName: "One", kind: "customer" });
    const two = createContact({ displayName: "Two", kind: "customer" });
    addChannel({ contactId: one.id, channel: "email", address: "a@example.com" });

    let caught: unknown;
    try {
      addChannel({ contactId: two.id, channel: "email", address: "a@example.com" });
    } catch (err) {
      caught = err;
    }
    // The type is what the tool layer branches on to report a usable message
    // rather than a raw SQLite constraint string.
    expect(caught).toBeInstanceOf(ContactChannelAddressInUseError);
    expect(caught).toBeInstanceOf(Error);
  });

  it("the same address in a DIFFERENT list is allowed, which is why uniqueness is per list", () => {
    // Control for the case above: without it, the assertion would also pass if
    // addChannel refused every duplicate address globally.
    const guests = createContactList({ name: "Guests" });
    const inMain = createContact({ displayName: "One", kind: "customer" });
    const inGuests = createContact({
      displayName: "One again",
      kind: "customer",
      listId: guests.id,
    });
    addChannel({ contactId: inMain.id, channel: "email", address: "shared@example.com" });
    expect(() => addChannel({ contactId: inGuests.id, channel: "email", address: "shared@example.com" })).not.toThrow();
  });
});
