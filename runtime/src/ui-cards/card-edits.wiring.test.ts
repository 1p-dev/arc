/**
 * The agent reads a card's edits with `ui_update { uiId, read: true }` (private-repo task
 * card-edits-reach-the-agent): every input field as the person has it now, saved as they type, and which differ from
 * what it drew. It changes nothing, has the update's own gate (only the chat that showed the card), and is sent alone.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { buildUiUpdateTool } from "../agents/tools/ui-update.js";
import { LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createCardBuilder } from "./build.js";
import { createCardEditsStore } from "./card-edits-store.js";
import { type CardEditsService, createCardEdits } from "./card-edits.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";

let store: UiInstancesStore;
let edits: CardEditsService;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => 0 });
  edits = createCardEdits({
    store,
    edits: createCardEditsStore({ db }),
    limits: LIMITS,
    now: () => 0,
    notify: () => undefined,
  });
  const built = createCardBuilder({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: "player-one-chat@1",
  }).build(
    {
      title: "Email to Frank",
      finalActions: ["revise"],
      components: [
        { id: "root", component: "Column", children: ["to", "body", "revise"] },
        { id: "to", component: "TextField", label: "To", value: { path: "/to" } },
        { id: "body", component: "TextField", label: "Message", value: { path: "/body" } },
        {
          id: "revise",
          component: "Button",
          label: "Ask for changes",
          changedLabel: "Review changes",
          action: { event: { name: "revise" } },
        },
      ],
      data: { to: "frank@example.com", body: "Hi Frank" },
    },
    { sessionKey: SESSION },
    { uiId: UI_ID, at: "t0" },
  );
  if (!built.ok) {
    throw new Error(JSON.stringify(built.errors));
  }
  store.create(built.record);
});

const run = async (params: Record<string, unknown>, sessionKey = SESSION, withEdits = true) => {
  const tool = buildUiUpdateTool(
    { sessionKey, agentId: "main" },
    { store, limits: LIMITS, ...(withEdits ? { edits } : {}) },
  );
  const result = await tool.execute("call-1", params as never);
  return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
};

describe("ui_update { read: true }", () => {
  it("returns the fields as the person has them, and which differ from what was drawn, changing nothing", async () => {
    expect(
      edits.save({
        raw: { uiId: UI_ID, round: 1, revision: 1, values: { body: "Hi Frank, see attached" } },
        sessionKey: SESSION,
        operatorChat: true,
      }),
    ).toEqual({ ok: true });
    expect(await run({ uiId: UI_ID, read: true })).toEqual({
      uiId: UI_ID,
      state: "open",
      round: 1,
      revision: 1,
      values: { to: "frank@example.com", body: "Hi Frank, see attached" },
      edited: ["body"],
    });
    expect(store.get(UI_ID)).toMatchObject({ revision: 1, data: { body: "Hi Frank" } });
  });

  it("returns what the card drew when nothing was typed, or where the edits are not installed", async () => {
    expect(await run({ uiId: UI_ID, read: true }, SESSION, false)).toMatchObject({
      values: { to: "frank@example.com", body: "Hi Frank" },
      edited: [],
    });
  });

  it("is the chat's that showed the card, answering identically to an unknown card so card ids cannot be probed", async () => {
    const theirs = await run({ uiId: UI_ID, read: true }, "agent:main:aa:another");
    const missing = await run({ uiId: "ui_zzzzzzzzzzzzzzzzzzzz", read: true }, "agent:main:aa:another");
    expect(theirs).toEqual({ error: "ui_unknown", message: "No card with that id in this chat." });
    expect(theirs).toEqual(missing);
  });

  it("is sent alone: with a patch, a close or a reset it is refused and nothing changes", async () => {
    for (const extra of [{ patches: [{ op: "set", path: "/body", value: "x" }] }, { close: true }, { reset: true }]) {
      expect(await run({ uiId: UI_ID, read: true, ...extra }), JSON.stringify(extra)).toMatchObject({
        error: "ui_invalid",
      });
    }
    expect(store.get(UI_ID)).toMatchObject({ state: "open", revision: 1, data: { body: "Hi Frank" } });
  });
});
