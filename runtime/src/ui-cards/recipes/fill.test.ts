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
import { playerOneCatalogueSchema } from "../catalogue-schema.js";
import {
  checkFillData,
  DETAILS_LABEL,
  DETAILS_LABEL_KEY,
  describeSampleShape,
  FILL_LIST_WAY_OUT,
  fillRecipe,
  isRecipeFill,
  OPTION_LIST_FIELDS,
  PAGE_LINK_LABEL,
  sampleKeysLine,
  withNeutralLabels,
  withoutAnswers,
} from "./fill.js";
import { getRecipe, listRecipes, type Recipe, type RecipeComponent } from "./index.js";

const builder = createCardBuilder({
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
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
    {
      id: "picks",
      component: "ChoiceCards",
      options: { path: "/picks" },
      value: { path: "/selection" },
      action: { event: { name: "choose" } },
    },
    {
      id: "tabs",
      component: "Tabs",
      tabs: [
        { title: { path: "/weeks/0/name" }, child: "w1" },
        { title: { path: "/weeks/1/name" }, child: "w2" },
      ],
    },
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
    for (const items of [
      sample.slice(0, 1),
      [...sample, ...sample].map((item, index) => ({ ...item, value: `r${index}` })),
    ]) {
      const { outcome, built } = filled(results, {
        recipe: "linked-rows",
        title: "Car sites",
        data: { results: items },
      });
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
    const { outcome } = filled(results, {
      recipe: "linked-rows",
      data,
      title: "Car sites in Germany",
      summary: "Five, by traffic",
    });
    expect(outcome.ok && [outcome.show.title, outcome.show.summary]).toEqual([
      "Car sites in Germany",
      "Five, by traffic",
    ]);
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
    const pick = outcome.ok
      ? (outcome.show.components as Recipe["components"]).find((component) => component.component === "ChoiceCards")
      : undefined;
    expect(pick).toBeDefined();
    expect(pick).not.toHaveProperty("action");
    // Everything else is the recipe's, and the recipe itself is untouched.
    const others = outcome.ok
      ? (outcome.show.components as Recipe["components"]).filter((component) => component !== pick)
      : [];
    expect(others).toEqual(flights.components.filter((component) => component.component !== "ChoiceCards"));
    expect(flights.components.find((component) => component.component === "ChoiceCards")).toHaveProperty("action");
  });

  it("drop the one-tap question's, the spec-table's and the rows-that-open's picks for a card to read, each building with nothing to answer (DECISIONS 67)", () => {
    for (const name of ["one-tap", "spec-table", "rows-that-open"]) {
      const source = recipe(name);
      const { outcome, built } = filled(source, { recipe: name, data: source.data, finalActions: [] });
      expect(built.ok, `${name}: ${JSON.stringify(built.ok ? null : built.errors)}`).toBe(true);
      expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([[], false]);
      const pick = outcome.ok
        ? (outcome.show.components as Recipe["components"]).find((component) => component.component === "ChoiceCards")
        : undefined;
      expect(pick, name).not.toHaveProperty("action");
    }
    // What made each pick answer on a press is still there, and asks nothing of a choice with no action.
    const kept = (name: string) =>
      filled(recipe(name), { recipe: name, data: recipe(name).data, finalActions: [] }).outcome;
    const pickOf = (name: string) => {
      const outcome = kept(name);
      return outcome.ok
        ? (outcome.show.components as Recipe["components"]).find((component) => component.component === "ChoiceCards")
        : undefined;
    };
    expect(pickOf("one-tap")).toMatchObject({ autoSubmit: true });
    expect(pickOf("spec-table")).toMatchObject({ layout: "columns" });
    expect(pickOf("rows-that-open")).toMatchObject({ detail: { componentId: "place-detail", path: "/rows" } });
  });

  it("take out a Button whose action the agent left out, which the canon gives no way to stand without one, and the row it leaves empty", () => {
    // Steering round 24: the time-slots recipe kept its Approve and Suggest changes buttons under finalActions [], so
    // both models took its parts and built the days themselves. An empty list makes a display card (DECISIONS 68).
    for (const name of ["yes-or-no", "plan-to-approve", "checklist", "pick-one"]) {
      const source = recipe(name);
      const { outcome, built } = filled(source, { recipe: name, data: source.data, finalActions: [] });
      expect(built.ok ? [] : built.errors, name).toEqual([]);
      expect(built.ok && [built.record.finalActions, built.record.wait], name).toEqual([[], false]);
      const components = outcome.ok ? (outcome.show.components as Recipe["components"]) : [];
      expect(
        components.filter((component) => component.component === "Button"),
        name,
      ).toEqual([]);
      expect(
        components.filter((component) => component.action !== undefined),
        name,
      ).toEqual([]);
      // Nothing points at what left.
      const ids = new Set(components.map((component) => component.id));
      for (const component of components) {
        for (const child of Array.isArray(component.children) ? component.children : []) {
          expect(ids.has(child as string), `${name}: ${component.id} -> ${String(child)}`).toBe(true);
        }
      }
      // The recipe itself is untouched.
      expect(
        source.components.some((component) => component.component === "Button"),
        name,
      ).toBe(true);
    }
    // plan-to-approve's actions row held only the two buttons: it leaves with them, and the root no longer names it.
    const plan = filled(recipe("plan-to-approve"), {
      recipe: "plan-to-approve",
      data: recipe("plan-to-approve").data,
      finalActions: [],
    }).outcome;
    const planComponents = plan.ok ? (plan.show.components as Recipe["components"]) : [];
    expect(planComponents.map((component) => component.id)).not.toContain("actions");
    expect(planComponents.find((component) => component.id === "root")?.children).toEqual(["weeks"]);
  });

  it("keep a Button whose action stays final, and take out only the one left out", () => {
    const plan = recipe("plan-to-approve");
    const { outcome, built } = filled(plan, { recipe: "plan-to-approve", data: plan.data, finalActions: ["approve"] });
    expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([["approve"], true]);
    const components = outcome.ok ? (outcome.show.components as Recipe["components"]) : [];
    expect(components.filter((component) => component.component === "Button").map((button) => button.id)).toEqual([
      "approve",
    ]);
    expect(components.find((component) => component.id === "actions")?.children).toEqual(["approve"]);
  });

  it('take out score-review\'s retry for a perfect round: finalActions ["more"] keeps one button and no misses (DECISIONS 88)', () => {
    const source = recipe("score-review");
    const data = { stats: [{ label: "Score", value: "5 of 5" }], moreLabel: "Five more" };
    const { outcome, built } = filled(source, { recipe: "score-review", data, finalActions: ["more"] });
    expect(built.ok ? [] : built.errors).toEqual([]);
    expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([["more"], true]);
    const components = outcome.ok ? (outcome.show.components as Recipe["components"]) : [];
    expect(components.filter((component) => component.component === "Button").map((button) => button.id)).toEqual([
      "more",
    ]);
    expect(components.find((component) => component.id === "actions")?.children).toEqual(["more"]);
    // Its words are not asked for once it has gone; the one left needs its own.
    expect(
      fillRecipe(source, { recipe: "score-review", data: { stats: data.stats }, finalActions: ["more"] }),
    ).toMatchObject({
      ok: false,
      errors: [{ path: "/data/moreLabel" }],
    });
  });

  it("drop a pick whose list the data leaves out, whoever named its action, so the card is a display (ruling 68, lane cards-row-details-3)", () => {
    // one-thing filled for a product with nowhere to buy it waited for a pick among no offers, with nothing to press.
    const one = recipe("one-thing");
    const { rows: _rows, ...noOffers } = one.data ?? {};
    const offersOf = (outcome: ReturnType<typeof fillRecipe>) =>
      outcome.ok
        ? (outcome.show.components as Recipe["components"]).find((component) => component.id === "offers")
        : undefined;
    for (const [why, args] of [
      ["the list left out", { recipe: "one-thing", data: noOffers }],
      ["an empty list", { recipe: "one-thing", data: { ...noOffers, rows: [] } }],
      ["the action named by the agent", { recipe: "one-thing", data: noOffers, finalActions: ["choose"] }],
    ] as const) {
      const { outcome, built } = filled(one, args);
      expect(outcome.ok && outcome.show.finalActions, why).toEqual([]);
      expect(outcome.ok && outcome.details.finalActions, why).toEqual([]);
      expect(offersOf(outcome), why).toBeDefined();
      expect(offersOf(outcome), why).not.toHaveProperty("action");
      expect(built.ok && [built.record.finalActions, built.record.wait], why).toEqual([[], false]);
    }
    // With its offers the pick stays, and the recipe itself is untouched.
    const kept = filled(one, { recipe: "one-thing", data: one.data });
    expect(kept.built.ok && [kept.built.record.finalActions, kept.built.record.wait]).toEqual([["choose"], true]);
    expect(offersOf(kept.outcome)).toHaveProperty("action");
    expect(one.components.find((component) => component.id === "offers")).toHaveProperty("action");
  });

  it("keep a pick that has options anywhere the card draws it: time-slots with one day of entries waits, with none it is a display", () => {
    const slots = recipe("time-slots");
    const [week] = (slots.data?.weeks ?? []) as Array<{
      name: string;
      badge: unknown;
      days: Array<{ name: string; entries: unknown[] }>;
    }>;
    const days = (entries: (index: number) => unknown[]) => ({
      weeks: [{ ...week, days: (week?.days ?? []).map((day, index) => ({ ...day, entries: entries(index) })) }],
    });
    const some = filled(slots, {
      recipe: "time-slots",
      data: days((index) => (index === 0 ? (week?.days[0]?.entries ?? []) : [])),
    });
    expect(some.built.ok && [some.built.record.finalActions, some.built.record.wait]).toEqual([["choose"], true]);
    const none = filled(slots, { recipe: "time-slots", data: days(() => []) });
    expect(none.built.ok && [none.built.record.finalActions, none.built.record.wait]).toEqual([[], false]);
  });

  it("keep an action a Button answers, or a selector with literal options, whatever the data leaves out", () => {
    // pick-one's Button submits its picker: the fill cannot tie a Button to a list, so it stays, and asks for its words.
    const pickOne = recipe("pick-one");
    expect(fillRecipe(pickOne, { recipe: "pick-one", data: { chooseLabel: "Book it" } })).toMatchObject({
      ok: true,
      show: { finalActions: ["choose"] },
    });
    const literal: Recipe = {
      ...SCRATCH,
      components: SCRATCH.components.map((component) =>
        component.id === "picks" ? { ...component, options: [{ value: "a", title: "A" }] } : component,
      ),
    };
    const { weeks } = SCRATCH.data as { weeks: unknown };
    expect(fillRecipe(literal, { recipe: "scratch", data: { go: "Go", weeks } })).toMatchObject({
      ok: true,
      show: { finalActions: ["choose"] },
    });
    // The scratch card's bound pick with no picks is dropped; its Button's own action was never final.
    expect(fillRecipe(SCRATCH, { recipe: "scratch", data: { go: "Go", weeks } })).toMatchObject({
      ok: true,
      show: { finalActions: [] },
    });
  });

  it("ask no words of a Button they take out: pick-one shows its options without a chooseLabel, and needs one with its pick", () => {
    const pickOne = recipe("pick-one");
    const options = (pickOne.data as { options: unknown }).options;
    expect(fillRecipe(pickOne, { recipe: "pick-one", data: { options }, finalActions: [] }).ok).toBe(true);
    expect(fillRecipe(pickOne, { recipe: "pick-one", data: { options } })).toEqual({
      ok: false,
      errors: [
        expect.objectContaining({ path: "/data/chooseLabel", message: "missing: the card's Button.label reads it" }),
      ],
    });
  });

  it("are refused as any call's are when they name an action the card does not declare", () => {
    const { built } = filled(flights, { recipe: "route-rows", data: flights.data, finalActions: ["book"] });
    expect(built.ok ? [] : built.errors).toEqual([
      { path: "/finalActions/0", message: '"book" is not an action of this card', hint: "Declared: choose." },
    ]);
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
    expect(describeSampleShape(results.data)).toBe(
      "{ results: [{ value, title, description, meta, image, alt, links: [{ label, href }] }] }",
    );
  });

  it("names the nearest key for a slip", () => {
    const [error] = checkFillData(results, { result: [] });
    expect(error).toMatchObject({
      path: "/data/result",
      hint: expect.stringMatching(/^did you mean "results"\? linked-rows takes data shaped like its sample: /),
    });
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
      expect(checkFillData(results, data), JSON.stringify(data)).toEqual([
        expect.objectContaining({ path, message: expect.stringMatching(message) }),
      ]);
    }
    expect(checkFillData(status, { ...status.data, state: { label: "Running", tone: "info", busy: "yes" } })).toEqual([
      expect.objectContaining({ path: "/data/state/busy", message: "must be true or false, as in the sample" }),
    ]);
    // A number stands where the sample has a text, and a text where it has a number: both are drawn as words.
    expect(checkFillData(status, { ...status.data, current: "2", stats: [{ label: "Pages", value: 86 }] })).toEqual([]);
  });

  it("is refused for a list the card draws a fixed number of, with the count", () => {
    // A column per product: exactly the recipe's number.
    const table = recipe("spec-table");
    const products = (table.data?.products ?? []) as unknown[];
    expect(checkFillData(table, { ...table.data, products: products.slice(1) })).toEqual([
      expect.objectContaining({
        path: "/data/products",
        message: "this recipe draws exactly 3 here (got 2)",
        hint: expect.stringMatching(
          /^send 3, or send the recipe's components adapted for another count\. spec-table takes data shaped like its sample: /,
        ),
      }),
    ]);
    // A tab per item: one up to the recipe's tabs, so none or one more is refused.
    const sample = SCRATCH.data?.weeks as unknown[];
    for (const weeks of [[...sample, { name: "Three" }], []]) {
      expect(checkFillData(SCRATCH, { ...SCRATCH.data, weeks })).toEqual([
        expect.objectContaining({
          path: "/data/weeks",
          message: `this recipe draws one to 2 here, a tab each (got ${weeks.length})`,
          hint: expect.stringMatching(
            /^send one to 2, or send the recipe's components adapted for more\. scratch takes data shaped like its sample: /,
          ),
        }),
      ]);
    }
    expect(checkFillData(SCRATCH, { ...SCRATCH.data, weeks: sample.slice(0, 1) })).toEqual([]);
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
      expect.objectContaining({
        path: "/data/picks",
        message: "at most 12 here, the most a ChoiceCards.options takes (got 13)",
      }),
    ]);
  });

  it("refuses a recipe with no data to fill, pointing at its components", () => {
    const literal: Recipe = { ...SCRATCH, data: undefined };
    expect(checkFillData(literal, { picks: [] })).toEqual([
      {
        path: "/data",
        message: "the scratch recipe has no data to fill",
        hint: "Send its components adapted, with your own values.",
      },
    ]);
  });

  it("stops at eight, as every refusal does", () => {
    const results8 = Array.from({ length: 12 }, () => ({ nope: 1 }));
    expect(checkFillData(results, { results: results8 })).toHaveLength(8);
  });
});

