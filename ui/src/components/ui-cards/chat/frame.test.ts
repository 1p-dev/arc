/**
 * The frame rule (DECISIONS 46, 47 and 50; the demo's v3) over the cards
 * shown before recipes, as the store keeps them (runtime/src/ui-cards/recipes/
 * fixtures, each under the recipe name the migration kept): the question, a
 * confirm, a form and an input with a submit are framed; a list, a list that
 * waits, a deck, a compare, a plan and a display card are part of the reply.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COLLECTION_COMPONENT_NAMES, INPUT_COMPONENT_NAMES } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import { cardFrame, FRAME_COMPONENT_LISTS } from "./frame";

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/fixtures");
type Migrated = Pick<CardRecord, "spec" | "finalActions" | "recipe">;
/** The stored card a fixture is: its frozen components, under the name it was shown by, which the migration kept as its recipe. */
const migrated = (file: string): Migrated => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${file}.json`), "utf8")) as { input: { name: string }; expected: Migrated };
  return { ...fixture.expected, recipe: { name: fixture.input.name } };
};

describe("which cards the chat frames", () => {
  it.each([
    ["a form (a FormFlow root)", "form.maximal"],
    ["the question (choice-cards)", "question.minimal"],
    ["a confirm", "confirm.minimal"],
    ["an option list, an input with a submit", "options.maximal"],
    ["a checklist to submit", "steps.maximal"],
  ])("frames %s", (_what, file) => {
    expect(cardFrame(migrated(file))).toBe("frame");
  });

  it.each([
    ["a list of items", "results.items-minimal"],
    ["a list of items that waits for a pick", "results.items-rows-choose-multiple"],
    ["a list of restaurants", "places.restaurants-to-read"],
    ["restaurants to book", "places.restaurants-maximal"],
    ["a list of places", "places.maximal"],
    ["places to pick from", "places.choose"],
    ["stays to book", "stays.maximal"],
    ["stays to read", "stays.to-read"],
    ["a list of people", "results.people-to-read"],
    ["results", "results.maximal"],
    ["findings", "results.findings"],
    ["flights to book", "flights.maximal"],
    ["flights to read", "flights.to-read"],
    ["a deck", "deck.cars"],
    ["a compare with its pick", "compare.maximal"],
    ["a plan to approve", "schedule.maximal"],
    ["a plan review", "plan-review.maximal"],
    ["a status", "status.maximal"],
    ["a menu", "menu.maximal"],
    ["stats", "stats.maximal"],
    ["a gallery", "gallery.maximal"],
  ])("leaves %s in the reply with no frame", (_what, file) => {
    expect(cardFrame(migrated(file))).toBe("bare");
  });

  it("leaves a deck that picks unframed: the stack is the card's surface", () => {
    const deck = migrated("deck.cars");
    expect(cardFrame({ ...deck, finalActions: ["choose"] })).toBe("bare");
  });

  it("frames an agent's own card by its shape: an input with a submit, a choice drawn as cards, buttons alone", () => {
    const spec = (components: Array<Record<string, unknown>>) => ({ components: [{ id: "root", component: "Column", children: components.map((c) => c.id) }, ...components] }) as never;
    expect(cardFrame({ spec: { components: [{ id: "root", component: "FormFlow", children: [] }] } as never, finalActions: [] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "f", component: "TextField" }, { id: "b", component: "Button" }]), finalActions: ["send"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards" }]), finalActions: ["choose"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "b", component: "Button" }]), finalActions: ["confirm"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards", columns: 1, action: { event: { name: "choose" } } }]), finalActions: ["choose"] })).toBe("bare");
    // Rows with no action of their own are a checklist, an input of the card's own submit: framed, with a recipe or without.
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards", columns: 1 }, { id: "b", component: "Button" }]), finalActions: ["submit"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards", columns: 1 }, { id: "b", component: "Button" }]), finalActions: ["submit"], recipe: { name: "steps" } })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "l", component: "List" }, { id: "b", component: "Button" }]), finalActions: ["refresh"] })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "t", component: "TextField" }]), finalActions: [] })).toBe("bare");
  });

  it("frames the question and leaves stays, a compare and a plan review in the reply, as the demo and the cards before recipes drew them (recipes batch 2, A)", () => {
    const spec = (components: Array<Record<string, unknown>>) => ({ components: [{ id: "root", component: "Column", children: [components[0].id] }, ...components] }) as never;
    const plans = [{ value: "starter", title: "Starter", price: "£5" }, { value: "pro", title: "Pro", price: "£15" }];
    const stays = [{ value: "lindenhof", title: "The Lindenhof", image: "https://images.example.com/demo/room.png" }, { value: "isarblick", title: "Hotel Isarblick" }];
    const question = spec([{ id: "plans", component: "ChoiceCards", columns: 3, options: plans, action: { event: { name: "choose" } } }]);
    expect(cardFrame({ spec: question, finalActions: ["choose"] })).toBe("frame");
    // Stays: picture cards two-up, literal or bound to the card's data
    expect(cardFrame({ spec: spec([{ id: "stays", component: "ChoiceCards", columns: 2, options: stays, action: { event: { name: "choose" } } }]), finalActions: ["choose"] })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "stays", component: "ChoiceCards", columns: 2, options: { path: "/stays" }, action: { event: { name: "choose" } } }]), finalActions: ["choose"], data: { stays } })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "plans", component: "ChoiceCards", columns: 2, options: { path: "/plans" } }]), finalActions: ["choose"], data: { plans } })).toBe("frame");
    // Stays drawn through a row template child whose picture is in the child (the stays recipe, batch 3)
    const slotted = spec([
      { id: "stays", component: "ChoiceCards", columns: 2, options: [{ value: "a", title: "A" }], children: { componentId: "stay", path: "/stays" }, action: { event: { name: "choose" } } },
      { id: "stay", component: "Column", children: ["stay-image", "stay-name"] },
      { id: "stay-image", component: "Image", url: { path: "image" }, variant: "header" },
      { id: "stay-name", component: "Text", text: { path: "name" } },
    ]);
    expect(cardFrame({ spec: slotted, finalActions: ["choose"] })).toBe("bare");
    // A compare: the table is a List, the pick under it a ChoiceCards
    const compare = spec([
      { id: "table", component: "List", children: ["head"] },
      { id: "head", component: "Row", children: [] },
      { id: "pick", component: "ChoiceCards", columns: 3, options: plans, action: { event: { name: "choose" } } },
    ]);
    expect(cardFrame({ spec: compare, finalActions: ["choose"] })).toBe("bare");
    // A plan review: ideas to keep in tabs
    const review = spec([
      { id: "weeks", component: "Tabs", tabs: [{ title: "Week 1", child: "ideas" }] },
      { id: "ideas", component: "ChoiceCards", columns: 2, variant: "multipleSelection", options: plans, action: { event: { name: "approve" } } },
    ]);
    expect(cardFrame({ spec: review, finalActions: ["approve"] })).toBe("bare");
  });

  it("reads a migrated card's recipe as the wire sends it: the framed names frame, any other recipe frames only an input", () => {
    const spec = (components: Array<Record<string, unknown>>) => ({ components: [{ id: "root", component: "Column", children: components.map((c) => c.id) }, ...components] }) as never;
    // Picture cards to pick: bare by their shape, framed as the question they were shown as (its old name kept).
    const pictured = spec([{ id: "c", component: "ChoiceCards", columns: 2, options: [{ value: "a", title: "A", image: "https://images.example.com/a.png" }], action: { event: { name: "choose" } } }]);
    expect(cardFrame({ spec: pictured, finalActions: ["choose"] })).toBe("bare");
    for (const name of ["choice-cards", "confirm", "form"]) expect(cardFrame({ spec: pictured, finalActions: ["choose"], recipe: { name } }), name).toBe("frame");
    // A question by its shape: framed when composed, part of the reply when it was a list shown before recipes.
    const question = spec([{ id: "c", component: "ChoiceCards", columns: 3, options: [{ value: "a", title: "A" }], action: { event: { name: "choose" } } }]);
    expect(cardFrame({ spec: question, finalActions: ["choose"] })).toBe("frame");
    expect(cardFrame({ spec: question, finalActions: ["choose"], recipe: { name: "places" } })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "t", component: "TextField" }, { id: "b", component: "Button" }]), finalActions: ["send"], recipe: { name: "places" } })).toBe("frame");
  });

  it("frames a one-tap question as the question it is, its footer gone (DECISIONS 67): the recipe and a composed one", () => {
    const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/question.json"), "utf8")) as {
      components: Array<Record<string, unknown>>;
      finalActions: string[];
    };
    expect(recipe.components.find((component) => component.component === "ChoiceCards")).toMatchObject({ autoSubmit: true });
    expect(cardFrame({ spec: { components: recipe.components } as never, finalActions: recipe.finalActions })).toBe("frame");
    const spec = (components: Array<Record<string, unknown>>) => ({ components: [{ id: "root", component: "Column", children: components.map((c) => c.id) }, ...components] }) as never;
    const plans = [{ value: "a", title: "A" }, { value: "b", title: "B" }];
    const oneTap = { id: "c", component: "ChoiceCards", options: plans, action: { event: { name: "choose" } }, autoSubmit: true };
    expect(cardFrame({ spec: spec([oneTap]), finalActions: ["choose"] })).toBe("frame");
    // Its rows or its pictures still put it in the reply, as they do with a footer.
    expect(cardFrame({ spec: spec([{ ...oneTap, columns: 1 }]), finalActions: ["choose"] })).toBe("bare");
  });

  it("leaves the compare in the reply with its buttons under the table's columns (DECISIONS 67)", () => {
    const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/compare.json"), "utf8")) as {
      components: Array<Record<string, unknown>>;
      finalActions: string[];
    };
    expect(recipe.components.find((component) => component.component === "ChoiceCards")).toMatchObject({ layout: "columns" });
    expect(cardFrame({ spec: { components: recipe.components } as never, finalActions: recipe.finalActions })).toBe("bare");
  });

  it("restates the canon's input and collection lists exactly: the eager graph carries no catalogue", () => {
    expect([...FRAME_COMPONENT_LISTS.inputs].sort()).toEqual([...INPUT_COMPONENT_NAMES].sort());
    expect([...FRAME_COMPONENT_LISTS.collections].sort()).toEqual([...COLLECTION_COMPONENT_NAMES].sort());
  });

  it("reads a malformed spec as a display card", () => {
    expect(cardFrame({ spec: {} as never, finalActions: undefined as never })).toBe("bare");
  });
});
