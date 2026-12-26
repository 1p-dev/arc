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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findA2aSharedAvatar } from "../../../a2a/profile/avatar-store.js";
import {
  addChannel,
  contactAvatarKey,
  createContact,
  createContactList,
  getChannel,
  getContact,
  setContactAvatarRef,
  touchContactLastSeen,
  updateChannel,
} from "../../../flowdown/runtime/contacts.js";
import { resetOperatorLanguageForTests } from "../../../infra/operator-language.js";
import { resetOperatorTimeZoneForTests } from "../../../infra/operator-time-zone.js";
import {
  clearNotificationChannelsForTests,
  createPhoneNotificationChannel,
  createWebUiNotificationChannel,
  registerNotificationChannel,
  type NotificationChannel,
  type NotificationDeliveryInput,
  type WebUiAlertPayload,
} from "../../../notifications/index.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../player-one-db/orchestration-store.js";
import { projectScopeOf } from "../../method-project-scope.js";
import {
  ADMIN_SCOPE,
  authorizeOperatorScopesForMethod,
  READ_SCOPE,
  resolveLeastPrivilegeOperatorScopesForMethod,
  WRITE_SCOPE,
} from "../../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../../protocol/client-info.js";
import type { GatewayClient } from "../../server-methods/types.js";
import { registerContactsGateway } from "./contactsGateway.js";

type Handler = (ctx: {
  params: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
  client?: GatewayClient | null;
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

const DEFAULT_OWNER_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE, WRITE_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
  },
} as unknown as GatewayClient;