describe("the tabs of a fill", () => {
  it("are one per item the agent gives, up to the recipe's: a tab and what only it draws leave with the item", () => {
    const sample = SCRATCH.data?.weeks as unknown[];
    const { outcome, built } = filled(SCRATCH, {
      recipe: "scratch",
      data: { ...SCRATCH.data, weeks: sample.slice(0, 1) },
    });
    expect(built.ok ? [] : built.errors).toEqual([]);
    const components = outcome.ok ? (outcome.show.components as Recipe["components"]) : [];
    expect(components.find((component) => component.id === "tabs")?.tabs).toEqual([
      { title: { path: "/weeks/0/name" }, child: "w1" },
    ]);
    expect(components.map((component) => component.id)).not.toContain("w2");
    // The details keep the card as it was shown, so a rebuild draws one tab too; the recipe is untouched.
    expect(outcome.ok && outcome.details.components).toEqual(components);
    expect(SCRATCH.components.find((component) => component.id === "tabs")?.tabs).toHaveLength(2);
  });

  it("let tabbed-detail show one or two stays and plan-to-approve one week, as they are", () => {
    const stays = recipe("tabbed-detail");
    const list = (stays.data?.stays ?? []) as unknown[];
    for (const count of [1, 2]) {
      const { outcome, built } = filled(stays, {
        recipe: "tabbed-detail",
        data: { ...stays.data, stays: list.slice(0, count) },
      });
      expect(built.ok ? [] : built.errors, String(count)).toEqual([]);
      const ids = outcome.ok ? (outcome.show.components as Recipe["components"]).map((component) => component.id) : [];
      expect(
        ids.filter((id) => id.startsWith("stay3")),
        String(count),
      ).toEqual([]);
      expect(
        ids.some((id) => id.startsWith("stay2")),
        String(count),
      ).toBe(count === 2);
    }
    const plan = recipe("plan-to-approve");
    const weeks = (plan.data?.weeks ?? []) as unknown[];
    expect(filled(plan, { recipe: "plan-to-approve", data: { ...plan.data, weeks: weeks.slice(0, 1) } }).built.ok).toBe(
      true,
    );
  });
});

