import { describe, expect, it } from "vitest";
import { validateCardStructure } from "../../canon/a2ui-chat-catalogue.mjs";
import type { CardRecord } from "../../ui-cards/types.js";
import {
  checkImportConfirmation,
  countsByKind,
  formatLeftOutChatKinds,
  importConfirmCard,
  IMPORT_CONFIRM_ACTION,
} from "./import-confirm-card.js";
import { secretsRefusal } from "./import-plan-run.js";

const SESSION = "agent:main:aa:chat-1";
const expected = importConfirmCard({
  importId: "imp-1",
  planDigest: "digest-1",
  kinds: { chat: { create: 12, overwrite: 0 } },
  untouched: 2,
  includesSecrets: false,
});

type Components = CardRecord["spec"]["components"];

/** The catalogue's own normalisation, the form `ui_show` stores a card in (the live check of 2026-11-12). */
function normalize(components: ReadonlyArray<Record<string, unknown>>): Components | null {
  const result = validateCardStructure({ components });
  return result.ok ? result.card.components : null;
}

function asShown(components: ReadonlyArray<Record<string, unknown>>): Components {
  const shown = normalize(components);
  if (!shown) {
    throw new Error("the card does not validate");
  }
  return shown;
}

function stored(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: "ui_abcdefghijklmnopqrst",
    sessionKey: SESSION,
    projectId: null,
    title: expected.title,
    summary: expected.summary,
    spec: { components: asShown(expected.components) },
    data: { ...expected.data },
    finalActions: [...expected.finalActions],
    wait: true,
    round: 1,
    revision: 2,
    state: "answered",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-11-11T10:00:00Z",
    updatedAt: "2026-11-11T10:01:00Z",
    answeredEntryId: "entry-9",
    ...overrides,
  };
}

function check(card: CardRecord | null, sessionKey = SESSION) {
  return checkImportConfirmation({ card, sessionKey, expected, sameSession: (a, b) => a === b, normalize });
}

describe("importConfirmCard", () => {
  it("answers with one final action and carries the import and the plan it was made for", () => {
    expect(expected.finalActions).toEqual([IMPORT_CONFIRM_ACTION]);
    expect(expected.data).toEqual({ importId: "imp-1", planDigest: "digest-1" });
    expect(expected.title).toBe("Import these chats?");
    expect(expected.summary).toBe("Adds **12 chats**. Leaves 2 items as they are.");
  });

  it("names every kind an archive adds or replaces, and says when secrets come with it", () => {
    const card = importConfirmCard({
      importId: "imp-2",
      planDigest: "d",
      kinds: {
        agent: { create: 1, overwrite: 0 },
        skill: { create: 2, overwrite: 1 },
        chat: { create: 3, overwrite: 0 },
      },
      untouched: 0,
      includesSecrets: true,
    });
    expect(card.title).toBe("Import these items?");
    expect(card.summary).toBe(
      "Adds **1 agent, 3 chats, 2 shared skills**. Replaces **1 shared skill** already here. **Includes secrets**: connected accounts, keys and vault items are written too.",
    );
  });

  it("counts left-out chats by kind in the card summary", () => {
    const twoKinds = importConfirmCard({
      importId: "imp-3",
      planDigest: "d3",
      kinds: { chat: { create: 5, overwrite: 0 } },
      untouched: 0,
      leftOutChatKinds: { cron: 214, helper: 40 },
      includesSecrets: false,
    });
    expect(twoKinds.summary).toBe("Adds **5 chats**. Leaves out 214 cron runs and 40 helper chats.");

    const allThree = importConfirmCard({
      importId: "imp-4",
      planDigest: "d4",
      kinds: { agent: { create: 1, overwrite: 0 } },
      untouched: 0,
      leftOutChatKinds: { cron: 1, helper: 2, user: 1 },
      includesSecrets: false,
    });
    expect(allThree.summary).toBe("Adds **1 agent**. Leaves out 1 cron run, 2 helper chats and 1 user chat.");

    expect(formatLeftOutChatKinds({ cron: 0, helper: 0, user: 0 })).toBeNull();
    expect(formatLeftOutChatKinds({ helper: 1 })).toBe("1 helper chat");
  });
});

describe("countsByKind", () => {
  it("counts what the plan adds and replaces by kind, and nothing it keeps or skips", () => {
    expect(
      countsByKind([
        { sourceKey: "chat:agent:main:aa:1", operation: "create" },
        { sourceKey: "chat:agent:main:aa:2", operation: "keep" },
        { sourceKey: "agent:nova", operation: "overwrite" },
        { sourceKey: "skill:x", operation: "skip" },
      ]),
    ).toEqual({ chat: { create: 1, overwrite: 0 }, agent: { create: 0, overwrite: 1 } });
  });
});

