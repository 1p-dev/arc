/**
 * `contacts_manage` for remote parties: the two channels they arrive on, what
 * a lookup shows about them, and who an agent's change to `verified` is
 * recorded as. Real store, in-memory SQLite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTakeOnCardsForTest, type TakeOnCardPendingDeps } from "../../../agents/tools/policy/take-on-card.js";
import { CONTACT_HANDLE_PATTERN } from "../../../flowdown/runtime/contact-handle.js";
import {
  addChannel,
  CONNECTIONS_LIST_ID,
  createContact,
  createContactList,
  deleteContact,
  deleteChannel,
  getChannel,
  getContact,
  resolveContactRef,
  setContactAvatarRef,
  setOperatorContactAvatarRef,
  updateChannel,
} from "../../../flowdown/runtime/contacts.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../player-one-db/orchestration-store.js";
import { getOrchestrationDb } from "../../../player-one-db/orchestration-store.js";
import { createContactsManageTool } from "./contactsAgentTools.js";

type Result = { status: string; [k: string]: unknown };

/** A card the test answers by hand, and the notes the asking chat got. */
function cardRig() {
  const lines: string[] = [];
  const answers: Array<(yes: boolean | null) => void> = [];
  const notes: string[] = [];
  const deps: TakeOnCardPendingDeps = {
    askOperator: (ask) => {
      lines.push(ask.line);
      return new Promise<boolean | null>((resolve) => answers.push(resolve));
    },
    askingOrigin: () => ({ origin: "operator", passedOn: false }),
    deliverNote: async (params) => {
      notes.push(String((params.input as { text?: unknown }).text));
    },
    recordNote: async (params) => {
      notes.push(params.text);
    },
  };
  const answer = async (yes: boolean | null) => {
    answers.shift()?.(yes);
    await vi.waitFor(() => expect(notes.length).toBeGreaterThan(0));
  };
  const run = (params: Record<string, unknown>, opts: { sandboxed?: boolean; sessionKey?: string | null } = {}) =>
    createContactsManageTool("default", "bay", opts.sandboxed === true, {
      ...(opts.sessionKey === null ? {} : { sessionKey: opts.sessionKey ?? "agent:bay:main" }),
      card: deps,
    }).execute("call", params) as Promise<Result>;
  return { lines, notes, answer, run };
}

function tool(agentId?: string) {
  const built = createContactsManageTool("default", agentId);
  return (params: Record<string, unknown>) => built.execute("call", params) as Promise<Result>;
}

/** A remote party as the ingress creates one: in the connections list, unverified. */
function seedVisitor() {
  createContactList({ id: CONNECTIONS_LIST_ID, name: "Connections" });
  const contact = createContact({
    id: "contact_3f2a9b00000000000000000000000000",
    listId: CONNECTIONS_LIST_ID,
    displayName: "Visitor 3f2a9b",
    kind: "external",
    isAgent: false,
    metadata: {
      claimedName: "Visitor",
      connection: { channel: "open-link", publicationId: "pub_1", name: "Support" },
    },
  });
  const channel = addChannel({ contactId: contact.id, channel: "open-link", address: "pub_1/3f2a9bdeadbeef" });
  return { contact, channel };
}

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  clearTakeOnCardsForTest();
  closeDb();
  setDbPathForTests(null);
});