describe("the time-slots recipe (steering round 24)", () => {
  const slots = recipe("time-slots");
  const components = (outcome: ReturnType<typeof fillRecipe>) =>
    outcome.ok ? (outcome.show.components as Recipe["components"]) : [];

  it("draws days of timed entries, not a plan to approve: a tile per week with its pill, each day's entries a pick with the time", () => {
    // Its hint said "days of timed entries, to show or pick" while its body was the approval plan (Approve and
    // Suggest changes, three week tabs of ideas): both models fetched it and composed the days themselves.
    expect(slots.hint).toBe("days of timed entries, to show or pick");
    expect(slots.components.some((component) => component.component === "Button")).toBe(false);
    expect(slots.finalActions).toEqual(["choose"]);
    const tabs = slots.components.find((component) => component.component === "Tabs");
    expect((tabs?.tabs as Array<{ badge?: unknown }> | undefined)?.every((tab) => tab.badge !== undefined)).toBe(true);
    const pick = slots.components.find((component) => component.component === "ChoiceCards");
    expect(pick).toMatchObject({
      options: { path: "entries" },
      value: { path: "/selection" },
      autoSubmit: true,
      action: { event: { name: "choose" } },
    });
    expect(JSON.stringify(slots)).not.toMatch(/approve|revise|Suggest changes/i);
    // Each entry is a pick: its value, its words and the time in meta.
    const weeks = slots.data?.weeks as Array<{ days: Array<{ entries: Array<Record<string, unknown>> }> }>;
    expect(Object.keys(weeks[0]?.days[0]?.entries[0] ?? {})).toEqual([
      "value",
      "title",
      "meta",
      "description",
      "badge",
      "tone",
    ]);
  });

  it("is a card to read with finalActions []: nothing answers and it does not wait", () => {
    const { outcome, built } = filled(slots, { recipe: "time-slots", data: slots.data, finalActions: [] });
    expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([[], false]);
    expect(components(outcome).filter((component) => component.action !== undefined)).toEqual([]);
    expect(outcome.ok && outcome.details.finalActions).toEqual([]);
  });

  it("answers with the time picked as it is, and waits", () => {
    const { built } = filled(slots, { recipe: "time-slots", data: slots.data });
    expect(built.ok && [built.record.finalActions, built.record.wait]).toEqual([["choose"], true]);
  });

  // Live check 2026-10-12, fault 12: the first fill was refused at /data/selection, "not a key of the time-slots
  // recipe's data here (weeks)", though the recipe's own day-entries writes the person's pick there: a round trip a
  // fill. The pick is the person's, not the agent's: the fill takes it out, whatever was seeded, and the card starts
  // unpicked (`fill-seed.wiring.test.ts` answers such a card through the acceptor).
  it("takes out the person's answer the sample leaves out, the time picked at /selection, and still refuses a key nothing binds", () => {
    const weeks = slots.data?.weeks as Array<{ days: Array<{ entries: Array<{ value: string }> }> }>;
    const pick = weeks[0]?.days[0]?.entries[0]?.value;
    for (const selection of [pick, [], 0, ""]) {
      const { built } = filled(slots, { recipe: "time-slots", data: { ...slots.data, selection } });
      expect(built.ok ? built.record.data : built.errors).toEqual(slots.data);
    }
    expect(withoutAnswers(slots.data, slots.components, slots.data)).toBe(slots.data);
    // A key the sample has is the agent's to give, a seeded answer included (the checklist's ticks).
    const checklist = recipe("checklist");
    expect(withoutAnswers(checklist.data, checklist.components, checklist.data)).toBe(checklist.data);
    // Each item of a list the card repeats over is bound as the list's item: a key its template reads is the item's own.
    expect(checkFillData(slots, { weeks: weeks.map((week) => ({ ...week, chosen: 1 })) })).toEqual(
      weeks.map((_, i) =>
        expect.objectContaining({
          path: `/data/weeks/${i}/chosen`,
          message: "not a key of the time-slots recipe's data here (name, badge, days)",
        }),
      ),
    );
    expect(checkFillData(slots, { ...slots.data, chosen: pick })).toEqual([
      expect.objectContaining({
        path: "/data/chosen",
        message: "not a key of the time-slots recipe's data here (weeks)",
      }),
    ]);
  });

  it("shows one week as one tile, a timetable or what is on, and refuses four", () => {
    const weeks = (slots.data?.weeks ?? []) as unknown[];
    const one = filled(slots, {
      recipe: "time-slots",
      title: "School week",
      data: { weeks: weeks.slice(1, 2) },
      finalActions: [],
    });
    expect(one.built.ok ? [] : one.built.errors).toEqual([]);
    expect(components(one.outcome).find((component) => component.component === "Tabs")?.tabs).toHaveLength(1);
    expect(components(one.outcome).map((component) => component.id)).not.toContain("week3");
    expect(fillRecipe(slots, { recipe: "time-slots", data: { weeks: [...weeks, weeks[0]] } })).toEqual({
      ok: false,
      errors: [
        expect.objectContaining({
          path: "/data/weeks",
          message: "this recipe draws one to 3 here, a tab each (got 4)",
        }),
      ],
    });
  });
});

