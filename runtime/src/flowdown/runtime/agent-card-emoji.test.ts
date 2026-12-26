/**
 * An agent's emoji lives on its card and is one emoji (operator ruling,
 * 2026-10-27): checked on write at every door (the store, the operator's
 * `contacts.update`, an agent's `contacts_manage`) and again on read, because
 * a restored bundle writes the row as it came.
 */
import { describe, expect, it } from "vitest";
import { useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { createContactsManageTool } from "../../gateway/player-one-registrations/runtime/contactsAgentTools.js";
import { registerContactsGateway } from "../../gateway/player-one-registrations/runtime/contactsGateway.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { checkAgentCardEmoji, readAgentCardEmoji } from "./agent-card-emoji.js";
import { readAgentCardName, readAgentCardNames } from "./agent-card-names.js";
import { ensureAgentCard, setAgentCardEmoji } from "./agent-card.js";
import { AgentCardFieldRefusal, createContact, getContact, updateContact } from "./contacts.js";

useAgentCardStoreForTests();

const HOSTILE: Array<[string, string]> = [
  ["two emoji", "🦊🦊"],
  ["a word", "fox"],
  ["inner whitespace", "🦊 x"],
  ["a line break", "🦊\n🦊"],
  ["a tab", "\t🦊x"],
  ["a control character", "🦊\u0007"],
  ["a right-to-left override", "\u202E🦊"],
  ["a left-to-right isolate", "\u2066🦊\u2069"],
  ["a zero-width space", "🦊\u200B"],
  ["a byte-order mark", "🦊\uFEFF🦊"],
  ["a long string", "🦊".repeat(40)],
  ["a base letter drowned in combining marks", `a${"\u0301".repeat(40)}`],
];

describe("what one emoji is", () => {
  it.each([
    ["a fox", "🦊"],
    ["a variation-selected glyph", "🛠️"],
    ["a ZWJ family", "👨‍👩‍👧‍👦"],
    ["a skin-toned kiss", "👩🏽‍❤️‍💋‍👨🏿"],
    ["a flag", "🇲🇹"],
    ["a subdivision flag", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
    ["a keycap", "1️⃣"],
  ])("takes %s", (_label, emoji) => {
    expect(checkAgentCardEmoji(emoji)).toEqual({ ok: true, emoji });
    expect(checkAgentCardEmoji(`  ${emoji} `)).toEqual({ ok: true, emoji });
  });

  it("trims a line break or a byte-order mark at either end rather than keeping it", () => {
    expect(checkAgentCardEmoji("🦊\n")).toEqual({ ok: true, emoji: "🦊" });
    expect(checkAgentCardEmoji("\uFEFF🦊")).toEqual({ ok: true, emoji: "🦊" });
  });

  it("reads null, empty and blank as a clear", () => {
    expect(checkAgentCardEmoji(null)).toEqual({ ok: true, emoji: null });
    expect(checkAgentCardEmoji("")).toEqual({ ok: true, emoji: null });
    expect(checkAgentCardEmoji("   ")).toEqual({ ok: true, emoji: null });
  });

  it.each(HOSTILE)("refuses %s", (_label, value) => {
    expect(checkAgentCardEmoji(value)).toMatchObject({ ok: false, code: "invalid_emoji" });
    expect(readAgentCardEmoji(value)).toBeUndefined();
  });

  it("refuses anything that is not text", () => {
    for (const value of [5, {}, ["🦊"], true]) {
      expect(checkAgentCardEmoji(value)).toMatchObject({ ok: false, code: "invalid_emoji" });
    }
  });
});

describe("the emoji on an agent's card", () => {
  it("is made with the card, and read with its name in one read", () => {
    ensureAgentCard({ agentId: "main", name: "Tester", emoji: "🦊" });
    expect(readAgentCardName("main")).toMatchObject({ name: "Tester", emoji: "🦊" });
    expect(readAgentCardNames().get("main")?.emoji).toBe("🦊");
    expect(getContact(readAgentCardName("main")?.contactId ?? "")?.emoji).toBe("🦊");
  });

  it("is set, changed and cleared through the card, and a bad one changes nothing", () => {
    ensureAgentCard({ agentId: "main", name: "Tester", emoji: "🦊" });
    setAgentCardEmoji({ agentId: "main", emoji: "🐙" });
    expect(readAgentCardName("main")?.emoji).toBe("🐙");
    expect(() => setAgentCardEmoji({ agentId: "main", emoji: "🐙 hi" })).toThrow(AgentCardFieldRefusal);
    expect(readAgentCardName("main")?.emoji).toBe("🐙");
    setAgentCardEmoji({ agentId: "main", emoji: null });
    expect(readAgentCardName("main")?.emoji).toBeUndefined();
  });

  it("is never taken at creation when it is not one emoji", () => {
    ensureAgentCard({ agentId: "main", name: "Tester", emoji: "\u202E🦊" });
    expect(readAgentCardName("main")?.emoji).toBeUndefined();
  });

  it("is refused on a contact that is not an agent's card", () => {
    const person = createContact({ displayName: "Frank", kind: "external" });
    expect(() => updateContact(person.id, { emoji: "🦊" })).toThrow(AgentCardFieldRefusal);
  });

  it("is never read back when a restored row holds one that is not an emoji", () => {
    const card = ensureAgentCard({ agentId: "main", name: "Tester" });
    getOrchestrationDb().prepare("UPDATE contacts SET emoji = ? WHERE id = ?").run("\u202Eevil\nline", card.id);
    expect(readAgentCardName("main")?.emoji).toBeUndefined();
    expect(getContact(card.id)?.emoji).toBeUndefined();
  });
});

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

async function rpc(method: string, params: unknown) {
  const handlers = new Map<string, Handler>();
  registerContactsGateway({
    registerGatewayMethod: (name: string, handler: Handler) => handlers.set(name, handler),
    logger: { warn: () => undefined, info: () => undefined },
  } as never);
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handlers.get(method)?.({ params, client: OWNER_CLIENT, respond: (ok, data) => (result = { ok, data }) });
  if (!result) {
    throw new Error(`${method} never responded`);
  }
  return result;
}

async function manage(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (await createContactsManageTool("default", "main").execute("call", params)) as Record<string, unknown>;
}

describe("the doors that write it", () => {
  it("contacts.update sets and clears an agent card's emoji, and refuses a bad one by name", async () => {
    const card = ensureAgentCard({ agentId: "main", name: "Tester" });
    expect(await rpc("contacts.update", { id: card.id, emoji: "🦊" })).toMatchObject({
      ok: true,
      data: { contact: { emoji: "🦊" } },
    });
    for (const [label, value] of HOSTILE) {
      const refused = await rpc("contacts.update", { id: card.id, emoji: value });
      expect(refused.ok, label).toBe(false);
      expect(JSON.stringify(refused.data), label).toContain("invalid_emoji");
    }
    expect(await rpc("contacts.update", { id: card.id, emoji: 7 })).toMatchObject({ ok: false });
    expect(readAgentCardName("main")?.emoji).toBe("🦊");
    await rpc("contacts.update", { id: card.id, emoji: null });
    expect(readAgentCardName("main")?.emoji).toBeUndefined();
  });

  it("contacts.update refuses an emoji on a person, and writes nothing else with it", async () => {
    const person = createContact({ displayName: "Frank", kind: "external" });
    const refused = await rpc("contacts.update", { id: person.id, emoji: "🦊", displayName: "Felix" });
    expect(refused.ok).toBe(false);
    expect(getContact(person.id)?.displayName).toBe("Frank");
  });

  it("contacts_manage sets an agent card's emoji, and refuses a bad one with invalid_emoji", async () => {
    const card = ensureAgentCard({ agentId: "helper", name: "Helen" });
    expect(await manage({ action: "contact.update", id: card.id, emoji: "🐙" })).toMatchObject({ status: "ok" });
    expect(readAgentCardName("helper")?.emoji).toBe("🐙");
    expect(await manage({ action: "contact.update", id: card.id, emoji: "\u202E🐙" })).toMatchObject({
      status: "error",
      error: "invalid_emoji",
    });
    expect(readAgentCardName("helper")?.emoji).toBe("🐙");
  });
});