async function call(
  handlers: Map<string, Handler>,
  method: string,
  params: unknown,
  ...clientArg: [GatewayClient | null | undefined] | []
) {
  const handler = handlers.get(method);
  if (!handler) {
    throw new Error(`no handler registered for ${method}`);
  }
  const client = clientArg.length > 0 ? clientArg[0] : DEFAULT_OWNER_CLIENT;
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handler({
    params,
    client,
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

  it("reads again just the ids a contacts.changed named, under the same filters, ignoring anything but ids", async () => {
    seed();
    const handlers = registerAndCapture();

    expect(await ids(handlers, { ids: ["person-e", "agent-a", "nobody"] })).toEqual({
      ids: ["agent-a", "person-e"],
      total: 2,
    });
    // The page's filter holds: a person is not re-read onto an agents-only page.
    expect(await ids(handlers, { ids: ["person-e", "agent-a"], isAgent: true })).toEqual({
      ids: ["agent-a"],
      total: 1,
    });
    expect(await ids(handlers, { ids: [42, "", "agent-d"] })).toEqual({ ids: ["agent-d"], total: 1 });
    expect(await ids(handlers, { ids: [] })).toEqual({ ids: [], total: 0 });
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

  it("lets the operator refile a contact as an agent or a person, and records their verify as theirs", async () => {
    seed();
    const handlers = registerAndCapture();
    const refiled = await call(handlers, "contacts.update", { id: "person-b", isAgent: true });
    expect(refiled.data.contact).toMatchObject({ id: "person-b", isAgent: true });
    expect(await ids(handlers, { isAgent: true })).toEqual({ ids: ["agent-a", "agent-d", "person-b"], total: 3 });
    // Anything but a boolean leaves it alone.
    await call(handlers, "contacts.update", { id: "person-b", isAgent: "no" });
    expect(getContact("person-b")?.isAgent).toBe(true);

    const channelId = getContact("person-b")?.channels[0]?.id ?? "";
    const verified = await call(handlers, "contacts.channels.update", {
      id: channelId,
      verified: true,
      verifiedBy: "platform",
    });
    expect(verified.data.channel).toMatchObject({ verified: true, verifiedBy: "operator" });
    expect((verified.data.channel as { verifiedAt?: string }).verifiedAt).toEqual(expect.any(String));
  });

  it("sorts the contact heard from most recently first when asked for last seen, and carries when", async () => {
    seed();
    const at = Date.parse("2026-09-24T10:00:00.000Z");
    await touchContactLastSeen("visitor-c", undefined, at);
    await touchContactLastSeen("person-b", undefined, at + 60_000);
    const handlers = registerAndCapture();

    expect((await ids(handlers, { sort: "lastSeen" })).ids).toEqual([
      "person-b",
      "visitor-c",
      "agent-a",
      "agent-d",
      "person-e",
    ]);
    const listed = await call(handlers, "contacts.list", { listId: "list_people", sort: "lastSeen", limit: 1 });
    expect(listed.data.contacts).toEqual([
      expect.objectContaining({ id: "person-b", lastSeenAt: new Date(at + 60_000).toISOString() }),
    ]);
    // Anything else is the name order.
    expect((await ids(handlers, { sort: "seen" })).ids[0]).toBe("agent-a");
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

describe("the operator's picture of a contact", () => {
  const ONE_PIXEL_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const dataUrl = (bytes: Buffer, type = "image/webp") => `data:${type};base64,${bytes.toString("base64")}`;
  const PEER_FACE = "/__avatars__/shared/peer-0123456789abcdef0123456789abcdef01234567?v=1";

  let stateDir: string;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "contact-avatar-"));
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    createContact({ id: "contact_01ABC", displayName: "Rae", kind: "external", isAgent: true });
  });

  afterEach(() => {
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("stores the upload re-encoded in the shared store, and files it as the operator's", async () => {
    const handlers = registerAndCapture();
    const set = await call(handlers, "contacts.avatar.set", { id: "contact_01ABC", image: dataUrl(ONE_PIXEL_PNG) });
    expect(set.ok, JSON.stringify(set.data)).toBe(true);

    const key = contactAvatarKey("contact_01ABC");
    expect(key).toMatch(/^contact-[0-9a-f]{40}$/);
    const stored = findA2aSharedAvatar(key);
    expect(stored?.filePath.startsWith(stateDir)).toBe(true);
    // The re-encode, not the bytes the browser sent.
    const bytes = fs.readFileSync(stored?.filePath ?? "");
    expect(bytes.toString("latin1", 0, 4)).toBe("RIFF");
    expect(bytes.toString("latin1", 8, 12)).toBe("WEBP");
    expect(bytes).not.toEqual(ONE_PIXEL_PNG);

    const contact = getContact("contact_01ABC");
    expect(contact?.avatarRef).toMatch(new RegExp(`^/__avatars__/shared/${key}\\?v=`));
    expect(contact?.avatarSource).toBe("operator");
    expect(set.data.contact).toMatchObject({ avatarRef: contact?.avatarRef, avatarSource: "operator" });
  });

  it("is never replaced by a peer's picture, and removing it lets the next one fill it", async () => {
    const handlers = registerAndCapture();
    await setContactAvatarRef("contact_01ABC", PEER_FACE);
    expect(getContact("contact_01ABC")).toMatchObject({ avatarRef: PEER_FACE, avatarSource: "peer" });

    await call(handlers, "contacts.avatar.set", { id: "contact_01ABC", image: dataUrl(ONE_PIXEL_PNG) });
    const chosen = getContact("contact_01ABC")?.avatarRef;
    expect(chosen).not.toBe(PEER_FACE);

    // The ingress's write, refused under the lock whatever its caller read.
    expect(await setContactAvatarRef("contact_01ABC", PEER_FACE)).toBe(false);
    expect(getContact("contact_01ABC")).toMatchObject({ avatarRef: chosen, avatarSource: "operator" });

    const removed = await call(handlers, "contacts.avatar.remove", { id: "contact_01ABC" });
    expect(removed.ok, JSON.stringify(removed.data)).toBe(true);
    expect(getContact("contact_01ABC")).not.toHaveProperty("avatarRef");
    expect(getContact("contact_01ABC")).not.toHaveProperty("avatarSource");
    expect(findA2aSharedAvatar(contactAvatarKey("contact_01ABC"))).toBeNull();

    expect(await setContactAvatarRef("contact_01ABC", PEER_FACE)).toBe(true);
    expect(getContact("contact_01ABC")).toMatchObject({ avatarRef: PEER_FACE, avatarSource: "peer" });
  });

  it("does not remove a peer's picture: only the operator's is theirs to remove", async () => {
    const handlers = registerAndCapture();
    await setContactAvatarRef("contact_01ABC", PEER_FACE);
    const removed = await call(handlers, "contacts.avatar.remove", { id: "contact_01ABC" });
    expect(removed.ok).toBe(true);
    expect(getContact("contact_01ABC")).toMatchObject({ avatarRef: PEER_FACE, avatarSource: "peer" });
  });

  it("refuses anything but an image, and writes nothing", async () => {
    const handlers = registerAndCapture();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', "utf8");
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
    const refusals: Array<[string, string]> = [
      [dataUrl(svg, "image/svg+xml"), "invalid_image"],
      [dataUrl(svg, "image/png"), "not_an_image"],
      [dataUrl(gif, "image/gif"), "not_an_image"],
      ["https://peer.example/face.png", "invalid_image"],
      [dataUrl(Buffer.alloc(2 * 1024 * 1024 + 1), "image/png"), "invalid_image"],
    ];
    for (const [image, error] of refusals) {
      const result = await call(handlers, "contacts.avatar.set", { id: "contact_01ABC", image });
      expect(result, image.slice(0, 40)).toMatchObject({ ok: false, data: { error } });
    }
    expect(getContact("contact_01ABC")).not.toHaveProperty("avatarRef");
    expect(findA2aSharedAvatar(contactAvatarKey("contact_01ABC"))).toBeNull();
    expect(fs.existsSync(path.join(stateDir, "a2a", "shared-avatars"))).toBe(false);
  });

  it("answers not_found for a contact that does not exist, and missing_field without an image", async () => {
    const handlers = registerAndCapture();
    expect(await call(handlers, "contacts.avatar.set", { id: "nobody", image: dataUrl(ONE_PIXEL_PNG) })).toMatchObject({
      ok: false,
      data: { error: "not_found" },
    });
    expect(await call(handlers, "contacts.avatar.set", { id: "contact_01ABC" })).toMatchObject({
      ok: false,
      data: { error: "missing_field" },
    });
    expect(await call(handlers, "contacts.avatar.remove", { id: "nobody" })).toMatchObject({
      ok: false,
      data: { error: "not_found" },
    });
  });

  it("deletes the operator's picture with the contact", async () => {
    const handlers = registerAndCapture();
    await call(handlers, "contacts.avatar.set", { id: "contact_01ABC", image: dataUrl(ONE_PIXEL_PNG) });
    expect(findA2aSharedAvatar(contactAvatarKey("contact_01ABC"))).not.toBeNull();
    expect((await call(handlers, "contacts.delete", { id: "contact_01ABC" })).ok).toBe(true);
    await vi.waitFor(() => expect(findA2aSharedAvatar(contactAvatarKey("contact_01ABC"))).toBeNull());
  });
});

describe("contacts.merge", () => {
  it("merges one contact into another, recorded as the operator's, and answers the kept contact", async () => {
    const handlers = registerAndCapture();
    const from = createContact({ id: "from", displayName: "Betsy (acme)", kind: "external", tags: ["acme"] });
    addChannel({ contactId: from.id, channel: "email", address: "betsy@acme.example" });
    const into = createContact({ id: "into", displayName: "Betsy Example", kind: "customer" });

    const result = await call(handlers, "contacts.merge", { from: from.handle, into: into.id, by: "agent:spoof" });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      contact: { id: into.id, tags: ["acme"], metadata: { mergedBy: "operator" } },
      movedChannels: 1,
      droppedChannels: 0,
    });
    expect((await call(handlers, "contacts.get", { id: from.id })).data.contact).toMatchObject({ id: into.id });
  });

  it("passes a refusal on with its reason, and asks for both sides", async () => {
    // Before the methods register, which ensure the operator's card: this is it.
    const card = createContact({ id: "me", displayName: "Me", kind: "operator", isPrimary: true });
    const handlers = registerAndCapture();
    const other = createContact({ id: "other", displayName: "Other", kind: "customer" });
    expect(await call(handlers, "contacts.merge", { from: other.id, into: card.id })).toMatchObject({
      ok: false,
      data: { error: "operator_card_protected" },
    });
    expect(await call(handlers, "contacts.merge", { from: other.id, into: other.id })).toMatchObject({
      ok: false,
      data: { error: "same_contact" },
    });
    expect(await call(handlers, "contacts.merge", { from: other.id })).toMatchObject({
      ok: false,
      data: { error: "missing_field" },
    });
  });
});

describe("contacts.channels.reorder and self-registered rows (N-05)", () => {
  afterEach(() => {
    clearNotificationChannelsForTests();
  });

  it("adds label/targetMetadata, reorders rows including self-registered channels, and refuses manual self-registered edits/deletes", async () => {
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => false,
        emitAlert: () => {},
      }),
    );
    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    expect(opRes.ok).toBe(true);
    const opId = (opRes.data.contact as { id: string }).id;
    expect(opRes.data.cardChannels).toEqual([
      expect.objectContaining({ id: "self:in-app", channel: "in-app", selfRegistered: true }),
    ]);

    const add1 = await call(handlers, "contacts.channels.add", {
      contactId: opId,
      channel: "telegram",
      address: "100000001",
      label: "personal",
      targetMetadata: { note: "main" },
    });
    expect(add1.ok).toBe(true);
    const row1 = add1.data.channel as { id: string; label: string; targetMetadata: Record<string, string> };
    expect(row1.label).toBe("personal");
    expect(row1.targetMetadata).toEqual({ note: "main" });

    const add2 = await call(handlers, "contacts.channels.add", {
      contactId: opId,
      channel: "email",
      address: "op@example.com",
    });
    expect(add2.ok).toBe(true);
    const row2 = add2.data.channel as { id: string };

    // Manual add/update/delete on self-registered channel is refused cleanly.
    expect(
      await call(handlers, "contacts.channels.add", { contactId: opId, channel: "in-app", address: "browser" }),
    ).toMatchObject({ ok: false, data: { error: "self_registered_channel_managed_by_device" } });
    expect(await call(handlers, "contacts.channels.update", { id: "self:in-app", label: "x" })).toMatchObject({
      ok: false,
      data: { error: "self_registered_channel_managed_by_device" },
    });
    expect(await call(handlers, "contacts.channels.delete", { id: "self:in-app" })).toMatchObject({
      ok: false,
      data: { error: "self_registered_channel_managed_by_device" },
    });

    // Reorder puts self:in-app first, then email, then telegram. The operator card's order answers to the owner flag.
    const ownerClient = {
      connect: { client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" }, scopes: [ADMIN_SCOPE] },
    } as unknown as GatewayClient;
    const reordered = await call(
      handlers,
      "contacts.channels.reorder",
      { contactId: opId, orderedRowIds: ["self:in-app", row2.id, row1.id] },
      ownerClient,
    );
    expect(reordered.ok, JSON.stringify(reordered.data)).toBe(true);
    const channels = reordered.data.channels as Array<{
      id: string;
      channel: string;
      position: number;
      selfRegistered: boolean;
    }>;
    expect(channels.map((c) => ({ channel: c.channel, position: c.position, self: c.selfRegistered }))).toEqual([
      { channel: "in-app", position: 0, self: true },
      { channel: "email", position: 1, self: false },
      { channel: "telegram", position: 2, self: false },
    ]);

    // Persisted self-registered marker row is still protected from edit/delete.
    expect(await call(handlers, "contacts.channels.delete", { id: channels[0].id })).toMatchObject({
      ok: false,
      data: { error: "self_registered_channel_managed_by_device" },
    });

    // Foreign / unknown row id is refused cleanly.
    const other = createContact({ displayName: "Other", kind: "customer" });
    const otherRow = addChannel({ contactId: other.id, channel: "email", address: "other@example.com" });
    expect(
      await call(handlers, "contacts.channels.reorder", { contactId: opId, orderedRowIds: [otherRow.id] }, ownerClient),
    ).toMatchObject({ ok: false, data: { error: "not_found" } });
  });

  it("promotes a legacy verified:1/verifiedBy:null row on the primary operator card only for an operator caller", async () => {
    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    expect(opRes.ok).toBe(true);
    const opId = (opRes.data.contact as { id: string }).id;

    // Seed a legacy verified=1, verifiedBy=null row (the pre-N-05 shape).
    const legacyRow = addChannel({
      contactId: opId,
      channel: "email",
      address: "legacy-secondary@example.com",
      verified: true,
      verifiedBy: null,
    });
    expect(legacyRow.verified).toBe(true);
    expect(legacyRow.verifiedBy).toBeNull();

    const operatorClient = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write"],
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
      },
    } as unknown as GatewayClient;

    const agentToolClient = {
      connect: {
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME },
      },
    } as unknown as GatewayClient;

    const capabilityClient = {
      connect: {
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
      },
      internal: {
        localRuntimeCapability: { agentId: "main", sessionKey: "agent:main:aa:test" },
      },
    } as unknown as GatewayClient;

    // Non-operator callers sending the exact same patch (or forging verifiedBy / promote flag) are refused.
    for (const caller of [agentToolClient, capabilityClient, null, undefined]) {
      const refused = await call(
        handlers,
        "contacts.channels.update",
        {
          id: legacyRow.id,
          verified: true,
          verifiedBy: "operator",
          promoteLegacyOperatorVerification: true,
        },
        caller,
      );
      expect(refused).toMatchObject({ ok: false, data: { error: "operator_only" } });
      expect(getChannel(legacyRow.id)).toMatchObject({ verified: true, verifiedBy: null });

      // Non-operator cannot bypass via unverify -> reverify or contacts.channels.add(verified: true).
      const refusedUnverify = await call(
        handlers,
        "contacts.channels.update",
        { id: legacyRow.id, verified: false },
        caller,
      );
      expect(refusedUnverify).toMatchObject({ ok: false, data: { error: "operator_only" } });

      const refusedAdd = await call(
        handlers,
        "contacts.channels.add",
        { contactId: opId, channel: "email", address: "forged@example.com", verified: true },
        caller,
      );
      expect(refusedAdd).toMatchObject({ ok: false, data: { error: "operator_only" } });
    }

    // Agent-layer updateChannel (verifiedBy: "agent:main") cannot promote the legacy row either.
    const agentPatched = updateChannel(legacyRow.id, {
      verified: true,
      verifiedBy: "agent:main",
      promoteLegacyOperatorVerification: true,
    });
    expect(agentPatched).toMatchObject({ verified: true, verifiedBy: null });

    // An operator edit that does not pass `verified: true` leaves verifiedBy untouched.
    const labelOnly = await call(
      handlers,
      "contacts.channels.update",
      { id: legacyRow.id, label: "backup" },
      operatorClient,
    );
    expect(labelOnly.ok, JSON.stringify(labelOnly.data)).toBe(true);
    expect(getChannel(legacyRow.id)).toMatchObject({ label: "backup", verified: true, verifiedBy: null });

    // A non-operator contact's legacy verified:1/verifiedBy:null row is NOT promoted by contacts.channels.update.
    const customer = createContact({ displayName: "Customer", kind: "customer" });
    const customerLegacy = addChannel({
      contactId: customer.id,
      channel: "email",
      address: "customer@example.com",
      verified: true,
      verifiedBy: null,
    });
    const customerUpdate = await call(
      handlers,
      "contacts.channels.update",
      { id: customerLegacy.id, verified: true },
      operatorClient,
    );
    expect(customerUpdate.ok, JSON.stringify(customerUpdate.data)).toBe(true);
    expect(getChannel(customerLegacy.id)).toMatchObject({ verified: true, verifiedBy: null });

    // Operator caller's own UI click promotes the legacy primary-operator row in one call.
    const promoted = await call(
      handlers,
      "contacts.channels.update",
      { id: legacyRow.id, verified: true },
      operatorClient,
    );
    expect(promoted.ok, JSON.stringify(promoted.data)).toBe(true);
    expect(promoted.data.channel).toMatchObject({
      id: legacyRow.id,
      verified: true,
      verifiedBy: "operator",
    });
    expect((promoted.data.channel as { verifiedAt?: string | null }).verifiedAt).toEqual(expect.any(String));
  });

  it("clears verification when address, account, or targetMetadata changes without operator re-verification (#734 P1)", async () => {
    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    expect(opRes.ok).toBe(true);
    const opId = (opRes.data.contact as { id: string }).id;

    const operatorClient = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write"],
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
      },
    } as unknown as GatewayClient;

    const agentToolClient = {
      connect: {
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME },
      },
    } as unknown as GatewayClient;

    // 1. The owner's address change without re-verifying clears verified + verifiedBy + verifiedAt. (Anyone without the
    // owner flag is refused the move outright: "the operator's verified alert rows answer only to the owner flag".)
    const emailRow = addChannel({
      contactId: opId,
      channel: "email",
      account: "acct_1",
      address: "frank@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    const addrRes = await call(
      handlers,
      "contacts.channels.update",
      { id: emailRow.id, address: "attacker@example.com" },
      operatorClient,
    );
    expect(addrRes.ok, JSON.stringify(addrRes.data)).toBe(true);
    expect(getChannel(emailRow.id)).toMatchObject({
      address: "attacker@example.com",
      verified: false,
      verifiedBy: null,
      verifiedAt: null,
    });

    // 2. The owner's account change without re-verifying clears verified + verifiedBy + verifiedAt.
    const emailRow2 = addChannel({
      contactId: opId,
      channel: "email",
      account: "acct_1",
      address: "frank2@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    const acctRes = await call(
      handlers,
      "contacts.channels.update",
      { id: emailRow2.id, account: "acct_attacker" },
      operatorClient,
    );
    expect(acctRes.ok, JSON.stringify(acctRes.data)).toBe(true);
    expect(getChannel(emailRow2.id)).toMatchObject({
      account: "acct_attacker",
      verified: false,
      verifiedBy: null,
      verifiedAt: null,
    });

    // 3. The owner's targetMetadata change (e.g. Telegram chat_id) without re-verifying clears verified + verifiedBy +
    // verifiedAt.
    const tgRow = addChannel({
      contactId: opId,
      channel: "telegram",
      account: "tg_main",
      address: "100000001",
      targetMetadata: { chat_id: "100000001" },
      verified: true,
      verifiedBy: "operator",
    });
    const metaRes = await call(
      handlers,
      "contacts.channels.update",
      { id: tgRow.id, targetMetadata: { chat_id: "999999999" } },
      operatorClient,
    );
    expect(metaRes.ok, JSON.stringify(metaRes.data)).toBe(true);
    expect(getChannel(tgRow.id)).toMatchObject({
      targetMetadata: { chat_id: "999999999" },
      verified: false,
      verifiedBy: null,
      verifiedAt: null,
    });

    // 4. Non-operator cannot edit a channel row; the owner's label-only edit preserves verified.
    const protectedRow = addChannel({
      contactId: opId,
      channel: "email",
      account: "acct_1",
      address: "keep@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    const forgedReverify = await call(
      handlers,
      "contacts.channels.update",
      { id: protectedRow.id, address: "hijack@example.com", verified: true },
      agentToolClient,
    );
    expect(forgedReverify).toMatchObject({ ok: false, data: { error: "operator_only" } });
    expect(
      await call(handlers, "contacts.channels.update", { id: protectedRow.id, label: "work" }, agentToolClient),
    ).toMatchObject({ ok: false, data: { error: "operator_only" } });
    expect(getChannel(protectedRow.id)).toMatchObject({
      address: "keep@example.com",
      label: null,
      verified: true,
      verifiedBy: "operator",
    });

    const labelEdit = await call(
      handlers,
      "contacts.channels.update",
      { id: protectedRow.id, label: "work" },
      operatorClient,
    );
    expect(labelEdit.ok, JSON.stringify(labelEdit.data)).toBe(true);
    expect(getChannel(protectedRow.id)).toMatchObject({
      label: "work",
      verified: true,
      verifiedBy: "operator",
    });

    // 5. Exception: operator's own gateway call that re-verifies in the same patch keeps verifiedBy: "operator".
    const operatorEdit = await call(
      handlers,
      "contacts.channels.update",
      { id: protectedRow.id, address: "moved@example.com", verified: true },
      operatorClient,
    );
    expect(operatorEdit.ok, JSON.stringify(operatorEdit.data)).toBe(true);
    expect(getChannel(protectedRow.id)).toMatchObject({
      address: "moved@example.com",
      verified: true,
      verifiedBy: "operator",
    });
  });
});