describe("a link to the original page (ruling 62) in a fill", () => {
  const stays = recipe("picture-tiles");
  const sample = (stays.data?.stays ?? []) as Array<Record<string, unknown>>;
  const withoutWords = sample.map(({ link: _link, ...rest }) => rest);
  const linksOf = (data: unknown, list: string) =>
    ((data as Record<string, Array<{ link?: unknown }>>)[list] ?? []).map((item) => item.link);

  it("takes its words from the data where the data gives them", () => {
    const words = sample.map((stay, index) => ({ ...stay, link: `Book room ${index + 1}` }));
    const { outcome } = filled(stays, { recipe: "picture-tiles", data: { stays: words } });
    expect(outcome.ok && linksOf(outcome.show.data, "stays")).toEqual(["Book room 1", "Book room 2"]);
  });

  it("reads See the page where the data gives the page and no words, never the kind the recipe was drawn for", () => {
    // Steering round 24: Opus's restaurants read "See the hotel" and Sol's Gozo hotels "See the restaurant".
    expect(PAGE_LINK_LABEL).toBe("See the page");
    const data = { stays: [{ ...withoutWords[0] }, { ...withoutWords[1], link: "Rooms at the Isarblick" }] };
    const { outcome, built } = filled(stays, { recipe: "picture-tiles", data });
    expect(outcome.ok && linksOf(outcome.show.data, "stays")).toEqual(["See the page", "Rooms at the Isarblick"]);
    expect(built.ok && linksOf(built.record.data, "stays")[0]).toBe("See the page");
    // The agent's own data is not changed under it.
    expect(data.stays[0]).not.toHaveProperty("link");
    const hotels = recipe("rows-that-open");
    const rows = ((hotels.data?.rows ?? []) as Array<Record<string, unknown>>).map(({ link: _link, ...rest }) => rest);
    const placed = filled(hotels, { recipe: "rows-that-open", data: { rows } }).outcome;
    expect(placed.ok && linksOf(placed.show.data, "rows")).toEqual(rows.map(() => "See the page"));
  });

  it("adds no words where there is no page, and leaves every other link and value alone", () => {
    const bare = withoutWords.map(({ href: _href, ...rest }) => rest);
    expect(withNeutralLabels(stays.components, { stays: bare })).toEqual({ stays: bare });
    // A link whose words are the recipe's own (route-rows' "View fare") or a list of links (linked-rows) is not one.
    for (const name of ["route-rows", "linked-rows", "one-thing"]) {
      const source = recipe(name);
      expect(withNeutralLabels(source.components, source.data), name).toBe(source.data);
    }
    // The other recipes with a page and its words: product-tiles, tabbed-detail (by place) and sections (one page).
    const products = recipe("product-tiles");
    const items = ((products.data?.products ?? []) as Array<Record<string, unknown>>).map(
      ({ link: _link, ...rest }) => rest,
    );
    expect(linksOf(withNeutralLabels(products.components, { products: items }), "products")).toEqual(
      items.map(() => "See the page"),
    );
    const detail = recipe("tabbed-detail");
    const tabbed = {
      ...detail.data,
      stays: ((detail.data?.stays ?? []) as Array<Record<string, unknown>>).map(({ link: _link, ...rest }) => rest),
    };
    expect(linksOf(withNeutralLabels(detail.components, tabbed), "stays")).toEqual([
      "See the page",
      "See the page",
      "See the page",
    ]);
    const menu = recipe("sections");
    const { link: _menuLink, ...unworded } = menu.data ?? {};
    expect((withNeutralLabels(menu.components, unworded) as { link?: unknown }).link).toBe("See the page");
    expect(withNeutralLabels(stays.components, "not an object")).toBe("not an object");
  });
});

