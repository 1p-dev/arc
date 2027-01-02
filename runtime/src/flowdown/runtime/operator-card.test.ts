/**
 * The operator's own contact card: exactly one exists, and no path deletes,
 * demotes, re-kinds or moves it. Real store, in-memory SQLite, driven through
 * the store, the operator's RPCs and the agent's `contacts_manage` alike,
 * because each is a door the card must hold at.
 */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildOperatorNotificationModeLine,
  OPERATOR_NOTIFICATION_MODE_NONE,
} from "../../agents/prompt/operator-section.js";
import { playerOneStatePath } from "../../canon/paths.js";
import { createContactsManageTool } from "../../gateway/player-one-registrations/runtime/contactsAgentTools.js";
import { registerContactsGateway } from "../../gateway/player-one-registrations/runtime/contactsGateway.js";
import {
  readOperatorCardFacts,
  registerOperatorCardFacts,
  resetOperatorCardFactsForTests,
} from "../../infra/operator-card-facts.js";
import {
  OPERATOR_TIME_ZONE_HINT_FILENAME,
  resetOperatorTimeZoneForTests,
  resolveOperatorTimeZone,
} from "../../infra/operator-time-zone.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  agentNotesRevision,
  createContact,
  createContactList,
  deleteContact,
  getContact,
  listContacts,
  MAIN_LIST_ID,
  OPERATOR_AGENT_NOTES_MAX_BYTES,
  OperatorCardFieldRefusal,
  OperatorCardProtectedError,
  readOperatorCardNotes,
  setOperatorContactAvatarRef,
  updateContact,
} from "./contacts.js";
import {
  ensureOperatorCard,
  getOperatorIdentity,
  LEGACY_OPERATOR_CARD_PLACEHOLDER_NAME,
  OPERATOR_CARD_PLACEHOLDER_NAME,
  operatorCardName,
  readOperatorCardFactsFromStore,
} from "./operator-card.js";

type Handler = (ctx: {
  params: unknown;
  client?: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

const OWNER_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: "player-one-control-ui", mode: "ui" },
  },
};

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
  await handlers.get(method)?.({ params, client: OWNER_CLIENT, respond: (ok, data) => (result = { ok, data }) });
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
  resetOperatorTimeZoneForTests();
  resetOperatorCardFactsForTests();
  fs.rmSync(playerOneStatePath(OPERATOR_TIME_ZONE_HINT_FILENAME), { force: true });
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