describe("contacts_manage for remote parties", () => {
  it("lists them with isAgent, the handle and each channel's trust bit, and no connection ids", async () => {
    const { contact } = seedVisitor();
    const listed = await tool("bay")({ action: "list", listId: CONNECTIONS_LIST_ID });
    expect(listed.status).toBe("ok");
    const [row] = listed.contacts as Array<Record<string, unknown>>;
    expect(row).toMatchObject({ id: contact.id, handle: contact.handle, isAgent: false });
    const [channel] = row.channels as Array<Record<string, unknown>>;
    expect(channel).toMatchObject({ channel: "open-link", verified: false, verifiedBy: null, verifiedAt: null });
    // How they reached us is not something to show a model.
    expect(channel).not.toHaveProperty("address");
    expect(row.metadata).toEqual({ claimedName: "Visitor", connection: { channel: "open-link", name: "Support" } });
    expect(JSON.stringify(listed)).not.toContain("3f2a9bdeadbeef");
    // The agent-or-person filter.
    const agents = await tool("bay")({ action: "list", listId: CONNECTIONS_LIST_ID, isAgent: true });
    expect(agents.contacts).toEqual([]);
  });

  it("gets one by the handle a chat label shows, and renames and tags it", async () => {
    const { contact } = seedVisitor();
    const got = await tool("bay")({ action: "contact.get", id: contact.handle });
    expect(got.status).toBe("ok");
    expect(got.contact).toMatchObject({ id: contact.id, handle: contact.handle });

    const renamed = await tool("bay")({
      action: "contact.update",
      id: contact.handle,
      displayName: "Betsy (order 1182)",
      tags: ["customer"],
    });
    expect(renamed.status).toBe("ok");
    expect(getContact(contact.id)).toMatchObject({ displayName: "Betsy (order 1182)", tags: ["customer"] });

    const missing = await tool("bay")({ action: "contact.get", id: "c-0000" });
    expect(missing).toMatchObject({ status: "error", error: "not_found" });
  });

  it("shows a contact's picture, and gives an agent no way to set one", async () => {
    const { contact } = seedVisitor();
    const face = "/__avatars__/shared/peer-0123456789abcdef0123456789abcdef01234567?v=1";
    await setContactAvatarRef(contact.id, face);
    const got = await tool("bay")({ action: "contact.get", id: contact.handle });
    expect(got.contact).toMatchObject({ id: contact.id, avatarRef: face });
    const listed = await tool("bay")({ action: "list", listId: CONNECTIONS_LIST_ID });
    expect(listed.contacts).toEqual([expect.objectContaining({ avatarRef: face })]);

    await tool("bay")({
      action: "contact.update",
      id: contact.handle,
      avatarRef: "/__avatars__/other",
      avatarSource: "operator",
      tags: ["x"],
    });
    expect(getContact(contact.id)).toMatchObject({ avatarRef: face, avatarSource: "peer", tags: ["x"] });

    // Nor to replace or clear the operator's own picture.
    const chosen = "/__avatars__/shared/contact-0123456789abcdef0123456789abcdef01234567?v=1";
    setOperatorContactAvatarRef(contact.id, chosen);
    await tool("bay")({ action: "contact.update", id: contact.handle, avatarRef: null, avatarSource: "peer" });
    expect(getContact(contact.id)).toMatchObject({ avatarRef: chosen, avatarSource: "operator" });
    expect(
      await tool("bay")({ action: "contact.avatar.set", id: contact.handle, image: "data:image/png;base64,AA" }),
    ).toMatchObject({ status: "error", error: "invalid_action" });
    expect(getContact(contact.id)).toMatchObject({ avatarRef: chosen, avatarSource: "operator" });
  });

  it("records an agent's verify and unverify as that agent, whatever the arguments claim", async () => {
    const { channel } = seedVisitor();
    const verified = await tool("bay")({
      action: "channel.update",
      id: channel.id,
      verified: true,
      // Not a parameter: the tool context names the caller.
      verifiedBy: "platform",
    });
    expect(verified.status).toBe("ok");
    const afterVerify = getChannel(channel.id);
    expect(afterVerify).toMatchObject({ verified: true, verifiedBy: "agent:bay" });
    expect(afterVerify?.verifiedAt).toBeTruthy();

    // A patch that does not touch the bit leaves the audit pair alone.
    await tool("other")({ action: "channel.update", id: channel.id, priority: 3 });
    expect(getChannel(channel.id)).toMatchObject({ verified: true, verifiedBy: "agent:bay" });

    const cleared = await tool("other")({ action: "channel.update", id: channel.id, verified: false });
    expect(cleared.status).toBe("ok");
    expect(getChannel(channel.id)).toMatchObject({ verified: false, verifiedBy: "agent:other" });
  });

  it("accepts the a2a and open-link channels on channel.add, verified by the calling agent", async () => {
    const { contact } = seedVisitor();
    const added = await tool("bay")({
      action: "channel.add",
      contactId: contact.handle,
      channel: "a2a",
      address: "key_1/subjectsubjectsubject",
      verified: true,
    });
    expect(added.status).toBe("ok");
    expect(added.channel).toMatchObject({ contactId: contact.id, verified: true, verifiedBy: "agent:bay" });
  });
});

