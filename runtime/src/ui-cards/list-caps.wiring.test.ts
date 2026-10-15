/**
 * A list over the cap of the component that reads it, through the real
 * callers (lane cards-choice-cap): `ui_show` with components and with a
 * recipe's data, over the real canon, schemas and store, refuses it at a
 * pointer into the data and stores nothing; `ui_update` refuses a patch that
 * grows a list past its cap and leaves the card as it was; and a card's
 * channel text marks a fact list it cuts, as it marks a cut template list.
 *
 * Steering round 32: Opus bound a 17-item packing list to a ChoiceCards,
 * `ui_show` accepted it, the view drew twelve, and nothing told anyone.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createUiTools,
  UI_FILL_INVALID_HINT,
  UI_FILL_LIST_HINT,
  UI_INVALID_HINT,
  type UiTool,
} from "../agents/tools/ui-show.js";
import { buildUiUpdateTool } from "../agents/tools/ui-update.js";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  COMPONENTS,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { UI_UPDATE_LIST_MESSAGE } from "./build.js";
import { playerOneCatalogueSchema } from "./catalogue-schema.js";
import { projectCard } from "./channels/projection.js";
import { FILL_LIST_WAY_OUT } from "./recipes/fill.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const SESSION = "agent:main:main";
const CTX = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
const CHOICE_CAP = (COMPONENTS.ChoiceCards.props.options as { max: number }).max;

const items = (count: number) => Array.from({ length: count }, (_, i) => ({ value: `i${i}`, title: `Item ${i}` }));

/** The packing card as Opus sent it in round 32 (`fc640ace`): a multi-pick of rows and a save button. */
const PACKING = [
  { id: "root", component: "Column", children: ["list", "save"] },
  {
    id: "list",
    component: "ChoiceCards",
    columns: 1,
    variant: "multipleSelection",
    options: { path: "/items" },
    value: { path: "/done" },
  },
  { id: "save", component: "Button", label: "Save packed items", action: { event: { name: "save" } } },
];

let store: UiInstancesStore;
let ids: string[];

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => 0 });
  ids = ["ui_aaaaaaaaaaaaaaaaaaaa", "ui_bbbbbbbbbbbbbbbbbbbb"];
});

/** The boot's own build: the canon validator, its data model rules and limits, the A2UI schemas, the real store. */
function uiShow(): UiTool {
  return createUiTools({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    store,
    now: () => 0,
    locateTranscript: () => null,
    newId: () => ids.shift() ?? "ui_zzzzzzzzzzzzzzzzzzzz",
  }).uiShow(CTX);
}

