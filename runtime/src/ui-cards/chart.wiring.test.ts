/**
 * The Chart (DECISIONS 92) through the real callers: `ui_show` over the real canon, schemas and store shows spending
 * by category bound to the data and stores it, and refuses a bar past the bar chart's cap or a value it cannot draw at
 * a pointer into the data, storing nothing; `ui_update` moves a value, the live tally of a poll, and refuses a patch
 * that grows the bars past their cap or puts in a point the chart cannot draw, leaving the card as it was; and the card
 * as stored reads on a channel as its values. A line's second series (lanes/chart.md, "Second series") the same way:
 * this year's spending against last year's shown bound and read on a channel with both, last year's points held to
 * this year's labels at `ui_show` and at `ui_update`, and a second series on bars refused.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createUiTools, UI_INVALID_HINT, type UiTool } from "../agents/tools/ui-show.js";
import { buildUiUpdateTool } from "../agents/tools/ui-update.js";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  CHART_MAX_POINTS,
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
const MONTHS = ["Jan", "Feb", "Mar", "Apr"];
const YEARS = [
  {
    id: "root",
    component: "Chart",
    kind: "line",
    unit: "£",
    points: { path: "/thisYear" },
    compare: { path: "/lastYear" },
    series: ["This year", "Last year"],
  },
];
const NOW = MONTHS.map((label, i) => ({ label, value: [1180, 1240, 1105, 990][i] }));
const THEN = MONTHS.map((label, i) => ({ label, value: [1010, 1100, 1160, 1045][i] }));
const CTX = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };

const POLL = [
  { id: "root", component: "Chart", kind: "bar", points: { path: "/votes" }, unit: "votes", caption: "Votes so far" },
];
const VOTES = [
  { label: "Thai", value: 4, voters: ["ana"] },
  { label: "Pizza", value: 6 },
  { label: "Sushi", value: 3 },
  { label: "Tacos", value: 2 },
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
  it("shows a poll's votes bound to the data, stores it, and the stored card reads on a channel as its values", async () => {
    const out = await show({
      title: "Where for lunch",
      summary: "Friday, 15 asked",
      components: POLL,
      data: { votes: VOTES },
    });
    expect(out).toMatchObject({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "shown" });
    const record = store.get("ui_aaaaaaaaaaaaaaaaaaaa");
    expect(record?.spec.components[0]).toMatchObject({ component: "Chart", kind: "bar", points: { path: "/votes" } });
    expect(projectCard(record!).text).toBe(
      [
        "**Where for lunch**",
        "Friday, 15 asked",
        "",
        "Thai: 4 votes",
        "**Pizza: 6 votes**",
        "Sushi: 3 votes",
        "Tacos: 2 votes",
        "Votes so far",
      ].join("\n"),
    );
  });

  it("refuses a thirteenth bar at the list in the data, with the bar chart's way out, and stores nothing", async () => {
    const votes = Array.from({ length: CHART_MAX_POINTS.bar + 1 }, (_, i) => ({ label: `Option ${i + 1}`, value: i }));
    const out = await show({ title: "Where for lunch", summary: "Friday", components: POLL, data: { votes } });
    expect(out).toEqual({
      error: "ui_invalid",
      errors: [
        {
          path: "/data/votes",
          message: `at most ${CHART_MAX_POINTS.bar} here, the most a bar Chart draws (got ${CHART_MAX_POINTS.bar + 1})`,
          hint: expect.stringMatching(/sum the rest into one, or show every row in a Table/),
        },
      ],
      hint: UI_INVALID_HINT,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("refuses a value written as text at the point, and a written line of 61 points at the list", async () => {
    const out = await show({
      title: "Where for lunch",
      summary: "Friday",
      components: POLL,
      data: { votes: [{ label: "Thai", value: "4 votes" }] },
    });
    expect(out).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/votes/0/value", message: "a point's value is a number" }],
    });
    const days = Array.from({ length: CHART_MAX_POINTS.line + 1 }, (_, i) => ({ label: `D${i}`, value: i }));
    const line = await show({
      title: "Visits",
      summary: "Two months",
      components: [{ id: "root", component: "Chart", kind: "line", points: days }],
    });
    expect(line).toMatchObject({
      error: "ui_invalid",
      errors: [
        {
          path: "/components/0/points",
          message: `at most ${CHART_MAX_POINTS.line} points on a line chart (got ${CHART_MAX_POINTS.line + 1})`,
        },
      ],
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });
});

describe("a line's second series through ui_show and ui_update", () => {
  it("shows this year against last year bound, stores both, and a channel reads both on each month", async () => {
    const out = await show({
      title: "Spending this year",
      summary: "Against last year",
      components: YEARS,
      data: { thisYear: NOW, lastYear: THEN },
    });
    expect(out).toMatchObject({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "shown" });
    const record = store.get("ui_aaaaaaaaaaaaaaaaaaaa")!;
    expect(record.spec.components[0]).toMatchObject({
      compare: { path: "/lastYear" },
      series: ["This year", "Last year"],
    });
    expect(projectCard(record).text.split("\n").slice(3)).toEqual([
      "Jan: This year £1,180, Last year £1,010",
      "**Feb: This year £1,240, Last year £1,100**",
      "Mar: This year £1,105, Last year £1,160",
      "Apr: This year £990, Last year £1,045",
    ]);
  });

  it("refuses last year's points out of this year's labels, past the line's cap, or on bars, storing nothing", async () => {
    const misaligned = await show({
      title: "Spending",
      summary: "Against last year",
      components: YEARS,
      data: { thisYear: NOW, lastYear: [THEN[1], THEN[0]] },
    });
    expect(misaligned).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/lastYear/1/label", message: "Jan is out of points' order, or taken twice" }],
    });
    const long = Array.from({ length: CHART_MAX_POINTS.line + 1 }, (_, i) => ({ label: `D${i}`, value: i }));
    const over = await show({
      title: "Visits",
      summary: "Two months",
      components: YEARS,
      data: { thisYear: long.slice(0, -1), lastYear: long },
    });
    expect(over).toMatchObject({
      error: "ui_invalid",
      errors: [
        {
          path: "/data/lastYear",
          message: `at most ${CHART_MAX_POINTS.line} here, the most a line Chart draws (got ${CHART_MAX_POINTS.line + 1})`,
        },
      ],
    });
    const bars = await show({
      title: "Spending",
      summary: "By category",
      components: [{ ...YEARS[0], kind: "bar" }],
      data: { thisYear: NOW, lastYear: THEN },
    });
    expect(bars).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/components/0/compare", message: "only a line chart draws a second series" }],
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("moves last year's figure with ui_update, and refuses a patch that puts a point of it under no label of this year's", async () => {
    await show({
      title: "Spending this year",
      summary: "Against last year",
      components: YEARS,
      data: { thisYear: NOW, lastYear: THEN },
    });
    const uiId = "ui_aaaaaaaaaaaaaaaaaaaa";
    expect(await update(uiId, [{ op: "set", path: "/lastYear/0/value", value: 1500 }])).toMatchObject({ revision: 2 });
    expect(projectCard(store.get(uiId)!).text).toContain("Jan: This year £1,180, Last year £1,500");
    const out = await update(uiId, [{ op: "set", path: "/lastYear/3", value: { label: "May", value: 1 } }]);
    expect(out).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/patches/0/value/label", message: "points has no point labelled May" }],
    });
    expect(store.get(uiId)?.revision).toBe(2);
  });
});

describe("ui_update", () => {
  async function shown(): Promise<string> {
    await show({ title: "Where for lunch", summary: "Friday", components: POLL, data: { votes: VOTES } });
    return "ui_aaaaaaaaaaaaaaaaaaaa";
  }

  it("moves a tally, the live poll's update, and the highest moves with it on a channel", async () => {
    const uiId = await shown();
    expect(await update(uiId, [{ op: "set", path: "/votes/0/value", value: 9 }])).toMatchObject({ revision: 2 });
    expect(projectCard(store.get(uiId)!).text).toContain("**Thai: 9 votes**");
  });

  it("refuses a bar past the cap at the appended item's list, and leaves the card as it was", async () => {
    const uiId = await shown();
    const votes = Array.from({ length: CHART_MAX_POINTS.bar + 1 }, (_, i) => ({ label: `Option ${i + 1}`, value: i }));
    const out = await update(uiId, [{ op: "set", path: "/votes", value: votes }]);
    expect(out).toMatchObject({
      error: "ui_invalid",
      message: UI_UPDATE_LIST_MESSAGE,
      errors: [
        {
          path: "/patches/0/value",
          message: `at most ${CHART_MAX_POINTS.bar} here, the most a bar Chart draws (got ${CHART_MAX_POINTS.bar + 1})`,
        },
      ],
    });
    expect(store.get(uiId)?.revision).toBe(1);
    expect(store.get(uiId)?.data.votes).toHaveLength(VOTES.length);
  });

  it("refuses a point it cannot draw at the patch's value", async () => {
    const uiId = await shown();
    const out = await update(uiId, [{ op: "set", path: "/votes/1", value: { label: "Pizza", value: "six" } }]);
    expect(out).toMatchObject({
      error: "ui_invalid",
      message: UI_UPDATE_LIST_MESSAGE,
      errors: [{ path: "/patches/0/value/value", message: "a point's value is a number" }],
    });
    expect(store.get(uiId)?.revision).toBe(1);
  });
});