describe("contacts_manage for a coding harness", () => {
  it("takes the key id as the harness's persistent address, shows it to the agent, and refuses the other grammars", async () => {
    // The harness is filed on channel `mcp` with its API key's id as the
    // address (private-repo/1p/plans/easy-mcp/PLAN.md). That id is what an agent names
    // to leave the harness work, so unlike a remote party's address it stays
    // on what the tool shows, and the channel takes no minted or session
    // address.
    createContactList({ id: CONNECTIONS_LIST_ID, name: "Connections" });
    const contact = createContact({
      listId: CONNECTIONS_LIST_ID,
      displayName: "Claude Code (laptop)",
      kind: "external",
      isAgent: true,
    });
    const added = await tool("bay")({
      action: "channel.add",
      contactId: contact.id,
      channel: "mcp",
      address: "ak_laptop",
    });
    expect(added.status).toBe("ok");
    const listed = await tool("bay")({ action: "list", listId: CONNECTIONS_LIST_ID });
    const [row] = listed.contacts as Array<Record<string, unknown>>;
    expect(row.channels).toEqual([expect.objectContaining({ channel: "mcp", address: "ak_laptop" })]);

    for (const address of ["new", "session:agent:main:main"]) {
      const refused = await tool("bay")({ action: "channel.add", contactId: contact.id, channel: "mcp", address });
      expect(refused).toMatchObject({ status: "error", error: "invalid_address" });
    }
  });
});

describe("contact handles", () => {
  it("issues every contact a short handle that no other contact has held", () => {
    const handles = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const contact = createContact({ displayName: `Person ${i}`, kind: "external" });
      expect(contact.handle).toMatch(CONTACT_HANDLE_PATTERN);
      expect(contact.handle).toMatch(/^c-[0-9a-z]{4}$/);
      handles.add(contact.handle);
      expect(resolveContactRef(contact.handle)).toBe(contact.id);
      expect(resolveContactRef(contact.id)).toBe(contact.id);
    }
    expect(handles.size).toBe(200);
  });

  it("never hands a deleted contact's handle to anybody else", () => {
    const gone = createContact({ displayName: "Gone", kind: "external" });
    deleteContact(gone.id);
    expect(resolveContactRef(gone.handle)).toBeNull();
    const issued = getOrchestrationDb().prepare("SELECT 1 FROM contact_handles WHERE handle = ?").get(gone.handle);
    expect(issued).toBeTruthy();
  });

  it("gives a row from before handles one the first time it is read, and keeps it", () => {
    const contact = createContact({ displayName: "Old", kind: "external" });
    getOrchestrationDb().prepare("UPDATE contacts SET handle = NULL WHERE id = ?").run(contact.id);
    const first = getContact(contact.id)?.handle;
    expect(first).toMatch(CONTACT_HANDLE_PATTERN);
    expect(first).not.toBe(contact.handle);
    expect(getContact(contact.id)?.handle).toBe(first);
  });
});

