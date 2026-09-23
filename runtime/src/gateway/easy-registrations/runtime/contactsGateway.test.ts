/**
 * Contacts through the plugin harness -- the premise #414 called untestable.
 *
 * Nothing about contacts was hard to test; it was unreachable. The store
 * already ships `setDbPathForTests(":memory:")` with a documented per-test
 * lifecycle whose comment references vitest singleFork, so the seam was built
 * for a runner that could not resolve the plugin's imports. With the harness
 * supplying that resolution, these run against the REAL store: real SQLite
 * (in memory), real registration, real handlers. Only the runtime API surface
 * is faked, because that is the host boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../easy-db/orchestration-store.js";
import {
  addChannel,
  createContact,
  createContactList,
  setContactAvatarRef,
} from "../../../flowdown/runtime/contacts.js";
import { registerContactsGateway } from "./contactsGateway.js";

type Handler = (ctx: {
  params: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

/** Capture what the module registers, then drive the handlers directly. */
function registerAndCapture(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const api = {
    registerGatewayMethod: (method: string, handler: Handler) => handlers.set(method, handler),
  };
  registerContactsGateway(api as never);
  return handlers;
}

async function call(handlers: Map<string, Handler>, method: string, params: unknown) {
  const handler = handlers.get(method);
  if (!handler) {
    throw new Error(`no handler registered for ${method}`);
  }
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handler({
    params,
    respond: (ok, data) => {
      result = { ok, data };
    },
  });
  if (!result) {
    throw new Error(`${method} never responded`);
  }
  return result;
}

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("contacts gateway (through the plugin harness)", () => {
  it("registers the list verbs it claims to own", () => {
    const handlers = registerAndCapture();
    for (const method of [
      "contacts.lists.list",
      "contacts.lists.get",
      "contacts.lists.getByName",
      "contacts.lists.create",
      "contacts.lists.update",
    ]) {
      expect(handlers.has(method), `${method} was not registered`).toBe(true);
    }
  });

  it("creates a list and reads it back by name, through the real store", async () => {
    const handlers = registerAndCapture();

    const created = await call(handlers, "contacts.lists.create", { name: "Suppliers" });
    expect(created.ok, JSON.stringify(created.data)).toBe(true);
    const list = created.data.list as { id: string; name: string };
    expect(list.name).toBe("Suppliers");
    expect(list.id).toBeTruthy();

    // The round trip is the point: a created row is findable by the name the
    // caller used, through a separate verb and a separate query.
    const found = await call(handlers, "contacts.lists.getByName", { name: "Suppliers" });
    expect(found.ok).toBe(true);
    expect((found.data.list as { id: string }).id).toBe(list.id);
  });

  it("validation refuses a nameless list, and says which field", async () => {
    const handlers = registerAndCapture();
    const result = await call(handlers, "contacts.lists.create", {});
    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("missing_field");
    expect(String(result.data.message)).toContain("name");
  });

  it("a miss is a not_found, not an empty success", async () => {
    const handlers = registerAndCapture();
    const result = await call(handlers, "contacts.lists.getByName", { name: "nothing-here" });
    // The distinction matters to every caller: absent must not read as an
    // empty result that succeeded.
    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("not_found");
  });

  it("records the Contacts page's verify and unverify as the operator's", async () => {
    const handlers = registerAndCapture();
    const created = await call(handlers, "contacts.create", { displayName: "Betsy", kind: "external" });
    expect(created.ok, JSON.stringify(created.data)).toBe(true);
    const contactId = (created.data.contact as { id: string }).id;
    const added = await call(handlers, "contacts.channels.add", {
      contactId,
      channel: "email",
      address: "betsy@example.test",
      verified: true,
      verifiedBy: "platform",
    });
    expect(added.ok, JSON.stringify(added.data)).toBe(true);
    const channel = added.data.channel as { id: string; verifiedBy: string | null };
    expect(channel.verifiedBy).toBe("operator");

    const cleared = await call(handlers, "contacts.channels.update", { id: channel.id, verified: false });
    expect(cleared.ok, JSON.stringify(cleared.data)).toBe(true);
    expect(cleared.data.channel).toMatchObject({ verified: false, verifiedBy: "operator" });
  });
});

