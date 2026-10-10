/**
 * Using a recipe as it is (DECISIONS 68): `fillRecipe` puts the agent's data
 * under the recipe's own components, takes the agent's head and final
 * actions where it gives them, and refuses data not shaped like the sample at
 * pointers into `data`. The filled arguments go through `ui_show`'s own build
 * (the boot's validator, data model rules, limits and A2UI schemas), so a
 * filled card is the card those components and that data make.
 */

import { describe, expect, it } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  RECORD_FIELDS,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../../canon/a2ui/server_to_client.json" with { type: "json" };
import { createCardBuilder } from "../build.js";
import { easyCatalogueSchema } from "../catalogue-schema.js";
import { checkFillData, describeSampleShape, fillRecipe, isRecipeFill, OPTION_LIST_FIELDS, sampleKeysLine } from "./fill.js";
import { getRecipe, listRecipes, type Recipe } from "./index.js";

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  schemas: { serverToClient, commonTypes, catalog: easyCatalogueSchema(serverToClient) },
});
const CTX = { sessionKey: "agent:main:main", agentId: "main" };
const ID = { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-09T00:00:00.000Z" };

const recipe = (name: string): Recipe => {
  const found = getRecipe(name);
  if (!found) {
    throw new Error(`no recipe ${name}`);
  }
  return found;
};

/** The recipe's card sent as components with this data: what a fill must equal. */
function asComponents(source: Recipe, data: unknown, extra: Record<string, unknown> = {}) {
  return builder.build(
    {
      title: source.title,
      ...(source.summary ? { summary: source.summary } : {}),
      components: source.components,
      data,
      ...(source.finalActions ? { finalActions: source.finalActions } : {}),
      ...extra,
    },
    CTX,
    ID,
  );
}

function filled(source: Recipe, args: Record<string, unknown>) {
  const outcome = fillRecipe(source, args);
  if (!outcome.ok) {
    throw new Error(JSON.stringify(outcome.errors));
  }
  return { outcome, built: builder.build(outcome.show, CTX, ID) };
}

/** A small recipe for the shapes the bundled set does not show on its own. */
const SCRATCH: Recipe = {
  name: "scratch",
  hint: "a scratch card",
  when: "A scratch card.",
  vary: "Fill: data shaped like the sample (picks: value, title; go; weeks: name).",
  title: "Pick one",
  summary: "Sample line",
  components: [
    { id: "root", component: "Column", children: ["picks", "tabs", "go"] },
    { id: "picks", component: "ChoiceCards", options: { path: "/picks" }, value: { path: "/selection" }, action: { event: { name: "choose" } } },
    { id: "tabs", component: "Tabs", tabs: [{ title: { path: "/weeks/0/name" }, child: "w1" }, { title: { path: "/weeks/1/name" }, child: "w2" }] },
    { id: "w1", component: "Text", text: { path: "/weeks/0/note" } },
    { id: "w2", component: "Text", text: { path: "/weeks/1/note" } },
    { id: "go", component: "Button", label: { path: "/go" }, action: { event: { name: "go" } } },
  ],
  data: {
    picks: [
      { value: "a", title: "A" },
      { value: "b", title: "B" },
    ],
    selection: "",
    go: "Go",
    weeks: [
      { name: "One", note: "first" },
      { name: "Two", note: "second" },
    ],
  },
  finalActions: ["choose"],
};

describe("a fill", () => {
  it("is ui_show with a recipe and data and no components", () => {
    expect(isRecipeFill({ recipe: "linked-rows", data: {} })).toBe(true);
    expect(isRecipeFill({ recipe: "linked-rows" })).toBe(false);
    // Components beside a recipe and data are ignored: the recipe wins.
    expect(isRecipeFill({ recipe: "linked-rows", data: {}, components: [] })).toBe(true);
    expect(isRecipeFill({ data: {} })).toBe(false);
  });

  it("builds every recipe that has sample data into the card its components and that data make, naming it in the details", () => {
    for (const source of listRecipes().filter((each) => each.data)) {
      const { outcome, built } = filled(source, { recipe: source.name, data: source.data });
      expect(built.ok ? [] : built.errors, source.name).toEqual([]);
      expect(built, source.name).toEqual(asComponents(source, source.data));
      expect(outcome.ok && outcome.details, source.name).toEqual({
        recipe: source.name,
        title: source.title,
        ...(source.summary ? { summary: source.summary } : {}),
        components: source.components,
        finalActions: source.finalActions ?? [],
      });
    }
  });

  it("draws the agent's own data under the recipe's components, verbatim, with more or fewer items than the sample", () => {
    const results = recipe("linked-rows");
    const sample = results.data?.results as Array<Record<string, unknown>>;
    for (const items of [sample.slice(0, 1), [...sample, ...sample].map((item, index) => ({ ...item, value: `r${index}` }))]) {
      const { outcome, built } = filled(results, { recipe: "linked-rows", title: "Car sites", data: { results: items } });
      expect(outcome.ok && outcome.show.components).toEqual(results.components);
      expect(built.ok && built.record.data).toEqual({ results: items });
      expect(built).toEqual(asComponents(results, { results: items }, { title: "Car sites" }));
    }
  });

  it("leaves out a value the agent does not have: an optional one draws nothing, and the card still builds", () => {
    const stats = recipe("figures");
    const { built } = filled(stats, { recipe: "figures", data: { stats: [{ label: "Orders", value: "1,236" }] } });
    expect(built.ok).toBe(true);
  });
});

describe("the head of a fill", () => {
  const results = recipe("linked-rows");
  const data = results.data;

  it("is the agent's title and summary when it gives them", () => {
    const { outcome } = filled(results, { recipe: "linked-rows", data, title: "Car sites in Germany", summary: "Five, by traffic" });
    expect(outcome.ok && [outcome.show.title, outcome.show.summary]).toEqual(["Car sites in Germany", "Five, by traffic"]);
  });

  it("falls back to the recipe's title and summary together when the agent gives neither", () => {
    const stats = recipe("figures");
    const { outcome, built } = filled(stats, { recipe: "figures", data: stats.data });
    expect(outcome.ok && outcome.show.title).toBe(stats.title);
    expect(built.ok && built.record.title).toBe(stats.title);
    const status = recipe("progress");
    const withSummary = fillRecipe({ ...status, summary: "Sample line" }, { recipe: "progress", data: status.data });
    expect(withSummary.ok && withSummary.show.summary).toBe("Sample line");
  });

  it("never puts the sample's line under the agent's own title", () => {
    const outcome = fillRecipe(SCRATCH, { recipe: "scratch", data: SCRATCH.data, title: "Pick a slot" });
    expect(outcome.ok && outcome.show).not.toHaveProperty("summary");
    const blank = fillRecipe(SCRATCH, { recipe: "scratch", data: SCRATCH.data, title: "  " });
    expect(blank.ok && [blank.show.title, blank.show.summary]).toEqual(["Pick one", "Sample line"]);
    const own = fillRecipe(SCRATCH, { recipe: "scratch", data: SCRATCH.data, summary: "Only a line" });
    expect(own.ok && [own.show.title, own.show.summary]).toEqual(["Pick one", "Only a line"]);
  });
});

describe("the final actions of a fill", () => {
  const flights = recipe("route-rows");

  it("are the recipe's unless the agent passes its own", () => {
    const { outcome, built } = filled(flights, { recipe: "route-rows", data: flights.data });
    expect(outcome.ok && outcome.show.finalActions).toEqual(["choose"]);
    expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([["choose"], true]);
  });

  it("make a display card when the agent passes none: a show-me ask drops the pick", () => {
    const { outcome, built } = filled(flights, { recipe: "route-rows", data: flights.data, finalActions: [] });
    expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([[], false]);
    const pick = outcome.ok ? (outcome.show.components as Recipe["components"]).find((component) => component.component === "ChoiceCards") : undefined;
    expect(pick).toBeDefined();
    expect(pick).not.toHaveProperty("action");
    // Everything else is the recipe's, and the recipe itself is untouched.
    const others = outcome.ok ? (outcome.show.components as Recipe["components"]).filter((component) => component !== pick) : [];
    expect(others).toEqual(flights.components.filter((component) => component.component !== "ChoiceCards"));
    expect(flights.components.find((component) => component.component === "ChoiceCards")).toHaveProperty("action");
  });

  it("drop the one-tap question's, the spec-table's and the rows-that-open's picks for a card to read, each building with nothing to answer (DECISIONS 67)", () => {
    for (const name of ["one-tap", "spec-table", "rows-that-open"]) {
      const source = recipe(name);
      const { outcome, built } = filled(source, { recipe: name, data: source.data, finalActions: [] });
      expect(built.ok, `${name}: ${JSON.stringify(built.ok ? null : built.errors)}`).toBe(true);
      expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([[], false]);
      const pick = outcome.ok ? (outcome.show.components as Recipe["components"]).find((component) => component.component === "ChoiceCards") : undefined;
      expect(pick, name).not.toHaveProperty("action");
    }
    // What made each pick answer on a press is still there, and asks nothing of a choice with no action.
    const kept = (name: string) => filled(recipe(name), { recipe: name, data: recipe(name).data, finalActions: [] }).outcome;
    const pickOf = (name: string) => {
      const outcome = kept(name);
      return outcome.ok ? (outcome.show.components as Recipe["components"]).find((component) => component.component === "ChoiceCards") : undefined;
    };
    expect(pickOf("one-tap")).toMatchObject({ autoSubmit: true });
    expect(pickOf("spec-table")).toMatchObject({ layout: "columns" });
    expect(pickOf("rows-that-open")).toMatchObject({ detail: { componentId: "place-detail", path: "/rows" } });
  });

  it("keep a Button's action, which the canon requires: the button stays and its press is no longer final", () => {
    const confirm = recipe("yes-or-no");
    const { outcome, built } = filled(confirm, { recipe: "yes-or-no", data: confirm.data, finalActions: [] });
    expect(outcome.ok && outcome.show.components).toEqual(confirm.components);
    expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([[], false]);
  });

  it("are refused as any call's are when they name an action the card does not declare", () => {
    const { built } = filled(flights, { recipe: "route-rows", data: flights.data, finalActions: ["book"] });
    expect(built.ok ? [] : built.errors).toEqual([{ path: "/finalActions/0", message: '"book" is not an action of this card', hint: "Declared: choose." }]);
  });
});

describe("data not shaped like the sample", () => {
  const results = recipe("linked-rows");

  it("is refused at a pointer into data, with a hint naming the sample's keys", () => {
    const errors = checkFillData(results, { results: [{ title: "mobile.de", url: "https://www.mobile.de/" }] });
    expect(errors).toEqual([
      {
        path: "/data/results/0/url",
        message: "not a key of the linked-rows recipe's data here (value, title, description, meta, image, alt, links)",
        hint: `linked-rows takes data shaped like its sample: ${describeSampleShape(results.data)}`,
      },
    ]);
    expect(describeSampleShape(results.data)).toBe("{ results: [{ value, title, description, meta, image, alt, links: [{ label, href }] }] }");
  });

  it("names the nearest key for a slip", () => {
    const [error] = checkFillData(results, { result: [] });
    expect(error).toMatchObject({ path: "/data/result", hint: expect.stringMatching(/^did you mean "results"\? linked-rows takes data shaped like its sample: /) });
  });

  it("is refused for each wrong kind of value: an object, a list, a text, true or false, a null", () => {
    const status = recipe("progress");
    const cases: Array<[unknown, string, RegExp]> = [
      [[], "/data", /data must be an object/],
      ["flights", "/data", /data must be an object/],
      [{}, "/data", /data is empty/],
      [{ results: { title: "x" } }, "/data/results", /must be a list/],
      [{ results: ["x"] }, "/data/results/0", /must be an object/],
      [{ results: [{ title: { text: "x" } }] }, "/data/results/0/title", /must be a text or a number/],
      [{ results: [{ title: null }] }, "/data/results/0/title", /null: leave out a value/],
    ];
    for (const [data, path, message] of cases) {
      expect(checkFillData(results, data), JSON.stringify(data)).toEqual([expect.objectContaining({ path, message: expect.stringMatching(message) })]);
    }
    expect(checkFillData(status, { ...status.data, state: { label: "Running", tone: "info", busy: "yes" } })).toEqual([
      expect.objectContaining({ path: "/data/state/busy", message: "must be true or false, as in the sample" }),
    ]);
    // A number stands where the sample has a text, and a text where it has a number: both are drawn as words.
    expect(checkFillData(status, { ...status.data, current: "2", stats: [{ label: "Pages", value: 86 }] })).toEqual([]);
  });

  it("is refused for a list the card draws a fixed number of, with the count", () => {
    const sample = SCRATCH.data?.weeks as unknown[];
    expect(checkFillData(SCRATCH, { ...SCRATCH.data, weeks: [...sample, { name: "Three" }] })).toEqual([
      expect.objectContaining({
        path: "/data/weeks",
        message: "this recipe draws exactly 2 here (got 3)",
        hint: expect.stringMatching(/^send 2, or send the recipe's components adapted for another count\. scratch takes data shaped like its sample: /),
      }),
    ]);
    // A list a template repeats over takes any number.
    expect(checkFillData(SCRATCH, { ...SCRATCH.data, picks: [{ value: "a", title: "A" }] })).toEqual([]);
  });

  it("is refused where the card cannot draw without a value: a pick's value and title, a tab's title, a button's words", () => {
    const errors = checkFillData(SCRATCH, {
      picks: [{ value: "a" }, { title: "B" }, { value: "a", title: "C" }],
      go: "",
      weeks: [{ name: "One" }, { note: "no title" }],
    });
    expect(errors.map((error) => [error.path, error.message])).toEqual([
      ["/data/weeks/1/name", "missing: the card's Tabs.tabs.title reads it"],
      ["/data/go", "missing: the card's Button.label reads it"],
      ["/data/picks/0/title", "missing: each item needs value and title, which the card's ChoiceCards.options reads"],
      ["/data/picks/1/value", "missing: each item needs value and title, which the card's ChoiceCards.options reads"],
      ["/data/picks/2/value", '"a" repeats: each item needs its own value'],
    ]);
  });

  it("is refused past the most a component takes", () => {
    const picks = Array.from({ length: 13 }, (_, index) => ({ value: `v${index}`, title: `T${index}` }));
    expect(checkFillData(SCRATCH, { ...SCRATCH.data, picks })).toEqual([
      expect.objectContaining({ path: "/data/picks", message: "at most 12 here, the most a ChoiceCards.options takes (got 13)" }),
    ]);
  });

  it("refuses a recipe with no data to fill, pointing at its components", () => {
    const literal: Recipe = { ...SCRATCH, data: undefined };
    expect(checkFillData(literal, { picks: [] })).toEqual([
      { path: "/data", message: "the scratch recipe has no data to fill", hint: "Send its components adapted, with your own values." },
    ]);
  });

  it("stops at eight, as every refusal does", () => {
    const results8 = Array.from({ length: 12 }, () => ({ nope: 1 }));
    expect(checkFillData(results, { results: results8 })).toHaveLength(8);
  });
});

describe("what a fill's check reads from the canon", () => {
  it("takes a pick's, a fact's and a step's required fields from the canon's record fields", () => {
    const required = (name: string) =>
      Object.entries(RECORD_FIELDS[name] ?? {})
        .filter(([, field]) => field.required && field.kind !== "child")
        .map(([field]) => field);
    expect(required("ChoiceCards.options")).toEqual(["value", "title"]);
    expect(required("FactList.facts")).toEqual(["label", "value"]);
    expect(required("Stepper.steps")).toEqual(["label"]);
  });

  it("holds the option lists the canon checks without a table to what the canon refuses", () => {
    // OPTION_LIST_FIELDS restates the canon's `checkOptionList`: an option without either field is refused there too.
    const card = (component: string, options: unknown) => ({
      components: [{ id: "root", component, options, value: component === "Segmented" ? "a" : ["a"], ...(component === "Segmented" ? {} : { label: "Pick" }) }],
    });
    for (const [prop, fields] of Object.entries(OPTION_LIST_FIELDS)) {
      const component = prop.split(".")[0] as string;
      const whole = Object.fromEntries(fields.map((field) => [field, field === "value" ? "a" : "A"]));
      const other = { value: "b", label: "B" };
      expect(validateCardStructure(card(component, [whole, other])).ok, prop).toBe(true);
      for (const field of fields) {
        const without = { ...whole };
        delete without[field];
        expect(validateCardStructure(card(component, [without, other])).ok, `${prop} without ${field}`).toBe(false);
      }
    }
  });
});

describe("the sample's keys in a line", () => {
  it("names each top-level key, and a list of records with its records' keys", () => {
    expect(sampleKeysLine(recipe("linked-rows").data)).toBe("results: value, title, description, meta, image, alt, links");
    // A status card's shape, spelt here so another lane's change to the progress recipe does not move it.
    const status = { title: "x", state: { label: "Done" }, steps: [{ label: "a" }], current: 1, stats: [{ label: "a", value: "1" }, { label: "b", value: "2", note: "n" }] };
    expect(sampleKeysLine(status)).toBe("title, state; steps: label; current; stats: label, value, note");
    expect(sampleKeysLine(SCRATCH.data)).toBe("picks: value, title; selection, go; weeks: name, note");
    expect(sampleKeysLine(undefined)).toBe("");
  });
});
