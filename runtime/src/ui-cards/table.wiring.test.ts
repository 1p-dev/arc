/**
 * The Table (DECISIONS 86) through the real callers: `ui_show` over the real canon, schemas and store takes a league
 * table bound to the data and stores it, stores rows written as lists as the records they mean, and refuses rows a
 * Table cannot draw at a pointer into the data, storing nothing; `ui_update` moves a score and refuses a patch that
 * puts in a row or a cell the table cannot draw, or grows it past its cap, leaving the card as it was; and the card
 * as stored reads on a channel as its aligned columns.
 *
 * Steering round 32: a six-team league table and a scoreboard came out as strings, because nothing drew rows of
 * records with a figure per column.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createUiTools, UI_INVALID_HINT, type UiTool } from "../agents/tools/ui-show.js";
import { buildUiUpdateTool } from "../agents/tools/ui-update.js";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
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
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";

const SESSION = "agent:main:main";
const CTX = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };

const COLUMNS = [
  { label: "Pos", key: "pos" },
  { label: "Team", key: "team" },
  { label: "P", key: "played" },
  { label: "Pts", key: "pts" },
];
const STANDINGS = [
  { pos: 1, team: "Arsenal", played: 30, pts: 72, href: "https://example.com/arsenal" },
  { pos: 2, team: "Liverpool", played: 30, pts: 70, href: "https://example.com/liverpool" },
];
const LEAGUE = [
  { id: "root", component: "Table", columns: COLUMNS, rows: { path: "/standings" }, caption: "After 30 games" },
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

async function update(uiId: string, patches: unknown[]): Promise<Record<string, unknown>> {
  const tool = buildUiUpdateTool(CTX as never, { store, limits: LIMITS });
  const out = await tool.execute("call", { uiId, patches });
  return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("ui_show", () => {
  it("shows a league table bound to the data, stores it, and the stored card reads on a channel as aligned columns", async () => {
    const out = await show({
      title: "Premier League",
      summary: "Top two after 30 games",
      components: LEAGUE,
      data: { standings: STANDINGS },
    });
    expect(out).toMatchObject({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "shown" });
    const record = store.get("ui_aaaaaaaaaaaaaaaaaaaa");
    expect(record?.spec.components[0]).toMatchObject({ component: "Table", rows: { path: "/standings" } });
    expect(projectCard(record!).text).toBe(
      [
        "**Premier League**",
        "Top two after 30 games",
        "",
        "```",
        "Pos  Team        P  Pts",
        "───────────────────────",
        "  1  Arsenal    30   72",
        "  2  Liverpool  30   70",
        "```",
        "After 30 games",
      ].join("\n"),
    );
  });

  it("stores rows written as lists of cells as the records they mean", async () => {
    const components = [
      {
        id: "root",
        component: "Table",
        columns: COLUMNS,
        rows: [
          [1, "Arsenal", 30, 72],
          [2, "Liverpool", 30, null],
        ],
      },
    ];
    expect(await show({ title: "Premier League", summary: "Top two", components })).toMatchObject({ status: "shown" });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")?.spec.components[0]).toMatchObject({
      rows: [
        { pos: 1, team: "Arsenal", played: 30, pts: 72 },
        { pos: 2, team: "Liverpool", played: 30, pts: null },
      ],
    });
  });

  it("refuses rows in the data a Table cannot draw at the row, with the record to write, and stores nothing", async () => {
    const out = await show({
      title: "Premier League",
      summary: "Top two",
      components: LEAGUE,
      data: { standings: [[1, "Arsenal", 30, 72]] },
    });
    expect(out).toEqual({
      error: "ui_invalid",
      errors: [
        {
          path: "/data/standings/0",
          message: "a row is a record of its cells, keyed by the columns' keys",
          hint: expect.stringMatching(/"team": "Arsenal"/),
        },
      ],
      hint: UI_INVALID_HINT,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("refuses a column key the rows do not carry, naming what they do carry", async () => {
    const rows = STANDINGS.map(({ pts, ...row }) => ({ ...row, points: pts }));
    const out = await show({
      title: "Premier League",
      summary: "Top two",
      components: LEAGUE,
      data: { standings: rows },
    });
    expect(out).toMatchObject({
      error: "ui_invalid",
      errors: [
        {
          path: "/data/standings",
          message: "no row has the key pts, so its column would be empty",
          hint: expect.stringMatching(/points/),
        },
      ],
    });
  });
});

describe("ui_update", () => {
  async function shown(): Promise<string> {
    await show({ title: "Premier League", summary: "Top two", components: LEAGUE, data: { standings: STANDINGS } });
    return "ui_aaaaaaaaaaaaaaaaaaaa";
  }

  it("moves a score, the scoreboard's live update", async () => {
    const uiId = await shown();
    expect(await update(uiId, [{ op: "set", path: "/standings/1/pts", value: 73 }])).toMatchObject({ revision: 2 });
    const standings = store.get(uiId)?.data.standings as Array<{ pts: number }> | undefined;
    expect(standings?.[1]?.pts).toBe(73);
  });

  it("refuses a cell it cannot draw at the patch's value, and leaves the card as it was", async () => {
    const uiId = await shown();
    const out = await update(uiId, [{ op: "set", path: "/standings/1/team", value: { name: "Liverpool" } }]);
    expect(out).toEqual({
      error: "ui_invalid",
      message: UI_UPDATE_LIST_MESSAGE,
      errors: [expect.objectContaining({ path: "/patches/0/value/name", message: "a cell has no name" })],
    });
    expect(store.get(uiId)?.revision).toBe(1);
  });

  it("refuses rows grown past the cap at the list, with the table's way out", async () => {
    const uiId = await shown();
    const rows = Array.from({ length: LIMITS.maxListItems + 1 }, (_, i) => ({
      pos: i + 1,
      team: `Team ${i}`,
      played: 30,
      pts: 1,
    }));
    const out = await update(uiId, [{ op: "set", path: "/standings", value: rows }]);
    expect(out).toMatchObject({
      error: "ui_invalid",
      message: UI_UPDATE_LIST_MESSAGE,
      errors: [
        {
          path: "/patches/0/value",
          message: `at most ${LIMITS.maxListItems} here, the most a Table.rows takes (got ${LIMITS.maxListItems + 1})`,
        },
      ],
    });
    expect(store.get(uiId)?.data.standings).toHaveLength(STANDINGS.length);
  });
});