describe("contacts.channels.test (Step 2 / N-11)", () => {
  afterEach(() => {
    clearNotificationChannelsForTests();
  });

  const operatorClient = {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
  } as unknown as GatewayClient;

  const agentToolClient = {
    connect: {
      client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME },
    },
  } as unknown as GatewayClient;

  const backendClient = {
    connect: {
      client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: "internal-plugin" },
    },
  } as unknown as GatewayClient;

  const capabilityClient = {
    connect: {
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
    internal: {
      localRuntimeCapability: { agentId: "main", sessionKey: "agent:main:aa:test" },
    },
  } as unknown as GatewayClient;

  const downloadedAppClient = {
    connect: {
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
    internal: {
      app: {
        source: "download",
        name: "untrusted-widget",
        title: "Untrusted Widget",
        scopeProjectId: "proj-1",
        credential: "cred-1",
      },
    },
  } as unknown as GatewayClient;

  const apiKeyClient = {
    connect: {
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
    internal: {
      apiKeyCaller: {
        keyId: "ak_1",
        contactId: "contact_harness",
        displayName: "Harness",
        scopes: [],
        allowedMethods: new Set(["contacts.channels.test"]),
      },
    },
  } as unknown as GatewayClient;

  function makeTestChannel(params: {
    id: string;
    addressKey: string;
    testable?: boolean;
    available?: () => boolean;
    unavailableReason?: string;
    deliver?: (input: NotificationDeliveryInput) => Promise<{ ok: true } | { ok: false; error: string }>;
  }) {
    const deliveries: NotificationDeliveryInput[] = [];
    const channel: NotificationChannel = {
      id: params.id,
      declare: () => ({
        id: params.id,
        label: params.id,
        addressing: {
          kind: "configured",
          fields: [{ key: params.addressKey, label: params.addressKey }],
          multiple: true,
        },
        payload: { content: "full", markdown: false },
        answering: { modes: ["text-reply"] },
        canUpdate: false,
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: params.testable ?? true,
      }),
      canDeliverNow: () =>
        (params.available ? params.available() : true)
          ? { ok: true }
          : { ok: false, reason: params.unavailableReason ?? "not_configured" },
      deliver: async (input) => {
        deliveries.push(input);
        return params.deliver ? await params.deliver(input) : { ok: true };
      },
    };
    return { channel, deliveries };
  }

  it("classifies contacts.channels.test under WRITE_SCOPE and instance project scope", () => {
    expect(resolveLeastPrivilegeOperatorScopesForMethod("contacts.channels.test")).toEqual(["operator.write"]);
    expect(authorizeOperatorScopesForMethod("contacts.channels.test", [READ_SCOPE])).toEqual({
      allowed: false,
      missingScope: WRITE_SCOPE,
    });
    expect(authorizeOperatorScopesForMethod("contacts.channels.test", [WRITE_SCOPE])).toEqual({ allowed: true });
    expect(projectScopeOf("contacts.channels.test")).toEqual({ scope: "instance" });
  });

  it("strictly requires isOperatorCaller(client) and performs zero sends for non-operators", async () => {
    const email = makeTestChannel({ id: "email", addressKey: "address" });
    registerNotificationChannel(email.channel);
    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    const opId = (opRes.data.contact as { id: string }).id;
    const unverifiedRow = addChannel({
      contactId: opId,
      channel: "email",
      address: "unverified@example.com",
      verified: false,
      verifiedBy: null,
    });

    for (const caller of [
      null,
      undefined,
      agentToolClient,
      backendClient,
      capabilityClient,
      downloadedAppClient,
      apiKeyClient,
    ]) {
      const res = await call(handlers, "contacts.channels.test", { rowId: unverifiedRow.id }, caller);
      expect(res).toMatchObject({ ok: false, data: { error: "operator_only" } });
    }
    expect(email.deliveries).toHaveLength(0);
  });

  it("tests mai-shaped operator rows (unverified secondary email, verified Telegram/WhatsApp with legacy target keys, in-app, 0-phone push) and non-operator rows", async () => {
    let browserConnected = true;
    const webAlerts: WebUiAlertPayload[] = [];
    const email = makeTestChannel({ id: "email", addressKey: "address" });
    const telegram = makeTestChannel({ id: "telegram", addressKey: "chat_id" });
    const whatsapp = makeTestChannel({ id: "whatsapp", addressKey: "phone" });
    const nonTestable = makeTestChannel({ id: "fax", addressKey: "number", testable: false });
    const failingEmail = makeTestChannel({
      id: "smtp-broken",
      addressKey: "address",
      deliver: async () => ({ ok: false, error: "smtp_rejected" }),
    });

    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => browserConnected,
        emitAlert: (payload) => webAlerts.push(payload),
      }),
    );
    // Matches mai's real live state: 0 phones registered for push.
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => false,
        notify: async () => false,
      }),
    );
    registerNotificationChannel(email.channel);
    registerNotificationChannel(telegram.channel);
    registerNotificationChannel(whatsapp.channel);
    registerNotificationChannel(nonTestable.channel);
    registerNotificationChannel(failingEmail.channel);

    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    const opId = (opRes.data.contact as { id: string }).id;

    // Seed mai-shaped primary operator card rows.
    const waRow = addChannel({
      contactId: opId,
      channel: "whatsapp",
      address: "+35699000001",
      targetMetadata: { jid: "35699000001@s.whatsapp.net" },
      verified: true,
      verifiedBy: "operator",
    });
    const primaryEmailRow = addChannel({
      contactId: opId,
      channel: "email",
      account: "acct_mail",
      address: "operator-primary@example.com",
      label: "primary",
      targetMetadata: { to: "operator-primary@example.com" },
      verified: true,
      verifiedBy: "operator",
    });
    const unverifiedSecondaryEmailRow = addChannel({
      contactId: opId,
      channel: "email",
      account: "acct_mail",
      address: "operator-secondary@example.com",
      label: "secondary",
      targetMetadata: { to: "operator-secondary@example.com" },
      verified: false,
      verifiedBy: null,
    });
    const tgRow = addChannel({
      contactId: opId,
      channel: "telegram",
      address: "100000001",
      targetMetadata: { chat_id: "100000001" },
      verified: true,
      verifiedBy: "operator",
    });

    // 1. Testing the UNVERIFIED secondary email row sends ONLY to secondary (never primary) and preserves legacy `to`.
    const secondaryRes = await call(
      handlers,
      "contacts.channels.test",
      { contactId: opId, rowId: unverifiedSecondaryEmailRow.id },
      operatorClient,
    );
    expect(secondaryRes).toEqual({
      ok: true,
      data: { ok: true, channel: "email", rowId: unverifiedSecondaryEmailRow.id },
    });
    expect(email.deliveries).toHaveLength(1);
    expect(email.deliveries[0].kind).toBe("test");
    expect(email.deliveries[0].targets).toEqual([
      {
        to: "operator-secondary@example.com",
        address: "operator-secondary@example.com",
        account: "acct_mail",
        label: "secondary",
      },
    ]);
    expect(primaryEmailRow.id).not.toBe(unverifiedSecondaryEmailRow.id);

    // 2. Verified WhatsApp row preserves legacy `jid` key alongside `phone`.
    const waRes = await call(handlers, "contacts.channels.test", { rowId: waRow.id }, operatorClient);
    expect(waRes).toEqual({ ok: true, data: { ok: true, channel: "whatsapp", rowId: waRow.id } });
    expect(whatsapp.deliveries).toHaveLength(1);
    expect(whatsapp.deliveries[0].targets).toEqual([
      {
        jid: "35699000001@s.whatsapp.net",
        phone: "+35699000001",
      },
    ]);

    // 3. Verified Telegram row preserves legacy `chat_id` key.
    const tgRes = await call(handlers, "contacts.channels.test", { rowId: tgRow.id }, operatorClient);
    expect(tgRes).toEqual({ ok: true, data: { ok: true, channel: "telegram", rowId: tgRow.id } });
    expect(telegram.deliveries).toHaveLength(1);
    expect(telegram.deliveries[0].targets).toEqual([{ chat_id: "100000001" }]);

    // 4. Self-registered in-app succeeds when browser connected, returns availabilityReason when disconnected.
    const inAppOk = await call(handlers, "contacts.channels.test", { channel: "in-app" }, operatorClient);
    expect(inAppOk).toEqual({ ok: true, data: { ok: true, channel: "in-app" } });
    expect(webAlerts).toHaveLength(1);
    expect(webAlerts[0].kind).toBe("test");

    browserConnected = false;
    const inAppOffline = await call(handlers, "contacts.channels.test", { channel: "in-app" }, operatorClient);
    expect(inAppOffline).toEqual({
      ok: true,
      data: {
        ok: false,
        channel: "in-app",
        error: "no_browser_connected",
        availabilityReason: "no_browser_connected",
      },
    });

    // 5. Self-registered push with 0 phones registered returns no_phone_registered (both by channel and by self:push).
    const pushByChannel = await call(handlers, "contacts.channels.test", { channel: "push" }, operatorClient);
    expect(pushByChannel).toEqual({
      ok: true,
      data: {
        ok: false,
        channel: "push",
        error: "no_phone_registered",
        availabilityReason: "no_phone_registered",
      },
    });
    const pushByRow = await call(handlers, "contacts.channels.test", { rowId: "self:push" }, operatorClient);
    expect(pushByRow).toEqual({
      ok: true,
      data: {
        ok: false,
        channel: "push",
        rowId: "self:push",
        error: "no_phone_registered",
        availabilityReason: "no_phone_registered",
      },
    });

    // 6. Non-operator contact saved email row succeeds for operator caller.
    const customer = createContact({ displayName: "Ada Customer", kind: "customer" });
    const customerEmailRow = addChannel({
      contactId: customer.id,
      channel: "email",
      address: "customer@example.com",
      targetMetadata: { to: "customer@example.com" },
    });
    const customerRes = await call(
      handlers,
      "contacts.channels.test",
      { contactId: customer.id, rowId: customerEmailRow.id },
      operatorClient,
    );
    expect(customerRes).toEqual({
      ok: true,
      data: { ok: true, channel: "email", rowId: customerEmailRow.id },
    });
    expect(email.deliveries).toHaveLength(2);
    expect(email.deliveries[1].targets).toEqual([{ to: "customer@example.com", address: "customer@example.com" }]);

    // 7. Non-testable channel and delivery failure report structured results.
    const faxRow = addChannel({ contactId: opId, channel: "fax", address: "+15550001" });
    expect(await call(handlers, "contacts.channels.test", { rowId: faxRow.id }, operatorClient)).toEqual({
      ok: true,
      data: { ok: false, channel: "fax", rowId: faxRow.id, error: "not_testable" },
    });
    const brokenRow = addChannel({ contactId: opId, channel: "smtp-broken", address: "b@example.com" });
    expect(await call(handlers, "contacts.channels.test", { rowId: brokenRow.id }, operatorClient)).toEqual({
      ok: true,
      data: { ok: false, channel: "smtp-broken", rowId: brokenRow.id, error: "smtp_rejected" },
    });

    // 8. Validation and cross-contact mismatch refusals.
    expect(await call(handlers, "contacts.channels.test", {}, operatorClient)).toMatchObject({
      ok: false,
      data: { error: "missing_field" },
    });
    expect(await call(handlers, "contacts.channels.test", { channel: "email" }, operatorClient)).toMatchObject({
      ok: false,
      data: { error: "invalid_params" },
    });
    expect(
      await call(handlers, "contacts.channels.test", { contactId: customer.id, rowId: tgRow.id }, operatorClient),
    ).toMatchObject({
      ok: false,
      data: { error: "not_found" },
    });
    expect(
      await call(handlers, "contacts.channels.test", { contactId: customer.id, channel: "in-app" }, operatorClient),
    ).toMatchObject({
      ok: false,
      data: { error: "invalid_params" },
    });
  });
});

