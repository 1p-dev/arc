/**
 * The operator's own contact card: exactly one exists, and no path deletes,
 * demotes, re-kinds or moves it. Real store, in-memory SQLite, driven through
 * the store, the operator's RPCs and the agent's `contacts_manage` alike,
 * because each is a door the card must hold at.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { createContactsManageTool } from "../../gateway/easy-registrations/runtime/contactsAgentTools.js";
import { registerContactsGateway } from "../../gateway/easy-registrations/runtime/contactsGateway.js";
import {
  createContact,
  createContactList,
  deleteContact,
  getContact,
  listContacts,
  MAIN_LIST_ID,
  OperatorCardProtectedError,
  setOperatorContactAvatarRef,
  updateContact,
} from "./contacts.js";
import {
  ensureOperatorCard,
  getOperatorIdentity,
  OPERATOR_CARD_PLACEHOLDER_NAME,
  operatorCardName,
} from "./operator-card.js";

type Handler = (ctx: {
  params: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

function registerAndCapture(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  registerContactsGateway({
    registerGatewayMethod: (method: string, handler: Handler) => handlers.set(method, handler),
    logger: { warn: () => undefined, info: () => undefined },
  } as never);
  return handlers;
}

async function call(handlers: Map<string, Handler>, method: string, params: unknown) {
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handlers.get(method)?.({ params, respond: (ok, data) => (result = { ok, data }) });
  if (!result) {
    throw new Error(`${method} never responded`);
  }
  return result;
}

function operatorRows(): number {
  const row = getOrchestrationDb()
    .prepare("SELECT COUNT(*) AS n FROM contacts WHERE listId = ? AND kind = 'operator' AND isPrimary = 1")
    .get(MAIN_LIST_ID) as { n: number };
  return Number(row.n);
}

beforeEach(() => {
  setDbPathForTests(":memory:");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
});

describe("the operator's card always exists, once", () => {
  it("is created with the placeholder name when there is none, and the second ensure returns the same row", () => {
    const first = ensureOperatorCard();
    expect(first).toMatchObject({
      listId: MAIN_LIST_ID,
      kind: "operator",
      isPrimary: true,
      operatorCard: true,
      displayName: OPERATOR_CARD_PLACEHOLDER_NAME,
    });
    expect(ensureOperatorCard().id).toBe(first.id);
    expect(operatorRows()).toBe(1);
    // A generated id, so the card's picture path (keyed on it) is not guessable.
    expect(first.id).toMatch(/^contact_[0-9a-f]{32}$/);
  });

  it("promotes the one operator contact an instance already had rather than adding a second", () => {
    createContact({ id: "me", displayName: "Ada Example", kind: "operator" });
    const card = ensureOperatorCard();
    expect(card.id).toBe("me");
    expect(card.operatorCard).toBe(true);
    expect(listContacts({ listId: MAIN_LIST_ID, kind: "operator" })).toHaveLength(1);
  });

  it("keeps an existing primary operator as the card", () => {
    createContact({ id: "boss", displayName: "Ada Example", kind: "operator", isPrimary: true });
    createContact({ id: "deputy", displayName: "Bo Example", kind: "operator" });
    expect(ensureOperatorCard().id).toBe("boss");
    expect(operatorRows()).toBe(1);
  });

  it("exists from boot: registering the contacts methods ensures it", () => {
    expect(operatorRows()).toBe(0);
    registerAndCapture();
    expect(operatorRows()).toBe(1);
  });

  it("contacts.operator.get answers the card by itself, ensuring it after a restore replaced the main list", async () => {
    const handlers = registerAndCapture();
    const first = await call(handlers, "contacts.operator.get", {});
    expect(first).toMatchObject({ ok: true, data: { contact: { operatorCard: true, listId: MAIN_LIST_ID } } });
    // What `backup/apply-knowledge.ts` does to a restored list: the rows go wholesale.
    getOrchestrationDb().prepare("DELETE FROM contacts WHERE listId = ?").run(MAIN_LIST_ID);
    const healed = await call(handlers, "contacts.operator.get", {});
    expect(healed.ok).toBe(true);
    expect(operatorRows()).toBe(1);
  });

  it("reads the placeholder as no name, and a real one as the name", () => {
    expect(operatorCardName({ displayName: OPERATOR_CARD_PLACEHOLDER_NAME })).toBeUndefined();
    expect(operatorCardName({ displayName: "  Ada Example " })).toBe("Ada Example");
  });
});

describe("getOperatorIdentity: the one accessor every reader takes", () => {
  it("answers the card's name, line and picture, and no name while it is the placeholder", async () => {
    const card = ensureOperatorCard();
    expect(getOperatorIdentity()).toEqual({
      contactId: card.id,
      handle: card.handle,
      displayName: OPERATOR_CARD_PLACEHOLDER_NAME,
    });
    updateContact(card.id, { displayName: "Ada Example", description: "Head of AI" });
    const picture = "/__avatars__/shared/contact-0123456789abcdef0123456789abcdef01234567?v=1";
    setOperatorContactAvatarRef(card.id, picture);
    expect(getOperatorIdentity()).toEqual({
      contactId: card.id,
      handle: card.handle,
      displayName: "Ada Example",
      name: "Ada Example",
      description: "Head of AI",
      avatarRef: picture,
    });
    // And the RPC the UI reads it through says the same.
    const handlers = registerAndCapture();
    const read = await call(handlers, "contacts.operator.get", {});
    expect(read.data.identity).toEqual(getOperatorIdentity());
  });
});

describe("the operator's card cannot be deleted by any path", () => {
  it("the store refuses to delete, demote, re-kind or move it, and allows name and description", () => {
    const card = ensureOperatorCard();
    createContactList({ id: "list_other", name: "Other" });
    expect(() => deleteContact(card.id)).toThrow(OperatorCardProtectedError);
    expect(() => updateContact(card.id, { isPrimary: false })).toThrow(OperatorCardProtectedError);
    expect(() => updateContact(card.id, { kind: "team" })).toThrow(OperatorCardProtectedError);
    expect(() => updateContact(card.id, { listId: "list_other" })).toThrow(OperatorCardProtectedError);
    const edited = updateContact(card.id, { displayName: "Ada Example", description: "  Head of AI  " });
    expect(edited).toMatchObject({ displayName: "Ada Example", description: "Head of AI", operatorCard: true });
    expect(getContact(card.id)).not.toBeNull();
  });

  it("the operator's RPCs refuse it with a code the page can show", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    const deleted = await call(handlers, "contacts.delete", { id: card.id });
    expect(deleted).toMatchObject({ ok: false, data: { error: "operator_card_protected" } });
    const demoted = await call(handlers, "contacts.update", { id: card.id, isPrimary: false });
    expect(demoted).toMatchObject({ ok: false, data: { error: "operator_card_protected" } });
    const described = await call(handlers, "contacts.update", { id: card.id, description: "Head of AI" });
    expect(described).toMatchObject({ ok: true, data: { contact: { description: "Head of AI", operatorCard: true } } });
    const cleared = await call(handlers, "contacts.update", { id: card.id, description: null });
    expect((cleared.data.contact as { description?: string }).description).toBeUndefined();
    expect(getContact(card.id)).not.toBeNull();
  });

  it("contacts_manage refuses it, by id and by handle", async () => {
    const card = ensureOperatorCard();
    const manage = createContactsManageTool("default", "main");
    for (const id of [card.id, card.handle]) {
      const result = (await manage.execute("call", { action: "contact.delete", id })) as Record<string, unknown>;
      expect(result).toMatchObject({ status: "error", error: "operator_card_protected" });
    }
    const moved = (await manage.execute("call", { action: "contact.update", id: card.id, kind: "external" })) as Record<
      string,
      unknown
    >;
    expect(moved).toMatchObject({ status: "error", error: "operator_card_protected" });
    expect(getContact(card.id)?.operatorCard).toBe(true);
  });

  it("any other contact still deletes", () => {
    ensureOperatorCard();
    const other = createContact({ displayName: "Bo Example", kind: "team" });
    expect(deleteContact(other.id)).toBe(true);
  });
});
