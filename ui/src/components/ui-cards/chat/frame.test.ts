/**
 * The frame rule (DECISIONS 46, 47 and 50; the demo's v3) over the cards
 * shown before recipes, as the store keeps them (runtime/src/ui-cards/recipes/
 * fixtures, each under the recipe name the migration kept): the question, a
 * confirm, a form and an input with a submit are framed; a list, a list that
 * waits, a deck, a compare, a plan and a display card are part of the reply.
 * The deck is a card stored from the fanned-cards recipe before it was retired
 * (DECISIONS 84, runtime/src/ui-cards/fixtures/retired-fanned-cards.json).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COLLECTION_COMPONENT_NAMES, INPUT_COMPONENT_NAMES } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import { cardFrame, FRAME_COMPONENT_LISTS } from "./frame";

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/fixtures");
/** The runtime's one table of the recipes' old names (DECISIONS 75), which the store and the migration read the stored names by. */
const RENAMES = (JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/src/ui-cards/recipes/renames.json"), "utf8")) as { renames: Record<string, string> }).renames;
type Migrated = Pick<CardRecord, "spec" | "finalActions" | "recipe">;
/** A card the last build with the fanned-cards recipe stored, as the store reads it back: the recipe retired, its name a label. */
const RETIRED_FAN = (JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/src/ui-cards/fixtures/retired-fanned-cards.json"), "utf8")) as { record: CardRecord }).record;
/**
 * The stored card a fixture is: its frozen components, under the name it was shown by, which the migration kept as its
 * recipe and the store sends as the name that recipe has now.
 */
const migrated = (file: string): Migrated => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${file}.json`), "utf8")) as { input: { name: string }; expected: Migrated };
  return { ...fixture.expected, recipe: { name: Object.hasOwn(RENAMES, fixture.input.name) ? RENAMES[fixture.input.name] : fixture.input.name } };
};

describe("which cards the chat frames", () => {
  it.each([
    ["a form (a FormFlow root)", "fields.maximal"],
    ["the question (choice-cards)", "one-tap.minimal"],
    ["a confirm", "yes-or-no.minimal"],
    ["an option list, an input with a submit", "pick-one.maximal"],
    ["a checklist to submit", "checklist.maximal"],
  ])("frames %s", (_what, file) => {
    expect(cardFrame(migrated(file))).toBe("frame");
  });

  it.each([
    ["a list of items", "linked-rows.items-minimal"],
    ["a list of items that waits for a pick", "linked-rows.items-rows-choose-multiple"],
    ["a list of restaurants", "rows-that-open.restaurants-to-read"],
    ["restaurants to book", "rows-that-open.restaurants-maximal"],
    ["a list of places", "rows-that-open.maximal"],
    ["places to pick from", "rows-that-open.choose"],
    ["stays to book", "picture-tiles.maximal"],
    ["stays to read", "picture-tiles.to-read"],
    ["a list of people", "linked-rows.people-to-read"],
    ["results", "linked-rows.maximal"],
    ["findings", "linked-rows.findings"],
    ["flights to book", "route-rows.maximal"],
    ["flights to read", "route-rows.to-read"],
    ["a compare with its pick", "spec-table.maximal"],
    ["a plan to approve", "time-slots.maximal"],
    ["a plan review", "plan-to-approve.maximal"],
    ["a status", "progress.maximal"],
    ["a menu", "sections.maximal"],
    ["stats", "figures.maximal"],
    ["a gallery", "pictures.maximal"],
  ])("leaves %s in the reply with no frame", (_what, file) => {
    expect(cardFrame(migrated(file))).toBe("bare");
  });

  it("leaves a deck in the reply with no frame, stored under the retired recipe's name or its old one, or picking: the stack is the card's surface", () => {
    // The recipe is retired (DECISIONS 84); the card keeps its spec and the name it was shown under, which frames nothing.
    expect(RETIRED_FAN.recipe).toEqual({ name: "fanned-cards", filled: true });
    expect(RETIRED_FAN.spec.components.some((component) => component.component === "CardStack")).toBe(true);
    expect(cardFrame(RETIRED_FAN)).toBe("bare");
    expect(cardFrame({ ...RETIRED_FAN, recipe: { name: "deck" } })).toBe("bare");
    expect(cardFrame({ ...RETIRED_FAN, recipe: undefined })).toBe("bare");
    expect(cardFrame({ ...RETIRED_FAN, finalActions: ["choose"] })).toBe("bare");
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
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards", columns: 1 }, { id: "b", component: "Button" }]), finalActions: ["submit"], recipe: { name: "checklist" } })).toBe("frame");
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
    // The confirm and the form by the names the runtime's rename table gives them (DECISIONS 75): a copy pinned here.
    expect([RENAMES.confirm, RENAMES.form]).toEqual(["yes-or-no", "fields"]);
    for (const name of ["choice-cards", RENAMES.confirm, RENAMES.form]) expect(cardFrame({ spec: pictured, finalActions: ["choose"], recipe: { name } }), name).toBe("frame");
    // An old name is never sent: the store reads it as the new one, so it frames only by its shape.
    for (const name of ["confirm", "form"]) expect(cardFrame({ spec: pictured, finalActions: ["choose"], recipe: { name } }), name).toBe("bare");
    // A question by its shape: framed when composed, part of the reply when it was a list shown before recipes.
    const question = spec([{ id: "c", component: "ChoiceCards", columns: 3, options: [{ value: "a", title: "A" }], action: { event: { name: "choose" } } }]);
    expect(cardFrame({ spec: question, finalActions: ["choose"] })).toBe("frame");
    expect(cardFrame({ spec: question, finalActions: ["choose"], recipe: { name: "rows-that-open" } })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "t", component: "TextField" }, { id: "b", component: "Button" }]), finalActions: ["send"], recipe: { name: "rows-that-open" } })).toBe("frame");
  });

  it("frames a one-tap question as the question it is, its footer gone (DECISIONS 67): the recipe and a composed one", () => {
    const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/one-tap.json"), "utf8")) as {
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

  it("frames a quiz's question as the question it is (DECISIONS 88): the recipe's rows, a picture over them, or picture options", () => {
    const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/pick-and-reveal.json"), "utf8")) as {
      components: Array<Record<string, unknown>>;
      data: Record<string, unknown>;
      finalActions: string[];
    };
    const choice = recipe.components.find((component) => component.component === "ChoiceCards");
    expect(choice).toMatchObject({ columns: 1, reveal: { path: "/reveal" } });
    expect(cardFrame({ spec: { components: recipe.components } as never, finalActions: recipe.finalActions, data: recipe.data })).toBe("frame");
    const pictured = recipe.components.map((component) => (component === choice ? { ...component, columns: 2 } : component));
    const options = [{ value: "a", title: "A", image: "https://example.org/a.jpg" }];
    expect(cardFrame({ spec: { components: pictured } as never, finalActions: recipe.finalActions, data: { ...recipe.data, options } })).toBe("frame");
    // Control: the same rows with no reveal are a list that waits for a pick, part of the reply.
    const rows = recipe.components.map((component) => (component === choice ? { ...component, reveal: undefined } : component));
    expect(cardFrame({ spec: { components: rows } as never, finalActions: recipe.finalActions, data: recipe.data })).toBe("bare");
  });

  it("leaves the compare in the reply with its buttons under the table's columns (DECISIONS 67)", () => {
    const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/spec-table.json"), "utf8")) as {
      components: Array<Record<string, unknown>>;
      finalActions: string[];
    };
    expect(recipe.components.find((component) => component.component === "ChoiceCards")).toMatchObject({ layout: "columns" });
    expect(cardFrame({ spec: { components: recipe.components } as never, finalActions: recipe.finalActions })).toBe("bare");
  });

  it("leaves a Table in the reply (DECISIONS 86): shown alone, with a pick under it, or with buttons to act on it", () => {
    const spec = (components: Array<Record<string, unknown>>) => ({ components: [{ id: "root", component: "Column", children: components.map((c) => c.id) }, ...components] }) as never;
    const table = { id: "t", component: "Table", columns: [{ label: "Team", key: "team" }], rows: [{ team: "Arsenal" }] };
    const plans = [{ value: "a", title: "A" }, { value: "b", title: "B" }];
    expect(cardFrame({ spec: spec([table]), finalActions: [] })).toBe("bare");
    // A pick under the table is the pick under a display, as the compare's is, not the question.
    const pick = { id: "c", component: "ChoiceCards", options: plans, action: { event: { name: "choose" } } };
    expect(cardFrame({ spec: spec([table, pick]), finalActions: ["choose"] })).toBe("bare");
    expect(cardFrame({ spec: spec([pick]), finalActions: ["choose"] })).toBe("frame");
    const confirm = { id: "b", component: "Button", child: "bl", action: { event: { name: "approve" } } };
    expect(cardFrame({ spec: spec([table, confirm]), finalActions: ["approve"] })).toBe("bare");
    expect(cardFrame({ spec: spec([confirm]), finalActions: ["approve"] })).toBe("frame");
  });

  it("leaves the Table's and the Chart's recipes in the reply, as the displays they are (lane cards-table-recipes)", () => {
    for (const name of ["table-rows", "bar-chart", "line-chart"]) {
      const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../../../runtime/assets/ui-cards/recipes/${name}.json`), "utf8")) as {
        components: Array<Record<string, unknown>>;
        data: Record<string, unknown>;
        finalActions?: string[];
      };
      expect(recipe.finalActions, name).toBeUndefined();
      expect(cardFrame({ spec: { components: recipe.components } as never, finalActions: [], data: recipe.data }), name).toBe("bare");
      // Filled, the record names its recipe: none of the three is one the chat frames by name.
      expect(cardFrame({ spec: { components: recipe.components } as never, finalActions: [], data: recipe.data, recipe: { name } }), name).toBe("bare");
    }
  });

  it("restates the canon's input and collection lists exactly: the eager graph carries no catalogue", () => {
    expect([...FRAME_COMPONENT_LISTS.inputs].sort()).toEqual([...INPUT_COMPONENT_NAMES].sort());
    expect([...FRAME_COMPONENT_LISTS.collections].sort()).toEqual([...COLLECTION_COMPONENT_NAMES].sort());
  });

  it("reads a malformed spec as a display card", () => {
    expect(cardFrame({ spec: {} as never, finalActions: undefined as never })).toBe("bare");
  });
});