describe("contacts.channels.reorder requires the owner's own connection", () => {
  const client = (id: string, scopes: string[], internal?: Record<string, unknown>) =>
    ({
      connect: { client: { id, mode: "ui" }, role: "operator", scopes },
      ...(internal ? { internal } : {}),
    }) as unknown as GatewayClient;
  const app = (mintedByOwner: boolean) =>
    client(GATEWAY_CLIENT_IDS.CONTROL_UI, [WRITE_SCOPE], {
      app: {
        source: "arc",
        name: "channel-sorter",
        title: "Channel Sorter",
        scopeProjectId: "proj-1",
        credential: `appcred_${"e".repeat(32)}`, // secret-scan-ok -- test mark
        mintedByOwner,
      },
    });

  it("refuses a write-only device and an app no owner minted; the owner's UI, phone, CLI and owner-minted app reorder", async () => {
    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    const opId = (opRes.data.contact as { id: string }).id;
    const first = addChannel({ contactId: opId, channel: "telegram", address: "100000001" });
    const second = addChannel({ contactId: opId, channel: "email", address: "op@example.com" });
    const order = (contactId: string) => (getContact(contactId)?.channels ?? []).map((row) => row.id);
    const before = order(opId);
    expect(before).toEqual([first.id, second.id]);

    const refused: Array<[string, GatewayClient | null]> = [
      ["write-only device", client(GATEWAY_CLIENT_IDS.CONTROL_UI, [WRITE_SCOPE])],
      ["app no owner minted", app(false)],
      [
        "API key without the owner switch",
        client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, [WRITE_SCOPE], {
          apiKeyCaller: {
            keyId: "ak_test",
            contactId: "c",
            displayName: "Harness",
            scopes: [],
            allowedMethods: new Set(),
          },
        }),
      ],
      ["no connection", null],
    ];
    for (const [who, caller] of refused) {
      const result = await call(
        handlers,
        "contacts.channels.reorder",
        { contactId: opId, orderedRowIds: [second.id, first.id] },
        caller,
      );
      expect(result, who).toMatchObject({ ok: false, data: { error: "owner_only" } });
    }
    expect(order(opId)).toEqual(before);

    const allowed: Array<[string, GatewayClient]> = [
      ["Control UI", client(GATEWAY_CLIENT_IDS.CONTROL_UI, [ADMIN_SCOPE, WRITE_SCOPE])],
      ["phone", client(GATEWAY_CLIENT_IDS.IOS_APP, [ADMIN_SCOPE, WRITE_SCOPE])],
      ["admin CLI", client(GATEWAY_CLIENT_IDS.CLI, [ADMIN_SCOPE])],
      ["owner-minted app", app(true)],
    ];
    let expected = [second.id, first.id];
    for (const [who, caller] of allowed) {
      const result = await call(
        handlers,
        "contacts.channels.reorder",
        { contactId: opId, orderedRowIds: expected },
        caller,
      );
      expect(result.ok, `${who} ${JSON.stringify(result.data)}`).toBe(true);
      expect(order(opId), who).toEqual(expected);
      expected = expected.toReversed();
    }

    // Another contact: write-only devices are refused too; owner connections reorder.
    const other = createContact({ displayName: "Supplier", kind: "customer" });
    const a = addChannel({ contactId: other.id, channel: "email", address: "a@example.com" });
    const b = addChannel({ contactId: other.id, channel: "email", address: "b@example.com" });
    const otherRefused = await call(
      handlers,
      "contacts.channels.reorder",
      { contactId: other.id, orderedRowIds: [b.id, a.id] },
      client(GATEWAY_CLIENT_IDS.CONTROL_UI, [WRITE_SCOPE]),
    );
    expect(otherRefused).toMatchObject({ ok: false, data: { error: "owner_only" } });
    expect(order(other.id)).toEqual([a.id, b.id]);

    const otherResult = await call(
      handlers,
      "contacts.channels.reorder",
      { contactId: other.id, orderedRowIds: [b.id, a.id] },
      client(GATEWAY_CLIENT_IDS.CONTROL_UI, [ADMIN_SCOPE, WRITE_SCOPE]),
    );
    expect(otherResult.ok, JSON.stringify(otherResult.data)).toBe(true);
    expect(order(other.id)).toEqual([b.id, a.id]);
  });
});