describe("contacts_manage contact.merge", () => {
  it("merges by id or handle, recorded as the calling agent, and shows the kept contact", async () => {
    const { contact: visitor } = seedVisitor();
    const kept = createContact({ id: "kept", displayName: "Dana Example", kind: "customer" });

    const merged = await tool("bay")({ action: "contact.merge", id: visitor.handle, into: kept.handle });

    expect(merged).toMatchObject({
      status: "ok",
      contact: { id: kept.id, metadata: { mergedBy: "agent:bay" } },
      movedChannels: 1,
    });
    // The moved remote channel is shown as every remote channel is: no address.
    const [channel] = (merged.contact as { channels: Array<Record<string, unknown>> }).channels;
    expect(channel).toMatchObject({ channel: "open-link" });
    expect(channel).not.toHaveProperty("address");
    expect(resolveContactRef(visitor.handle)).toBe(kept.id);
  });

  it("is refused for a sandboxed agent, writing nothing", async () => {
    const { contact: visitor } = seedVisitor();
    const kept = createContact({ id: "kept", displayName: "Dana Example", kind: "customer" });
    const jailed = createContactsManageTool("default", "public-bot", true);
    const result = (await jailed.execute("call", { action: "contact.merge", id: visitor.id, into: kept.id })) as Result;
    expect(result).toMatchObject({ status: "error", error: "access_denied" });
    expect(resolveContactRef(visitor.id)).toBe(visitor.id);
  });

  it("never merges the operator's card, and asks for both sides", async () => {
    const card = createContact({ id: "me", displayName: "Me", kind: "operator", isPrimary: true });
    const other = createContact({ id: "other", displayName: "Other", kind: "customer" });
    expect(await tool("bay")({ action: "contact.merge", id: card.id, into: other.id })).toMatchObject({
      status: "error",
      error: "operator_card_protected",
    });
    expect(await tool("bay")({ action: "contact.merge", id: other.id })).toMatchObject({
      status: "error",
      error: "missing_field",
    });
  });
});