describe("an operator with no name is Player One (operator ruling, 2026-10-16)", () => {
  it("starts a new card as Player One, shown as Player One with no name to tell anyone", () => {
    expect(OPERATOR_CARD_PLACEHOLDER_NAME).toBe("Player One");
    const card = ensureOperatorCard();
    expect(card.displayName).toBe("Player One");
    expect(getOperatorIdentity()).toEqual({ contactId: card.id, handle: card.handle, displayName: "Player One" });
    expect(readOperatorCardFactsFromStore()).toEqual({ activeMode: null });
  });

  it("distinguishes no active mode from a failed mode store read", () => {
    const card = ensureOperatorCard();
    updateContact(card.id, { displayName: "Ada Example" });
    registerOperatorCardFacts(readOperatorCardFactsFromStore);

    // Store read succeeded and returned no active mode -> explicit null -> "Notification mode: none."
    expect(readOperatorCardFactsFromStore()).toEqual({ name: "Ada Example", activeMode: null });
    expect(buildOperatorNotificationModeLine({ agentId: "main", sessionKey: "agent:main:main" })).toBe(
      OPERATOR_NOTIFICATION_MODE_NONE,
    );

    // Store read throws -> activeMode stays undefined -> emit no mode line rather than claiming none.
    getOrchestrationDb().exec("DROP TABLE contact_active_modes");
    expect(readOperatorCardFactsFromStore()).toEqual({ name: "Ada Example" });
    expect(buildOperatorNotificationModeLine({ agentId: "main", sessionKey: "agent:main:main" })).toBe("");
  });

  it("renames a card still holding the old placeholder to Player One, still as no name given", () => {
    createContact({ id: "me", displayName: LEGACY_OPERATOR_CARD_PLACEHOLDER_NAME, kind: "operator", isPrimary: true });
    expect(operatorCardName({ displayName: "Operator" })).toBeUndefined();
    expect(getOperatorIdentity()).toMatchObject({ contactId: "me", displayName: "Player One" });
    expect(getOperatorIdentity().name).toBeUndefined();
    expect(readOperatorCardFactsFromStore()?.name).toBeUndefined();
    // The stored card now says Player One too, so the Contacts page matches.
    expect(getContact("me")?.displayName).toBe("Player One");
  });

  it("keeps a name the operator gave", () => {
    createContact({ id: "me", displayName: "Ada Example", kind: "operator", isPrimary: true });
    expect(getOperatorIdentity()).toMatchObject({ displayName: "Ada Example", name: "Ada Example" });
    expect(readOperatorCardFactsFromStore()?.name).toBe("Ada Example");
    expect(getContact("me")?.displayName).toBe("Ada Example");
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

describe("the card's notes for agents and time zone", () => {
  const NOTES = "# About the operator\n\n- Prefers short answers.\n";

  it("are written through contacts.update on the card and read back by its own reads only", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    const written = await call(handlers, "contacts.update", {
      id: card.id,
      agentNotes: NOTES,
      timezone: "Europe/Malta",
    });
    expect(written).toMatchObject({
      ok: true,
      data: {
        contact: {
          operatorCard: true,
          agentNotes: NOTES,
          agentNotesRevision: agentNotesRevision(NOTES),
          timezone: "Europe/Malta",
        },
      },
    });
    const operator = await call(handlers, "contacts.operator.get", {});
    expect(operator.data.contact).toMatchObject({ agentNotes: NOTES, timezone: "Europe/Malta" });
    expect(operator.data.agentNotesMaxBytes).toBe(OPERATOR_AGENT_NOTES_MAX_BYTES);
    expect(operator.data.identity).toMatchObject({ timezone: "Europe/Malta" });
    const single = await call(handlers, "contacts.get", { id: card.id });
    expect(single.data.contact).toMatchObject({ agentNotes: NOTES });
    // No ordinary contact read carries the notes: not a list, not the store's
    // own read, not the agent's contacts tool.
    const listed = await call(handlers, "contacts.list", { listId: MAIN_LIST_ID });
    const row = (listed.data.contacts as Record<string, unknown>[]).find((contact) => contact.id === card.id);
    expect(row).toMatchObject({ timezone: "Europe/Malta" });
    expect(row).not.toHaveProperty("agentNotes");
    expect(getContact(card.id)).not.toHaveProperty("agentNotes");
    const manage = createContactsManageTool("default", "main");
    const shown = await manage.execute("call", { action: "contact.get", id: card.id });
    if (shown.status !== "ok") {
      throw new Error(`contact.get was refused: ${shown.message}`);
    }
    expect(shown.contact).toMatchObject({ id: card.id });
    expect(shown.contact).not.toHaveProperty("agentNotes");
    expect(shown.contact).not.toHaveProperty("agentNotesRevision");
  });

  it("leaves the notes alone on a name or description edit, and clears them with null", () => {
    const card = ensureOperatorCard();
    updateContact(card.id, { agentNotes: NOTES, timezone: "Asia/Tokyo" });
    updateContact(card.id, { displayName: "Ada Example" });
    expect(readOperatorCardNotes(card.id)?.agentNotes).toBe(NOTES);
    expect(getContact(card.id)?.timezone).toBe("Asia/Tokyo");
    updateContact(card.id, { agentNotes: null, timezone: null });
    expect(readOperatorCardNotes(card.id)).toEqual({ agentNotes: null, agentNotesRevision: agentNotesRevision(null) });
    expect(getContact(card.id)).not.toHaveProperty("timezone");
  });

  it("refuses them on any other contact, storing nothing", async () => {
    const handlers = registerAndCapture();
    ensureOperatorCard();
    const other = createContact({ displayName: "Bo Example", kind: "team" });
    for (const params of [{ agentNotes: NOTES }, { timezone: "Europe/Malta" }]) {
      const refused = await call(handlers, "contacts.update", { id: other.id, displayName: "Changed", ...params });
      expect(refused).toMatchObject({ ok: false, data: { error: "invalid_params" } });
    }
    expect(getContact(other.id)).toMatchObject({ displayName: "Bo Example" });
    expect(getContact(other.id)).not.toHaveProperty("timezone");
    expect(readOperatorCardNotes(other.id)).toBeNull();
  });

  it("refuses a zone that is not a canonical IANA name with the form and suggestions, storing nothing from the update", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    updateContact(card.id, { timezone: "Europe/Malta" });
    for (const timezone of ["CET", "GMT+2", "Malta", "+02:00", 2]) {
      const refused = await call(handlers, "contacts.update", {
        id: card.id,
        displayName: "Should Not Land",
        agentNotes: NOTES,
        timezone,
      });
      expect(refused.ok).toBe(false);
      expect(refused.data).toMatchObject({ error: "invalid_timezone" });
      expect(refused.data.expected).toEqual(expect.stringContaining("Region/City"));
      expect(Array.isArray(refused.data.suggestions)).toBe(true);
    }
    expect(getContact(card.id)).toMatchObject({
      displayName: OPERATOR_CARD_PLACEHOLDER_NAME,
      timezone: "Europe/Malta",
    });
    expect(readOperatorCardNotes(card.id)?.agentNotes).toBeNull();
  });

  it("refuses notes over the cap, storing nothing", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    const refused = await call(handlers, "contacts.update", {
      id: card.id,
      agentNotes: "x".repeat(OPERATOR_AGENT_NOTES_MAX_BYTES + 1),
    });
    expect(refused).toMatchObject({
      ok: false,
      data: { error: "notes_too_long", maxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES },
    });
    expect(readOperatorCardNotes(card.id)?.agentNotes).toBeNull();
    // Exactly at the cap is accepted.
    const atCap = "é".repeat(OPERATOR_AGENT_NOTES_MAX_BYTES / 2);
    expect(updateContact(card.id, { agentNotes: atCap })).not.toBeNull();
    expect(() => updateContact(card.id, { agentNotes: `${atCap}x` })).toThrow(OperatorCardFieldRefusal);
  });

  it("refuses a write against a revision that is no longer current", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    const before = readOperatorCardNotes(card.id)?.agentNotesRevision;
    updateContact(card.id, { agentNotes: NOTES });
    const stale = await call(handlers, "contacts.update", {
      id: card.id,
      agentNotes: "overwrite",
      agentNotesRevision: before,
    });
    expect(stale).toMatchObject({
      ok: false,
      data: { error: "revision_conflict", agentNotesRevision: agentNotesRevision(NOTES) },
    });
    expect(readOperatorCardNotes(card.id)?.agentNotes).toBe(NOTES);
    const fresh = await call(handlers, "contacts.update", {
      id: card.id,
      agentNotes: "overwrite",
      agentNotesRevision: agentNotesRevision(NOTES),
    });
    expect(fresh.ok).toBe(true);
  });

  it("reaches every agent's turn through the reader the contacts registration installs at boot", () => {
    const card = ensureOperatorCard();
    expect(readOperatorCardFacts()).toBeUndefined();
    registerAndCapture();
    expect(readOperatorCardFacts()).toEqual({ activeMode: null });
    updateContact(card.id, { displayName: "Ada Example", agentNotes: NOTES, timezone: "Europe/Berlin" });
    expect(readOperatorCardFacts()).toEqual({
      name: "Ada Example",
      agentNotes: NOTES,
      timezone: "Europe/Berlin",
      activeMode: null,
    });
  });

  it("feeds the zone agents are told, and the browser's hint only while the card has none", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    const hinted = await call(handlers, "contacts.operator.timezoneHint.set", { timezone: "Asia/Tokyo" });
    expect(hinted).toEqual({ ok: true, data: { timezoneHint: "Asia/Tokyo" } });
    expect(resolveOperatorTimeZone()).toEqual({ timeZone: "Asia/Tokyo", source: "hint" });
    // The hint is never written to the card.
    expect(getContact(card.id)).not.toHaveProperty("timezone");
    const read = await call(handlers, "contacts.operator.get", {});
    expect(read.data.timezoneHint).toBe("Asia/Tokyo");
    await call(handlers, "contacts.update", { id: card.id, timezone: "Europe/Malta" });
    expect(resolveOperatorTimeZone()).toEqual({ timeZone: "Europe/Malta", source: "card" });
    const refused = await call(handlers, "contacts.operator.timezoneHint.set", { timezone: "GMT+2" });
    expect(refused).toMatchObject({ ok: false, data: { error: "invalid_timezone" } });
    expect((await call(handlers, "contacts.operator.get", {})).data.timezoneHint).toBe("Asia/Tokyo");
  });
});