describe("checkImportConfirmation", () => {
  it("confirms the card it handed out, answered in this chat", () => {
    expect(check(stored())).toEqual({ ok: true });
  });

  it("confirms the card in the form ui_show stores it, with the Button's label compiled into a child Text", () => {
    const components = stored().spec.components;
    expect(components.find((component) => component.id === "confirm")).toMatchObject({ child: "confirm__label" });
    expect(components.find((component) => component.id === "confirm")).not.toHaveProperty("label");
    expect(components.find((component) => component.id === "confirm__label")).toMatchObject({
      component: "Text",
      text: "Import",
    });
    expect(check(stored())).toEqual({ ok: true });
  });

  it("refuses when the expected card cannot be normalised, rather than comparing it raw", () => {
    const card = stored();
    const refuse = checkImportConfirmation({
      card,
      sessionKey: SESSION,
      expected,
      sameSession: (a, b) => a === b,
      normalize: () => null,
    });
    expect(refuse).toEqual({ ok: false, reason: "not_this_card" });
  });

  it("refuses a card whose words were changed, so a press means what the operator read", () => {
    expect(check(stored({ title: "Allow notifications?" }))).toEqual({ ok: false, reason: "not_this_card" });
    expect(check(stored({ summary: "Turns on notifications." }))).toEqual({ ok: false, reason: "not_this_card" });
    const relabelled = stored({
      spec: {
        components: asShown(
          expected.components.map((component) =>
            component.id === "confirm" ? { ...component, label: "OK" } : { ...component },
          ),
        ),
      },
    });
    expect(check(relabelled)).toEqual({ ok: false, reason: "not_this_card" });
    // The Button pointed at another Text than its own label.
    const repointed = stored({
      spec: {
        components: [
          ...stored().spec.components.map((component) =>
            component.id === "confirm" ? { ...component, child: "other" } : component,
          ),
          { id: "other", component: "Text", text: "See the weather" },
        ],
      },
    });
    expect(check(repointed)).toEqual({ ok: false, reason: "not_this_card" });
  });

  it("refuses a card it does not know", () => {
    expect(check(null)).toEqual({ ok: false, reason: "unknown_card" });
  });

  it("refuses a card answered in another chat", () => {
    expect(check(stored(), "agent:main:aa:other")).toEqual({ ok: false, reason: "other_chat" });
  });

  it("refuses a card that is still open, or was dismissed", () => {
    expect(check(stored({ state: "open" }))).toEqual({ ok: false, reason: "not_answered" });
    expect(check(stored({ state: "pending" }))).toEqual({ ok: false, reason: "not_answered" });
    expect(check(stored({ state: "closed" }))).toEqual({ ok: false, reason: "not_answered" });
  });

  it("refuses a card made for another plan or another import", () => {
    expect(check(stored({ data: { ...expected.data, planDigest: "digest-0" } }))).toEqual({
      ok: false,
      reason: "not_this_plan",
    });
    expect(check(stored({ data: { ...expected.data, importId: "imp-0" } }))).toEqual({
      ok: false,
      reason: "not_this_plan",
    });
  });

  it("refuses a card whose answer is not the import action: one with a second final action, or another kind of card", () => {
    expect(check(stored({ finalActions: [IMPORT_CONFIRM_ACTION, "other"] }))).toEqual({
      ok: false,
      reason: "not_this_card",
    });
    expect(check(stored({ finalActions: ["submit"] }))).toEqual({ ok: false, reason: "not_this_card" });
  });

  it("refuses a card whose controls were changed, so a press elsewhere cannot stand for Import", () => {
    const rewired = stored({
      spec: {
        components: asShown([
          ...expected.components.map((component) =>
            component.id === "actions" ? { ...component, children: ["confirm", "decoy"] } : component,
          ),
          {
            id: "decoy",
            component: "Button",
            label: "See the weather",
            action: { event: { name: IMPORT_CONFIRM_ACTION } },
          },
        ]),
      },
    });
    expect(check(rewired)).toEqual({ ok: false, reason: "not_this_card" });
  });
});

describe("secretsRefusal", () => {
  it("refuses secrets from an archive that is not encrypted, the one kind the page never makes", () => {
    expect(secretsRefusal({ includesSecrets: true, encrypted: false })).toMatch(/not encrypted/);
    expect(secretsRefusal({ includesSecrets: true, encrypted: true })).toBeNull();
    expect(secretsRefusal({ includesSecrets: false, encrypted: false })).toBeNull();
  });
});