describe("a row's disclosure in a fill: its words from the data, else Details, and nothing with nothing to open (DECISIONS 79)", () => {
  const route = recipe("route-rows");
  const sample = (route.data?.flights ?? []) as Array<Record<string, unknown>>;
  /** The sample's fares as an agent sends them: no words for the disclosure, the last fare with no rules. */
  const fares = sample.map(({ detailsLabel: _label, ...rest }, index) => {
    if (index !== 2) {
      return rest;
    }
    const { rules: _rules, ...bare } = rest;
    return bare;
  });
  const labelsOf = (data: unknown) =>
    ((data as { flights?: Array<{ detailsLabel?: unknown }> }).flights ?? []).map((fare) => fare.detailsLabel);

  it("route-rows binds its disclosure's words to detailsLabel and its body to the row's rules, the sample saying Fare rules", () => {
    // On mai every fare drew a fixed "Fare rules" toggle, with nothing behind it on a fare that came with no rules.
    expect(DETAILS_LABEL_KEY).toBe("detailsLabel");
    expect(DETAILS_LABEL).toBe("Details");
    const disclosure = route.components.find((component) => component.component === "Disclosure");
    expect(disclosure).toMatchObject({ summary: { path: DETAILS_LABEL_KEY }, child: "flight-rules-facts" });
    expect(route.components.find((component) => component.id === "flight-rules-facts")).toMatchObject({
      component: "FactList",
      facts: { path: "rules" },
    });
    expect(sample.map((fare) => fare.detailsLabel)).toEqual(["Fare rules", "Fare rules", "Fare rules"]);
    // The sample gives its own words, so a fill of it is the sample's data as it is: the recipe at parity.
    expect(withNeutralLabels(route.components, route.data)).toBe(route.data);
    expect(route.vary).toMatch(/rules: facts to open \(bags, changes, a note\) under detailsLabel, else Details/);
  });

  it("reads Details on a row with something to open and no words, keeps the data's words, and gives none to a row with nothing to open", () => {
    const data = {
      flights: [
        fares[0],
        {
          ...fares[1],
          detailsLabel: "Bags and changes",
          rules: [
            { label: "Bags", value: "One cabin bag" },
            { label: "Note", value: "Seats at check-in" },
          ],
        },
        fares[2],
        { ...fares[0], value: "f4", rules: [] },
      ],
    };
    const { outcome, built } = filled(route, { recipe: "route-rows", data });
    expect(outcome.ok && labelsOf(outcome.show.data)).toEqual(["Details", "Bags and changes", undefined, undefined]);
    expect(built.ok && labelsOf(built.record.data)).toEqual(["Details", "Bags and changes", undefined, undefined]);
    // The agent's own data is not changed under it.
    expect(data.flights[0]).not.toHaveProperty("detailsLabel");
  });

  it("fills as before for data a fill already sent: rules and no words, the keys unchanged", () => {
    expect(checkFillData(route, { flights: fares })).toEqual([]);
    const { outcome, built } = filled(route, { recipe: "route-rows", data: { flights: fares } });
    expect(outcome.ok && labelsOf(outcome.show.data)).toEqual(["Details", "Details", undefined]);
    expect(built.ok).toBe(true);
    // A typo of the new key is refused at its pointer with the nearest name, as every other key is.
    expect(checkFillData(route, { flights: [{ ...fares[0], detailLabel: "More" }] })).toEqual([
      expect.objectContaining({
        path: "/data/flights/0/detailLabel",
        hint: expect.stringMatching(/^did you mean "detailsLabel"\?/),
      }),
    ]);
  });

  it("is general: any disclosure bound to detailsLabel, its body anything the item gives, a literal body always something", () => {
    const card = (body: RecipeComponent[]): RecipeComponent[] => [
      { id: "root", component: "Column", children: { componentId: "row", path: "/rows" } },
      { id: "row", component: "Disclosure", summary: { path: DETAILS_LABEL_KEY }, child: "body" },
      ...body,
    ];
    const noted = card([
      { id: "body", component: "Column", children: ["note", "bags"] },
      { id: "note", component: "Text", text: { path: "note" } },
      { id: "bags", component: "List", children: { componentId: "bag", path: "bags" } },
      { id: "bag", component: "Text", text: { path: "text" } },
    ]);
    const rows = [
      { note: "Gate closes 30 minutes before" },
      { bags: [{ text: "One cabin bag" }] },
      { bags: [] },
      { note: "  " },
      {},
      { detailsLabel: "Mine", note: "x" },
    ];
    expect(
      (withNeutralLabels(noted, { rows }) as { rows: Array<{ detailsLabel?: unknown }> }).rows.map(
        (row) => row.detailsLabel,
      ),
    ).toEqual(["Details", "Details", undefined, undefined, undefined, "Mine"]);
    const literal = card([{ id: "body", component: "Text", text: "Bring a passport" }]);
    expect(withNeutralLabels(literal, { rows: [{}] })).toEqual({ rows: [{ detailsLabel: "Details" }] });
    // A disclosure whose words are literal, or bound to another key, is the recipe's own and is left alone.
    const fixed = card([{ id: "body", component: "Text", text: { path: "note" } }]).map((component) =>
      component.id === "row" ? { ...component, summary: { path: "title" } } : component,
    );
    const data = { rows: [{ note: "x" }] };
    expect(withNeutralLabels(fixed, data)).toBe(data);
  });
});