describe("the card's language", () => {
  it("is written through contacts.update on the card and read back with the card, cleared by null or empty", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    const written = await call(handlers, "contacts.update", { id: card.id, language: "mt" });
    expect(written).toMatchObject({ ok: true, data: { contact: { operatorCard: true, language: "mt" } } });
    expect((await call(handlers, "contacts.operator.get", {})).data.contact).toMatchObject({ language: "mt" });
    expect(getContact(card.id)?.language).toBe("mt");
    // A name edit leaves it alone.
    updateContact(card.id, { displayName: "Ada Example" });
    expect(getContact(card.id)?.language).toBe("mt");
    for (const cleared of [null, ""]) {
      updateContact(card.id, { language: "en" });
      await call(handlers, "contacts.update", { id: card.id, language: cleared });
      expect(getContact(card.id)).not.toHaveProperty("language");
    }
  });

  it("is refused on any other contact, storing nothing", async () => {
    const handlers = registerAndCapture();
    ensureOperatorCard();
    const other = createContact({ displayName: "Bo Example", kind: "team" });
    const refused = await call(handlers, "contacts.update", { id: other.id, displayName: "Changed", language: "en" });
    expect(refused).toMatchObject({ ok: false, data: { error: "invalid_params" } });
    expect(getContact(other.id)).toMatchObject({ displayName: "Bo Example" });
    expect(getContact(other.id)).not.toHaveProperty("language");
  });

  it("refuses anything but an accepted ISO 639-1 code with the form and suggestions, storing nothing from the update", async () => {
    const handlers = registerAndCapture();
    const card = ensureOperatorCard();
    updateContact(card.id, { language: "mt" });
    for (const language of ["English", "EN", "en-GB", "eng", "xx", 2, { code: "en" }]) {
      const refused = await call(handlers, "contacts.update", {
        id: card.id,
        displayName: "Should Not Land",
        timezone: "Europe/Malta",
        language,
      });
      expect(refused.ok).toBe(false);
      expect(refused.data).toMatchObject({ error: "invalid_language" });
      expect(refused.data.expected).toEqual(expect.stringContaining("ISO 639-1"));
      expect(Array.isArray(refused.data.suggestions)).toBe(true);
    }
    const named = await call(handlers, "contacts.update", { id: card.id, language: "English" });
    expect(named.data.suggestions).toEqual(expect.arrayContaining(["en"]));
    expect(() => updateContact(card.id, { language: "en-GB" })).toThrow(OperatorCardFieldRefusal);
    expect(getContact(card.id)).toMatchObject({ displayName: OPERATOR_CARD_PLACEHOLDER_NAME, language: "mt" });
    expect(getContact(card.id)).not.toHaveProperty("timezone");
  });

  it("reaches every agent's turn through the card's facts", () => {
    const card = ensureOperatorCard();
    registerAndCapture();
    updateContact(card.id, { displayName: "Ada Example", language: "mt" });
    expect(readOperatorCardFacts()).toEqual({ name: "Ada Example", language: "mt", activeMode: null });
  });

  it("reads a stored code this runtime no longer accepts as unset", () => {
    const card = ensureOperatorCard();
    getOrchestrationDb().prepare("UPDATE contacts SET language = ? WHERE id = ?").run("jw", card.id);
    expect(getContact(card.id)).not.toHaveProperty("language");
  });
});