describe("contacts.list for the People & agents tab", () => {
  type Row = { id: string; displayName: string };

  /**
   * Five remote parties in one list: two agents and three people, over two
   * connections and one public link, one of them verified. Key ids hold `_` and
   * letters in the same places, so a prefix read as a LIKE pattern would match
   * the wrong connection.
   */
  function seed() {
    createContactList({ id: "list_people", name: "People" });
    const party = (id: string, isAgent: boolean, channel: string, address: string, verified = false) => {
      createContact({ id, listId: "list_people", displayName: id, kind: "external", isAgent });
      addChannel({ contactId: id, channel, address, verified, verifiedBy: verified ? "platform" : null });
    };
    party("agent-a", true, "a2a", "KEY1/subject-a", true);
    party("person-b", false, "a2a", "KEY1/subject-b");
    party("visitor-c", false, "open-link", "pub1/visitor-c");
    party("agent-d", true, "a2a", "KEY_2/subject-d");
    party("person-e", false, "a2a", "KEYx2/subject-e");
  }

  async function ids(handlers: Map<string, Handler>, params: Record<string, unknown>) {
    const result = await call(handlers, "contacts.list", { listId: "list_people", ...params });
    expect(result.ok, JSON.stringify(result.data)).toBe(true);
    return {
      ids: (result.data.contacts as Row[]).map((row) => row.id),
      total: result.data.total,
    };
  }

  it("filters agents from people, by connection and by verified, with the total of the same predicate", async () => {
    seed();
    const handlers = registerAndCapture();

    expect(await ids(handlers, { isAgent: true })).toEqual({ ids: ["agent-a", "agent-d"], total: 2 });
    expect(await ids(handlers, { isAgent: false })).toEqual({
      ids: ["person-b", "person-e", "visitor-c"],
      total: 3,
    });
    expect(await ids(handlers, { verified: true })).toEqual({ ids: ["agent-a"], total: 1 });
    expect((await ids(handlers, { verified: false })).total).toBe(4);
    expect(await ids(handlers, { channel: "a2a", channelAddressPrefix: "KEY1/" })).toEqual({
      ids: ["agent-a", "person-b"],
      total: 2,
    });
    // `_` is a character here, never a wildcard.
    expect(await ids(handlers, { channel: "a2a", channelAddressPrefix: "KEY_2/" })).toEqual({
      ids: ["agent-d"],
      total: 1,
    });
    expect(await ids(handlers, { channel: "open-link" })).toEqual({ ids: ["visitor-c"], total: 1 });
    // A prefix with no channel names nothing, so it filters nothing.
    expect((await ids(handlers, { channelAddressPrefix: "KEY1/" })).total).toBe(5);
    // Filters combine.
    expect(await ids(handlers, { isAgent: true, channel: "a2a", channelAddressPrefix: "KEY1/" })).toEqual({
      ids: ["agent-a"],
      total: 1,
    });
  });

  it("pages by limit and offset, counting every match on every page", async () => {
    seed();
    const handlers = registerAndCapture();

    expect(await ids(handlers, { limit: 2, offset: 0 })).toEqual({ ids: ["agent-a", "agent-d"], total: 5 });
    expect(await ids(handlers, { limit: 2, offset: 2 })).toEqual({ ids: ["person-b", "person-e"], total: 5 });
    expect(await ids(handlers, { limit: 2, offset: 4 })).toEqual({ ids: ["visitor-c"], total: 5 });
  });

  it("carries a contact's picture on the list and the get, and nothing for one without", async () => {
    seed();
    const face = "/__avatars__/shared/peer-0123456789abcdef0123456789abcdef01234567?v=1";
    await setContactAvatarRef("agent-a", face);
    const handlers = registerAndCapture();

    const listed = await call(handlers, "contacts.list", { listId: "list_people", isAgent: true });
    const byId = new Map(
      (listed.data.contacts as Array<{ id: string; avatarRef?: string }>).map((row) => [row.id, row]),
    );
    expect(byId.get("agent-a")?.avatarRef).toBe(face);
    expect(byId.get("agent-d")).not.toHaveProperty("avatarRef");
    const got = await call(handlers, "contacts.get", { id: "agent-a" });
    expect((got.data.contact as { avatarRef?: string }).avatarRef).toBe(face);
  });

  it("sorts the most recently changed first when asked, and by name otherwise", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-09-23T10:00:00Z"));
      seed();
      const handlers = registerAndCapture();
      vi.setSystemTime(new Date("2026-09-23T11:00:00Z"));
      const renamed = await call(handlers, "contacts.update", { id: "person-e", displayName: "Betsy (of Max)" });
      expect(renamed.ok).toBe(true);

      expect((await ids(handlers, { sort: "updated" })).ids[0]).toBe("person-e");
      // By name, in SQLite's byte order: the capital B sorts before the rest.
      expect((await ids(handlers, {})).ids).toEqual(["person-e", "agent-a", "agent-d", "person-b", "visitor-c"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