describe("the sections recipe without prices (steering round 24)", () => {
  it("fills rows under headings with only a name and a line: no price, picture or marks asked for", () => {
    // Sol fetched sections for a changelog and left it, the recipe having come back as a menu with pictures and prices.
    const sections = recipe("sections");
    expect(sections.when).toMatch(/^Rows under headings: /);
    expect(sections.when).toMatch(/a changelog/);
    expect(sections.when).toMatch(/a picture, marks and a price only where they apply/);
    const changelog = {
      sections: [
        {
          name: "2.4 · 8 Oct",
          items: [{ title: "Added", description: "Dark mode for the reader." }, { title: "Fixed" }],
        },
        { name: "2.3 · 24 Sep", items: [{ title: "Changed", description: "Faster search." }] },
      ],
    };
    const { outcome, built } = filled(sections, { recipe: "sections", title: "What's new", data: changelog });
    expect(built.ok ? [] : built.errors).toEqual([]);
    expect(outcome.ok && outcome.show.components).toEqual(sections.components);
  });
});

describe("the progress recipe's snapshot (steering round 24)", () => {
  it("says when a snapshot was taken in asOf, beside a pill that is not busy, and the fill checks it", () => {
    // Opus kept busy: true for a pasted snapshot, so it pulsed as a live job, and had nowhere to say its age.
    const status = recipe("progress");
    expect(status.data).toMatchObject({ asOf: expect.any(String), state: { busy: false } });
    expect(status.components.find((component) => component.id === "as-of")).toMatchObject({
      component: "Text",
      text: { path: "/asOf" },
    });
    expect(status.when).toMatch(
      /A job you run: state busy, moved on with ui_update; a snapshot you were given: not busy, and asOf says when it was taken\.$/,
    );
    expect(checkFillData(status, { ...status.data, asOf: { at: "14:32" } })).toEqual([
      expect.objectContaining({ path: "/data/asOf", message: "must be a text or a number, as in the sample" }),
    ]);
    const { asOf: _asOf, ...live } = status.data ?? {};
    expect(
      filled(status, { recipe: "progress", data: { ...live, state: { label: "Running", tone: "info", busy: true } } })
        .built.ok,
    ).toBe(true);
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
      components: [
        {
          id: "root",
          component,
          options,
          value: component === "Segmented" ? "a" : ["a"],
          ...(component === "Segmented" ? {} : { label: "Pick" }),
        },
      ],
    });
    for (const [prop, fields] of Object.entries(OPTION_LIST_FIELDS)) {
      const component = prop.split(".")[0];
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
    expect(sampleKeysLine(recipe("linked-rows").data)).toBe(
      "results: value, title, description, meta, image, alt, links",
    );
    // A status card's shape, spelt here so another lane's change to the progress recipe does not move it.
    const status = {
      title: "x",
      state: { label: "Done" },
      steps: [{ label: "a" }],
      current: 1,
      stats: [
        { label: "a", value: "1" },
        { label: "b", value: "2", note: "n" },
      ],
    };
    expect(sampleKeysLine(status)).toBe("title, state; steps: label; current; stats: label, value, note");
    expect(sampleKeysLine(SCRATCH.data)).toBe("picks: value, title; selection, go; weeks: name, note");
    expect(sampleKeysLine(undefined)).toBe("");
  });
});

