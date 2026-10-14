/**
 * `session.participants.get` against the real contacts store (SQLite in
 * memory); only the session entry is a double, because the session store is
 * the host's and the participants on it are what the ingress already wrote.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { a2aConversationRef } from "../../../a2a/conversation/hosted-session-key.js";
import type { SessionParticipant } from "../../../config/sessions/types.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../../player-one-db/orchestration-store.js";
import {
  addChannel,
  createContact,
  createContactList,
  deleteContact,
  getContact,
  mergeContacts,
  setContactAvatarRef,
  setOperatorContactAvatarRef,
  updateContact,
} from "../../../flowdown/runtime/contacts.js";

const session = vi.hoisted(() => ({
  participants: undefined as SessionParticipant[] | undefined,
  exists: true,
  keys: [] as string[],
}));

vi.mock("../../session-utils.lookup.js", () => ({
  loadSessionEntry: (sessionKey: string) => {
    session.keys.push(sessionKey);
    return {
      entry: session.exists ? { sessionId: "s1", updatedAt: 0, participants: session.participants } : undefined,
    };
  },
}));

import { registerSessionParticipantsGateway } from "./sessionParticipantsGateway.js";

type Handler = (ctx: {
  params: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

async function call(params: unknown) {
  const handlers = new Map<string, Handler>();
  registerSessionParticipantsGateway({
    registerGatewayMethod: (method: string, handler: Handler) => handlers.set(method, handler),
  } as never);
  const handler = handlers.get("session.participants.get");
  if (!handler) {
    throw new Error("session.participants.get was not registered");
  }
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handler({ params, respond: (ok, data) => (result = { ok, data }) });
  if (!result) {
    throw new Error("never responded");
  }
  return result;
}

const KEY = "agent:wanda:a2a:0123456789abcdef";

beforeEach(() => {
  setDbPathForTests(":memory:");
  createContactList({ id: "list_connections", name: "Connections" });
  session.participants = undefined;
  session.exists = true;
  session.keys = [];
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("session.participants.get", () => {
  it("joins each participant with its contact's current name, kind and verified mark", async () => {
    createContact({ id: "c_betsy", listId: "list_connections", displayName: "Betsy (of Max)", kind: "external" });
    addChannel({
      contactId: "c_betsy",
      channel: "a2a",
      address: "key1/subject-b",
      verified: true,
      verifiedBy: "platform",
    });
    createContact({
      id: "c_bot",
      listId: "list_connections",
      displayName: "Helper (of Max)",
      kind: "external",
      isAgent: true,
    });
    addChannel({ contactId: "c_bot", channel: "a2a", address: "key1/~agent.abc" });
    session.participants = [
      { id: "g1:ctx1", kind: "human", displayName: "Betsy", peerId: "peer_1", contactId: "c_betsy", isAgent: false },
      { id: "g1:ctx2", kind: "agent", displayName: "Helper", peerId: "peer_1", contactId: "c_bot", isAgent: true },
    ];
    // The operator renames her after she spoke: the read carries the new name.
    updateContact("c_betsy", { displayName: "Betsy Smith" });

    const result = await call({ sessionKey: ` ${KEY} ` });

    expect(result.ok).toBe(true);
    expect(session.keys).toEqual([KEY]);
    // The handle travels when the directory gives contacts one, and is compared
    // apart so this holds with or without the column.
    const participants = result.data.participants as Array<{ contact?: Record<string, unknown> }>;
    for (const [index, id] of ["c_betsy", "c_bot"].entries()) {
      const stored = (getContact(id) as { handle?: unknown } | null)?.handle;
      expect(participants[index]?.contact?.handle).toBe(typeof stored === "string" && stored ? stored : undefined);
      delete participants[index]?.contact?.handle;
    }
    expect(result.data).toEqual({
      sessionKey: KEY,
      participants: [
        {
          kind: "human",
          displayName: "Betsy",
          peerId: "peer_1",
          conversation: a2aConversationRef("g1:ctx1"),
          contact: {
            id: "c_betsy",
            listId: "list_connections",
            displayName: "Betsy Smith",
            isAgent: false,
            verified: true,
          },
        },
        {
          kind: "agent",
          displayName: "Helper",
          peerId: "peer_1",
          conversation: a2aConversationRef("g1:ctx2"),
          contact: {
            id: "c_bot",
            listId: "list_connections",
            displayName: "Helper (of Max)",
            isAgent: true,
            verified: false,
          },
        },
      ],
    });
    // Nothing of the conversation's own key crosses to the page.
    expect(JSON.stringify(result.data)).not.toContain("ctx1");
    expect(JSON.stringify(result.data)).not.toContain("subject-b");
  });

  it("draws a participant filed under a contact since merged as the contact it went into, with no chat rewrite", async () => {
    createContact({ id: "c_betsy", listId: "list_connections", displayName: "Betsy (of Max)", kind: "external" });
    addChannel({
      contactId: "c_betsy",
      channel: "a2a",
      address: "key1/subject-b",
      verified: true,
      verifiedBy: "platform",
    });
    createContact({ id: "c_kept", displayName: "Betsy Smith", kind: "customer" });
    setOperatorContactAvatarRef("c_kept", "/__avatars__/shared/contact-kept.webp?v=1");
    session.participants = [
      { id: "g1:ctx1", kind: "human", displayName: "Betsy", peerId: "peer_1", contactId: "c_betsy", isAgent: false },
    ];
    expect((await mergeContacts({ from: "c_betsy", into: "c_kept", by: "operator" })).ok).toBe(true);

    const participants = (await call({ sessionKey: KEY })).data.participants as Array<{
      contact?: Record<string, unknown>;
    }>;

    expect(participants).toHaveLength(1);
    expect(participants[0]?.contact).toMatchObject({
      id: "c_kept",
      listId: "list_main",
      displayName: "Betsy Smith",
      verified: true,
      avatarRef: "/__avatars__/shared/contact-kept.webp?v=1",
      handle: getContact("c_kept")?.handle,
    });
    // The entry was read, never written.
    expect(session.participants?.[0]?.contactId).toBe("c_betsy");
  });

  it("carries the contact's picture, and nothing in its place when it has none", async () => {
    const face = "/__avatars__/shared/peer-0123456789abcdef0123456789abcdef01234567?v=1";
    createContact({ id: "c_bot", listId: "list_connections", displayName: "Helper", kind: "external", isAgent: true });
    createContact({ id: "c_betsy", listId: "list_connections", displayName: "Betsy", kind: "external" });
    await setContactAvatarRef("c_bot", face);
    session.participants = [
      { id: "g1:ctx1", kind: "agent", displayName: "Helper", peerId: "peer_1", contactId: "c_bot", isAgent: true },
      { id: "g1:ctx2", kind: "human", displayName: "Betsy", peerId: "peer_1", contactId: "c_betsy", isAgent: false },
    ];

    const participants = (await call({ sessionKey: KEY })).data.participants as Array<{
      contact?: Record<string, unknown>;
    }>;

    expect(participants[0]?.contact?.avatarRef).toBe(face);
    expect(participants[1]?.contact).not.toHaveProperty("avatarRef");
  });

  it("answers the stored attribution alone for a row with no contact, or a contact since deleted", async () => {
    createContact({ id: "c_gone", listId: "list_connections", displayName: "Gone", kind: "external" });
    deleteContact("c_gone");
    session.participants = [
      { id: "g1:old", kind: "human", displayName: "Old Row", peerId: "peer_1" },
      { id: "g1:gone", kind: "visitor", displayName: "Visitor", peerId: "peer_2", contactId: "c_gone" },
    ];

    const result = await call({ sessionKey: KEY });

    expect(result.data.participants).toEqual([
      { kind: "human", displayName: "Old Row", peerId: "peer_1", conversation: a2aConversationRef("g1:old") },
      { kind: "visitor", displayName: "Visitor", peerId: "peer_2", conversation: a2aConversationRef("g1:gone") },
    ]);
  });

  it("is empty for a chat that has nobody from outside, or no entry at all", async () => {
    expect((await call({ sessionKey: KEY })).data.participants).toEqual([]);
    session.exists = false;
    expect((await call({ sessionKey: KEY })).data.participants).toEqual([]);
  });

  it("refuses a call without a session key, and says which field", async () => {
    const result = await call({});
    expect(result.ok).toBe(false);
    expect(result.data.error).toBe("missing_field");
    expect(String(result.data.message)).toContain("sessionKey");
  });
});