async function show(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = await uiShow().execute("call", args);
  return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("ui_show", () => {
  it("refuses the 17-item packing card at /data/items, with the count, the cap and the ways to show it, and stores nothing", async () => {
    const out = await show({
      title: "Packing list",
      components: PACKING,
      data: { items: items(17), done: ["i0", "i1", "i2"] },
      finalActions: ["save"],
    });
    expect(out).toEqual({
      error: "ui_invalid",
      errors: [
        {
          path: "/data/items",
          message: `at most ${CHOICE_CAP} here, the most a ChoiceCards.options takes (got 17)`,
          hint: expect.stringMatching(/ChoicePicker with "displayStyle": "checkbox".*sections.*a pick split by group/),
        },
      ],
      hint: UI_INVALID_HINT,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("shows the same card at the cap (the control)", async () => {
    const out = await show({
      title: "Packing list",
      components: PACKING,
      data: { items: items(CHOICE_CAP), done: [] },
      finalActions: ["save"],
    });
    expect(out).toMatchObject({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "waiting" });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")?.data.items).toHaveLength(CHOICE_CAP);
  });

  it("shows the long list the first way the hint names: a ChoicePicker of tick rows takes all 17", async () => {
    const components = [
      { id: "root", component: "Column", children: ["list", "save"] },
      {
        id: "list",
        component: "ChoicePicker",
        label: "Packed",
        variant: "multipleSelection",
        displayStyle: "checkbox",
        options: { path: "/items" },
        value: { path: "/done" },
      },
      { id: "save", component: "Button", label: "Save packed items", action: { event: { name: "save" } } },
    ];
    const data = { items: items(17).map(({ value, title }) => ({ value, label: title })), done: ["i0", "i1", "i2"] };
    expect(await show({ title: "Packing list", components, data, finalActions: ["save"] })).toMatchObject({
      status: "waiting",
    });
  });

  it("refuses a recipe filled past its pick's cap in the canon's words, with the fill's way out, and stores nothing", async () => {
    const out = await show({
      recipe: "checklist",
      title: "Packing list",
      data: { steps: items(CHOICE_CAP + 1), done: [] },
    });
    expect(out).toEqual({
      error: "ui_invalid",
      errors: [
        {
          path: "/data/steps",
          message: `at most ${CHOICE_CAP} here, the most a ChoiceCards.options takes (got ${CHOICE_CAP + 1})`,
          hint: expect.stringMatching(
            new RegExp(`ChoicePicker.*; ${FILL_LIST_WAY_OUT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
          ),
        },
      ],
      hint: UI_FILL_LIST_HINT,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  // Live check 2026-10-12: the error's hint said to use another recipe or send the components adapted, the result's
  // hint said to call again with recipe and data shaped like the sample; the two disagreed and the agent followed one.
  it("gives a result hint that agrees with the errors' way out, never the fill's call again with recipe and data", async () => {
    const out = (await show({
      recipe: "checklist",
      title: "Packing list",
      data: { steps: items(CHOICE_CAP + 1), done: [] },
    })) as { hint: string };
    expect(out.hint).toBe(UI_FILL_LIST_HINT);
    expect(out.hint).toContain(FILL_LIST_WAY_OUT);
    expect(out.hint).not.toMatch(/recipe and data|shaped like/);
    expect(UI_FILL_INVALID_HINT).toMatch(/recipe and data shaped like/);
    // A fill refused for its shape keeps the shape's hint.
    expect(await show({ recipe: "checklist", title: "Packing list", data: { stepz: [] } })).toMatchObject({
      error: "ui_invalid",
      hint: UI_FILL_INVALID_HINT,
    });
  });
});

describe("ui_update", () => {
  const UI_ID = "ui_cccccccccccccccccccc";

  function stored(data: Record<string, unknown>): void {
    const card: CardRecord = {
      version: "v0.9.1",
      catalogue: "player-one-chat@1",
      uiId: UI_ID,
      sessionKey: SESSION,
      projectId: null,
      title: "Packing list",
      spec: { components: PACKING as CardRecord["spec"]["components"] },
      data,
      finalActions: ["save"],
      wait: true,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: "main",
      notes: null,
      createdAt: "t0",
      updatedAt: "t0",
      answeredEntryId: null,
    };
    store.create(card);
  }

  async function update(patches: unknown[]): Promise<Record<string, unknown>> {
    const tool = buildUiUpdateTool(CTX as never, { store, limits: LIMITS });
    const out = await tool.execute("call", { uiId: UI_ID, patches });
    return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>;
  }

  it("refuses a list set past the cap, at the patch's value, and leaves the card as it was", async () => {
    stored({ items: items(10), done: [] });
    const out = await update([{ op: "set", path: "/items", value: items(CHOICE_CAP + 1) }]);
    expect(out).toEqual({
      error: "ui_invalid",
      message: UI_UPDATE_LIST_MESSAGE,
      errors: [
        expect.objectContaining({
          path: "/patches/0/value",
          message: `at most ${CHOICE_CAP} here, the most a ChoiceCards.options takes (got ${CHOICE_CAP + 1})`,
        }),
      ],
    });
    expect(store.get(UI_ID)?.revision).toBe(1);
    expect(store.get(UI_ID)?.data.items).toHaveLength(10);
  });

  it("refuses an item appended past the cap, at the list in the data", async () => {
    stored({ items: items(CHOICE_CAP), done: [] });
    const out = await update([{ op: "set", path: `/items/${CHOICE_CAP}`, value: { value: "late", title: "Late" } }]);
    expect(out).toMatchObject({
      error: "ui_invalid",
      message: UI_UPDATE_LIST_MESSAGE,
      errors: [{ path: "/data/items" }],
    });
    expect(store.get(UI_ID)?.data.items).toHaveLength(CHOICE_CAP);
  });

  it("takes an item patched in within the cap (the control)", async () => {
    stored({ items: items(10), done: [] });
    expect(await update([{ op: "set", path: "/items/10", value: { value: "i10", title: "Item 10" } }])).toMatchObject({
      revision: 2,
    });
    expect(store.get(UI_ID)?.data.items).toHaveLength(11);
  });

  it("does not hold an update elsewhere to a list shown before the cap was held", async () => {
    // A card stored before this lane, its list already over the cap: a tick patched in is the card's own business.
    stored({ items: items(17), done: [] });
    expect(await update([{ op: "set", path: "/done", value: ["i0"] }])).toMatchObject({ revision: 2 });
  });
});

describe("a card's channel text", () => {
  it("marks a fact list it cuts, as it marks a cut template list", () => {
    const facts = Array.from({ length: 25 }, (_, i) => ({ label: `Fact ${i}`, value: `v${i}` }));
    const card = {
      uiId: "ui_dddddddddddddddddddd",
      title: "Specs",
      spec: {
        components: [
          { id: "root", component: "FactList", facts: { path: "/facts" } },
        ] as CardRecord["spec"]["components"],
      },
      data: { facts },
      finalActions: [],
      wait: false,
      revision: 1,
    };
    const projected = projectCard(card);
    expect(projected.kind).toBe("display");
    const lines = projected.text.split("\n");
    expect(lines).toContain("Fact 19: v19");
    expect(lines).not.toContain("Fact 20: v20");
    expect(lines).toContain("…");
  });
});