/**
 * The way out of a refused fill (DECISIONS 66: adapt a recipe, never abandon it; lane cards-table-recipes). A list past
 * the cap of the component that draws it cannot be fixed in the data, so its refusal says to use another recipe or
 * send the components adapted. Every other refusal the canon makes of the data (a Table's row, a Chart's point, a
 * second series off the first's labels, a quiz's reveal) is fixed in the data, and keeps the canon's own hint: until
 * this lane each of them was told to leave the recipe, because every bound-list refusal was taken for a cap.
 */
describe("the way out of a refused fill", () => {
  const refusals = (name: string, data: unknown) => checkFillData(recipe(name), data);
  const wayOut = `; ${FILL_LIST_WAY_OUT}`;
  /** A mid-table row of the league sample, to repeat. */
  const leagueRow = () => ((recipe("table-rows").data?.rows ?? []) as Array<Record<string, unknown>>)[3];

  it("is said for a list past its cap, at the list's pointer, nested under a template item too", () => {
    const bars = Array.from({ length: 13 }, (_, index) => ({ label: `Bar ${index + 1}`, value: index }));
    const points = Array.from({ length: 61 }, (_, index) => ({ label: `D${index + 1}`, value: index }));
    const rows = Array.from({ length: LIMITS.maxListItems + 1 }, (_, index) => ({ ...leagueRow(), pos: index + 1 }));
    const slots = recipe("time-slots").data as {
      weeks: Array<{ days: Array<{ entries: Array<Record<string, unknown>> }> }>;
    };
    const entry = slots.weeks[0].days[0].entries[0];
    const crowded = structuredClone(slots);
    crowded.weeks[0].days[0].entries = Array.from({ length: 13 }, (_, index) => ({ ...entry, value: `slot-${index}` }));
    for (const [name, data, path] of [
      ["bar-chart", { points: bars }, "/data/points"],
      ["line-chart", { points }, "/data/points"],
      ["table-rows", { rows }, "/data/rows"],
      ["time-slots", crowded, "/data/weeks/0/days/0/entries"],
    ] as const) {
      const [first] = refusals(name, data);
      expect(first?.path, name).toBe(path);
      expect(first?.message, name).toMatch(/^at most \d+ here, /);
      expect(first?.hint?.endsWith(wayOut), `${name}: ${first?.hint}`).toBe(true);
    }
  });

  it("is never said for a slip the data fixes: each keeps the canon's own hint, word for word", () => {
    const league = recipe("table-rows").data?.rows as Array<Record<string, unknown>>;
    const months = recipe("line-chart").data?.points as Array<{ label: string; value: number }>;
    const quiz = recipe("pick-and-reveal").data as Record<string, unknown>;
    const slips: Array<[string, unknown, string, string]> = [
      [
        "bar-chart",
        {
          points: [
            { label: "Rent", value: 1100 },
            { label: "Groceries", value: "£412.50" },
          ],
        },
        "/data/points/1/value",
        'a number such as 420, not "£420": the unit goes in unit',
      ],
      [
        "bar-chart",
        {
          points: [
            { label: "Rent", value: 1100 },
            { label: "Rent", value: 5 },
          ],
        },
        "/data/points/1/label",
        "give each bar a label of its own",
      ],
      [
        "line-chart",
        {
          points: months,
          compare: [
            { label: "Mar", value: 1 },
            { label: "Feb", value: 2 },
          ],
        },
        "/data/compare/1/label",
        "compare takes points' labels in points' order, each once; leave out a label the second line has no value for",
      ],
      [
        "table-rows",
        { rows: league.map(({ gd: _gd, ...row }) => row) },
        "/data/rows",
        "leave the column out, or give its key as the rows carry it",
      ],
      [
        "table-rows",
        {
          rows: [
            {
              ...league[0],
              team: "Harbour Rovers, who have not lost at home since the spring and look like running away with it",
            },
          ],
        },
        "/data/rows/0/team",
        "a cell holds a short value; a sentence goes in a list of rows, never a table",
      ],
    ];
    for (const [name, data, path, hint] of slips) {
      const [first] = refusals(name, data);
      expect(first, `${name} ${path}`).toEqual({ path, message: expect.any(String), hint });
    }
    // A quiz's reveal that names no option is the data's to fix too (DECISIONS 88).
    const [reveal] = refusals("pick-and-reveal", { ...quiz, reveal: { answer: "split" } });
    expect(reveal?.path).toBe("/data/reveal/answer");
    expect(reveal?.hint).not.toContain(FILL_LIST_WAY_OUT);
  });

  it("is said for a list past its cap that also hides another fault: the count is what the data cannot fix", () => {
    // 101 rows with no goal difference: the canon refuses the count and reads the rows no further.
    const rows = Array.from({ length: LIMITS.maxListItems + 1 }, (_, index) => {
      const { gd: _gd, ...row } = leagueRow();
      return { ...row, pos: index + 1 };
    });
    const [first] = refusals("table-rows", { rows });
    expect(first?.message).toMatch(/^at most 100 here/);
    expect(first?.hint?.endsWith(wayOut)).toBe(true);
  });
});