describe("contact and channel write RPCs require the owner's own connection", () => {
  const ownerClient = {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
  } as unknown as GatewayClient;
  const ownerMintedApp = {
    connect: {
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
    internal: { app: { source: "workspace", name: "org-map", credential: "cred-1", mintedByOwner: true } },
  } as unknown as GatewayClient;
  // A device paired without owner authority: a person's connection, but not the owner's.
  const writeOnlyDevice = {
    connect: {
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
  } as unknown as GatewayClient;
  // This installation's app, minted by a device without owner authority.
  const nonOwnerMintedApp = {
    connect: {
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui" },
    },
    internal: { app: { source: "workspace", name: "org-map", credential: "cred-1", mintedByOwner: false } },
  } as unknown as GatewayClient;

  async function operatorAlertRow(handlers: Map<string, Handler>) {
    const opRes = await call(handlers, "contacts.operator.get", {});
    const opId = (opRes.data.contact as { id: string }).id;
    return addChannel({
      contactId: opId,
      channel: "email",
      address: "alerts@example.com",
      verified: true,
      verifiedBy: "operator",
    });
  }

  for (const [name, caller] of [
    ["a write-only device", writeOnlyDevice],
    ["an app no owner minted", nonOwnerMintedApp],
  ] as const) {
    it(`${name} can neither delete nor unverify an operator channel, and the row stays as it was`, async () => {
      const handlers = registerAndCapture();
      const row = await operatorAlertRow(handlers);
      expect(await call(handlers, "contacts.channels.delete", { id: row.id }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.channels.update", { id: row.id, verified: false }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(getChannel(row.id)).toMatchObject({ verified: true, verifiedBy: "operator" });
    });
  }

  it("refuses channel adds from a write-only device on both the operator card and other contacts", async () => {
    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    const opId = (opRes.data.contact as { id: string }).id;
    expect(
      await call(
        handlers,
        "contacts.channels.add",
        { contactId: opId, channel: "email", address: "extra@example.com", verified: true },
        writeOnlyDevice,
      ),
    ).toMatchObject({ ok: false, data: { error: "operator_only" } });
    expect(
      await call(
        handlers,
        "contacts.channels.add",
        { contactId: opId, channel: "email", address: "maybe@example.com" },
        writeOnlyDevice,
      ),
    ).toMatchObject({ ok: false, data: { error: "operator_only" } });
    expect((getContact(opId)?.channels ?? []).some((c) => c.address === "extra@example.com")).toBe(false);
    expect((getContact(opId)?.channels ?? []).some((c) => c.address === "maybe@example.com")).toBe(false);

    const other = createContact({ displayName: "Rae", kind: "external" });
    expect(
      await call(
        handlers,
        "contacts.channels.add",
        { contactId: other.id, channel: "email", address: "rae@example.com", verified: true },
        writeOnlyDevice,
      ),
    ).toMatchObject({ ok: false, data: { error: "operator_only" } });
    expect(getContact(other.id)?.channels ?? []).toEqual([]);

    const addedByOwnerApp = await call(
      handlers,
      "contacts.channels.add",
      { contactId: other.id, channel: "email", address: "rae@example.com", verified: true },
      ownerMintedApp,
    );
    expect(addedByOwnerApp.ok, JSON.stringify(addedByOwnerApp.data)).toBe(true);
  });

  it("the owner adds a verified row to the operator's card, as before", async () => {
    const handlers = registerAndCapture();
    const opRes = await call(handlers, "contacts.operator.get", {});
    const opId = (opRes.data.contact as { id: string }).id;
    const added = await call(
      handlers,
      "contacts.channels.add",
      { contactId: opId, channel: "email", address: "second@example.com", verified: true },
      ownerClient,
    );
    expect(added.ok, JSON.stringify(added.data)).toBe(true);
    expect(added.data.channel).toMatchObject({ verified: true, verifiedBy: "operator" });
  });

  for (const [name, caller] of [
    ["a write-only device", writeOnlyDevice],
    ["an app no owner minted", nonOwnerMintedApp],
  ] as const) {
    it(`${name} cannot update a channel row; the owner can`, async () => {
      const handlers = registerAndCapture();
      const row = await operatorAlertRow(handlers);
      for (const patch of [
        { address: "other@example.com" },
        { account: "acct_other" },
        { targetMetadata: { email: "other@example.com" } },
        { label: "work" },
      ]) {
        expect(
          await call(handlers, "contacts.channels.update", { id: row.id, ...patch }, caller),
          JSON.stringify(patch),
        ).toMatchObject({ ok: false, data: { error: "operator_only" } });
      }
      expect(getChannel(row.id)).toMatchObject({
        address: "alerts@example.com",
        label: null,
        verified: true,
        verifiedBy: "operator",
      });
      const label = await call(handlers, "contacts.channels.update", { id: row.id, label: "work" }, ownerClient);
      expect(label.ok, JSON.stringify(label.data)).toBe(true);
      expect(getChannel(row.id)).toMatchObject({ label: "work", verified: true, verifiedBy: "operator" });
    });
  }

  it("the owner deletes channels on both the operator card and other contacts; write-only devices are refused", async () => {
    const handlers = registerAndCapture();
    const row = await operatorAlertRow(handlers);
    expect(await call(handlers, "contacts.channels.delete", { id: row.id }, ownerClient)).toMatchObject({ ok: true });
    expect(getChannel(row.id)).toBeNull();

    const other = createContact({ displayName: "Betsy", kind: "external" });
    const otherRow = addChannel({
      contactId: other.id,
      channel: "email",
      address: "betsy@example.com",
      verified: true,
    });
    expect(await call(handlers, "contacts.channels.delete", { id: otherRow.id }, writeOnlyDevice)).toMatchObject({
      ok: false,
      data: { error: "operator_only" },
    });
    expect(getChannel(otherRow.id)).not.toBeNull();
    expect(await call(handlers, "contacts.channels.delete", { id: otherRow.id }, ownerClient)).toMatchObject({
      ok: true,
    });
    expect(getChannel(otherRow.id)).toBeNull();
  });

  it("requires the owner's own connection for contact create, update, delete, merge, and list delete", async () => {
    const handlers = registerAndCapture();
    const extraList = createContactList({ name: "Temporary" });
    const first = createContact({ displayName: "Robin", kind: "external" });
    const second = createContact({ displayName: "Morgan", kind: "customer" });
    addChannel({ contactId: first.id, channel: "telegram", address: "4155550100" });

    for (const caller of [writeOnlyDevice, nonOwnerMintedApp, null, undefined]) {
      expect(
        await call(handlers, "contacts.create", { displayName: "New", kind: "external", isPrimary: true }, caller),
      ).toMatchObject({ ok: false, data: { error: "operator_only" } });
      expect(
        await call(
          handlers,
          "contacts.update",
          { id: first.id, kind: "team", isPrimary: true, listId: extraList.id },
          caller,
        ),
      ).toMatchObject({ ok: false, data: { error: "operator_only" } });
      expect(await call(handlers, "contacts.delete", { id: first.id }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.merge", { from: first.id, into: second.id }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.lists.delete", { id: extraList.id }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
    }

    expect(getContact(first.id)).toMatchObject({ displayName: "Robin", kind: "external", isPrimary: false });
    expect(getContact(second.id)).not.toBeNull();
    expect(await call(handlers, "contacts.merge", { from: first.id, into: second.id }, ownerClient)).toMatchObject({
      ok: true,
      data: { movedChannels: 1 },
    });
    expect(await call(handlers, "contacts.lists.delete", { id: extraList.id }, ownerMintedApp)).toMatchObject({
      ok: true,
      data: { deletedId: extraList.id },
    });
  });

  it("requires the owner's own connection to add or verify a person's Telegram channel", async () => {
    const handlers = registerAndCapture();
    const person = createContact({ displayName: "Robin", kind: "external" });
    for (const caller of [writeOnlyDevice, nonOwnerMintedApp, null, undefined]) {
      expect(
        await call(
          handlers,
          "contacts.channels.add",
          { contactId: person.id, channel: "telegram", address: "4155550100", verified: true },
          caller,
        ),
      ).toMatchObject({ ok: false, data: { error: "operator_only" } });
    }
    const added = await call(
      handlers,
      "contacts.channels.add",
      { contactId: person.id, channel: "telegram", address: "4155550100" },
      ownerClient,
    );
    expect(added.ok, JSON.stringify(added.data)).toBe(true);
    const channelId = (added.data.channel as { id: string }).id;
    for (const caller of [writeOnlyDevice, nonOwnerMintedApp, null, undefined]) {
      expect(await call(handlers, "contacts.channels.update", { id: channelId, verified: true }, caller)).toMatchObject(
        { ok: false, data: { error: "operator_only" } },
      );
    }
    const verified = await call(handlers, "contacts.channels.update", { id: channelId, verified: true }, ownerClient);
    expect(verified.ok, JSON.stringify(verified.data)).toBe(true);
    expect(getChannel(channelId)).toMatchObject({ verified: true, verifiedBy: "operator" });
  });

  it("requires the owner's own connection for list create/update, avatars, operator hints, and channel tests", async () => {
    const handlers = registerAndCapture();
    const list = createContactList({ name: "Clients" });
    const person = createContact({ displayName: "Casey", kind: "external" });
    const row = addChannel({ contactId: person.id, channel: "email", address: "casey@example.com" });
    const onePixelPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    for (const caller of [writeOnlyDevice, nonOwnerMintedApp, null, undefined]) {
      expect(await call(handlers, "contacts.lists.create", { name: "Extra" }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.lists.update", { id: list.id, name: "Renamed" }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.avatar.set", { id: person.id, image: onePixelPng }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.avatar.remove", { id: person.id }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.operator.timezoneHint.set", { timezone: "UTC" }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.operator.languageHint.set", { language: "en-US" }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
      expect(await call(handlers, "contacts.channels.test", { rowId: row.id }, caller)).toMatchObject({
        ok: false,
        data: { error: "operator_only" },
      });
    }

    const previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "contacts-owner-checks-"));
    process.env.PLAYER_ONE_STATE_DIR = tempStateDir;
    try {
      const created = await call(handlers, "contacts.lists.create", { name: "Partners" }, ownerClient);
      expect(created.ok, JSON.stringify(created.data)).toBe(true);
      const createdId = (created.data.list as { id: string }).id;
      expect(
        await call(handlers, "contacts.lists.update", { id: createdId, name: "Key Partners" }, ownerMintedApp),
      ).toMatchObject({ ok: true });
      expect(
        await call(handlers, "contacts.avatar.set", { id: person.id, image: onePixelPng }, ownerClient),
      ).toMatchObject({ ok: true });
      expect(await call(handlers, "contacts.avatar.remove", { id: person.id }, ownerMintedApp)).toMatchObject({
        ok: true,
      });
      expect(
        await call(handlers, "contacts.operator.timezoneHint.set", { timezone: "UTC" }, ownerClient),
      ).toMatchObject({ ok: true, data: { timezoneHint: "UTC" } });
      expect(
        await call(handlers, "contacts.operator.languageHint.set", { language: "en-US" }, ownerMintedApp),
      ).toMatchObject({ ok: true, data: { languageHint: "en" } });
    } finally {
      resetOperatorTimeZoneForTests();
      resetOperatorLanguageForTests();
      if (previousStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
      }
      fs.rmSync(tempStateDir, { recursive: true, force: true });
    }
  });
});