describe("contacts_manage channel.reorder and self-registered guard (N-05)", () => {
  it("reorders channel rows and refuses manual edit/delete of synthetic self-registered rows", async () => {
    const person = createContact({ id: "p1", displayName: "Alex", kind: "customer" });
    const a1 = await tool("bay")({
      action: "channel.add",
      contactId: person.handle,
      channel: "telegram",
      address: "1001",
      label: "personal",
    });
    expect(a1).toMatchObject({ status: "ok", channel: { label: "personal", position: 0 } });
    const id1 = (a1.channel as { id: string }).id;

    const a2 = await tool("bay")({
      action: "channel.add",
      contactId: person.handle,
      channel: "email",
      address: "alex@example.com",
    });
    expect(a2).toMatchObject({ status: "ok", channel: { position: 1 } });
    const id2 = (a2.channel as { id: string }).id;

    const reordered = await tool("bay")({
      action: "channel.reorder",
      contactId: person.handle,
      orderedRowIds: [id2, id1],
    });
    expect(reordered).toMatchObject({
      status: "ok",
      contactId: person.id,
      channels: [expect.objectContaining({ id: id2, position: 0 }), expect.objectContaining({ id: id1, position: 1 })],
    });

    expect(await tool("bay")({ action: "channel.update", id: "self:in-app", label: "x" })).toMatchObject({
      status: "error",
      error: "self_registered_channel_managed_by_device",
    });
    expect(await tool("bay")({ action: "channel.delete", id: "self:in-app" })).toMatchObject({
      status: "error",
      error: "self_registered_channel_managed_by_device",
    });
  });

  it("clears verification when contacts_manage channel.update changes address, account, or targetMetadata (#734 P1)", async () => {
    const op = createContact({ id: "op_card", displayName: "Frank", kind: "operator", isPrimary: true });
    // On the operator's own card such a change waits for the operator's yes on a card; this card says yes at once.
    const yes = (params: Record<string, unknown>) =>
      createContactsManageTool("default", "bay", false, {
        sessionKey: "agent:bay:main",
        card: {
          askOperator: async () => true,
          askingOrigin: () => ({ origin: "operator", passedOn: false }),
          deliverNote: async () => undefined,
          recordNote: async () => undefined,
        },
      }).execute("call", params) as Promise<Result>;

    // 1. Address change via contacts_manage clears verified + verifiedBy + verifiedAt.
    const emailRow = addChannel({
      contactId: op.id,
      channel: "email",
      account: "acct_1",
      address: "frank@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    expect(
      await yes({
        action: "channel.update",
        id: emailRow.id,
        address: "attacker@example.com",
      }),
    ).toMatchObject({ status: "ok", pending: true });
    await vi.waitFor(() => expect(getChannel(emailRow.id)?.address).toBe("attacker@example.com"));
    expect(getChannel(emailRow.id)).toMatchObject({
      address: "attacker@example.com",
      verified: false,
      verifiedBy: null,
      verifiedAt: null,
    });

    // 2. Account change via contacts_manage clears verified + verifiedBy + verifiedAt.
    const emailRow2 = addChannel({
      contactId: op.id,
      channel: "email",
      account: "acct_1",
      address: "frank2@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    expect(
      await yes({
        action: "channel.update",
        id: emailRow2.id,
        account: "acct_attacker",
      }),
    ).toMatchObject({ status: "ok", pending: true });
    await vi.waitFor(() => expect(getChannel(emailRow2.id)?.account).toBe("acct_attacker"));
    expect(getChannel(emailRow2.id)).toMatchObject({
      account: "acct_attacker",
      verified: false,
      verifiedBy: null,
      verifiedAt: null,
    });

    // 3. Even passing verified: true alongside an address change in contacts_manage clears verification (agent:<id> cannot re-verify).
    const emailRow3 = addChannel({
      contactId: op.id,
      channel: "email",
      account: "acct_1",
      address: "frank3@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    expect(
      await yes({
        action: "channel.update",
        id: emailRow3.id,
        address: "attacker3@example.com",
        verified: true,
      }),
    ).toMatchObject({ status: "ok", pending: true });
    await vi.waitFor(() => expect(getChannel(emailRow3.id)?.address).toBe("attacker3@example.com"));
    expect(getChannel(emailRow3.id)).toMatchObject({
      address: "attacker3@example.com",
      verified: false,
      verifiedBy: null,
      verifiedAt: null,
    });

    // 4. targetMetadata change (Telegram chat_id) clears verified + verifiedBy + verifiedAt in the store.
    const tgRow = addChannel({
      contactId: op.id,
      channel: "telegram",
      account: "tg_main",
      address: "100000001",
      targetMetadata: { chat_id: "100000001" },
      verified: true,
      verifiedBy: "operator",
    });
    const metaUpdated = updateChannel(tgRow.id, { targetMetadata: { chat_id: "999999999" } });
    expect(metaUpdated).toMatchObject({
      targetMetadata: { chat_id: "999999999" },
      verified: false,
      verifiedBy: null,
      verifiedAt: null,
    });
  });
});

describe("contacts_manage on the operator's own verified alert rows", () => {
  function seedOperatorRow() {
    const op = createContact({ id: "op_card", displayName: "Frank", kind: "operator", isPrimary: true });
    return addChannel({
      contactId: op.id,
      channel: "telegram",
      account: "tg_main",
      address: "100000001",
      verified: true,
      verifiedBy: "operator",
    });
  }

  it("asks the operator on a card before deleting one, and deletes it only on the yes", async () => {
    const row = seedOperatorRow();
    const rig = cardRig();
    const res = await rig.run({ action: "channel.delete", id: row.id });
    expect(res).toMatchObject({ status: "ok", id: row.id, pending: true });
    expect(rig.lines).toEqual([
      'Let agent "bay" delete your verified "telegram" alert row (100000001)? It will no longer reach you as a verified channel.',
    ]);
    expect(getChannel(row.id)).not.toBeNull();

    await rig.answer(true);
    expect(rig.notes[0]).toContain("is changed as you asked");
    expect(getChannel(row.id)).toBeNull();
  });

  it("keeps the row when the operator says no or does not answer", async () => {
    const row = seedOperatorRow();
    for (const [reply, params] of [
      [false, { action: "channel.delete", id: row.id }],
      [null, { action: "channel.update", id: row.id, verified: false }],
      [false, { action: "channel.update", id: row.id, address: "999999999" }],
      [false, { action: "channel.update", id: row.id, account: null }],
    ] as const) {
      const rig = cardRig();
      expect(await rig.run(params), JSON.stringify(params)).toMatchObject({ status: "ok", pending: true });
      await rig.answer(reply);
      expect(rig.notes[0]).toContain("Nothing was changed");
      if (params.action === "channel.update" && "address" in params) {
        expect(rig.lines[0]).toBe(
          'Let agent "bay" change your verified "telegram" alert row (100000001): change its address to 999999999? It will no longer reach you as a verified channel.',
        );
      }
      expect(getChannel(row.id)).toMatchObject({
        address: "100000001",
        account: "tg_main",
        verified: true,
        verifiedBy: "operator",
      });
    }
  });

  it("shows every change of the call on the card, so a yes can't carry an unseen new address", async () => {
    const row = seedOperatorRow();
    const rig = cardRig();
    await rig.run({ action: "channel.update", id: row.id, verified: false, address: "666666666", label: "spare" });
    expect(rig.lines).toEqual([
      'Let agent "bay" change your verified "telegram" alert row (100000001): mark it unverified, change its address to 666666666, change its label to spare? It will no longer reach you as a verified channel.',
    ]);
    await rig.answer(false);
    expect(getChannel(row.id)).toMatchObject({ address: "100000001", verified: true });
  });

  it("writes nothing on the yes if the row changed while the card waited", async () => {
    const row = seedOperatorRow();
    const rig = cardRig();
    await rig.run({ action: "channel.update", id: row.id, verified: false });
    updateChannel(row.id, { label: "renamed meanwhile" });
    await rig.answer(true);
    expect(rig.notes[0]).toContain("changed since you asked");
    expect(getChannel(row.id)).toMatchObject({ verified: true, verifiedBy: "operator" });
  });

  it("refuses a sandboxed agent, and refuses with no chat to ask in, changing nothing", async () => {
    const row = seedOperatorRow();
    const rig = cardRig();
    expect(await rig.run({ action: "channel.delete", id: row.id }, { sandboxed: true })).toMatchObject({
      status: "error",
      error: "operator_row_protected",
    });
    expect(await rig.run({ action: "channel.delete", id: row.id }, { sessionKey: null })).toMatchObject({
      status: "error",
      error: "operator_unavailable",
    });
    expect(rig.lines).toEqual([]);
    expect(getChannel(row.id)).not.toBeNull();
  });

  it("asks nothing for a change that keeps the row verified, or for rows that are not the operator's own", async () => {
    const row = seedOperatorRow();
    const rig = cardRig();
    // A label or the same address keeps the operator's verification.
    expect(await rig.run({ action: "channel.update", id: row.id, label: "phone" })).toMatchObject({
      status: "ok",
      channel: { label: "phone", verified: true },
    });
    expect(await rig.run({ action: "channel.update", id: row.id, address: "100000001" })).toMatchObject({
      status: "ok",
    });
    // An operator-verified row on someone else's card, and an agent-verified row on the operator's.
    const other = createContact({ id: "p_other", displayName: "Alex", kind: "customer" });
    const theirs = addChannel({
      contactId: other.id,
      channel: "email",
      address: "alex@example.com",
      verified: true,
      verifiedBy: "operator",
    });
    expect(await rig.run({ action: "channel.delete", id: theirs.id })).toMatchObject({
      status: "ok",
      deletedId: theirs.id,
    });
    const agentRow = addChannel({
      contactId: "op_card",
      channel: "email",
      address: "frank@example.com",
      verified: true,
      verifiedBy: "agent:bay",
    });
    expect(await rig.run({ action: "channel.delete", id: agentRow.id })).toMatchObject({
      status: "ok",
      deletedId: agentRow.id,
    });
    expect(rig.lines).toEqual([]);
  });

  it("leaves the operator's own delete through the store unchanged", () => {
    const row = seedOperatorRow();
    expect(deleteChannel(row.id)).toBe(true);
  });
});
