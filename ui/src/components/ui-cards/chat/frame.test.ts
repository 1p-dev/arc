/**
 * The frame rule (DECISIONS 46, 47 and 50; the demo's v3) over the templates
 * lane's own expansions (runtime/src/ui-cards/templates/fixtures): the
 * question, a confirm, a form and an input with a submit are framed; a list,
 * a list that waits, a deck, a compare, a plan and a display card are part of
 * the reply.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COLLECTION_COMPONENT_NAMES, INPUT_COMPONENT_NAMES } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import { cardFrame, FRAME_COMPONENT_LISTS } from "./frame";

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/templates/fixtures");
type Expanded = Pick<CardRecord, "spec" | "finalActions" | "template">;
/** The stored card a fixture becomes: its expansion, under the template name the runtime records beside it. */
const expanded = (file: string): Expanded => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${file}.json`), "utf8")) as { input: { name: string; data: Record<string, unknown> }; expected: Expanded };
  return { ...fixture.expected, template: { name: fixture.input.name, version: 1, args: fixture.input.data } };
};

describe("which cards the chat frames", () => {
  it.each([
    ["a form (a FormFlow root)", "form.maximal"],
    ["the question (choice-cards)", "choice-cards.minimal"],
    ["a confirm", "confirm.minimal"],
    ["an option list, an input with a submit", "option-list.maximal"],
    ["a checklist to submit", "steps.maximal"],
  ])("frames %s", (_what, file) => {
    expect(cardFrame(expanded(file))).toBe("frame");
  });

  it.each([
    ["a list of items", "items.minimal"],
    ["a list of items that waits for a pick", "items.rows-choose-multiple"],
    ["a list of restaurants", "restaurants.to-read"],
    ["restaurants to book", "restaurants.maximal"],
    ["a list of places", "places.maximal"],
    ["places to pick from", "places.choose"],
    ["stays to book", "hotels.maximal"],
    ["stays to read", "hotels.to-read"],
    ["a list of people", "people.to-read"],
    ["results", "results.maximal"],
    ["findings", "results.findings"],
    ["flights to book", "flights.maximal"],
    ["flights to read", "flights.to-read"],
    ["a deck", "items.deck"],
    ["a compare with its pick", "compare.maximal"],
    ["a plan to approve", "schedule.maximal"],
    ["a plan review", "plan-review.maximal"],
    ["a status", "status.maximal"],
    ["a menu", "menu.maximal"],
    ["stats", "stats.maximal"],
    ["a gallery", "gallery.maximal"],
  ])("leaves %s in the reply with no frame", (_what, file) => {
    expect(cardFrame(expanded(file))).toBe("bare");
  });

  it("leaves a deck that picks unframed: the stack is the card's surface", () => {
    const deck = expanded("items.deck");
    expect(cardFrame({ ...deck, finalActions: ["choose"] })).toBe("bare");
  });

  it("frames an agent's own card by its shape: an input with a submit, a choice drawn as cards, buttons alone", () => {
    const spec = (components: Array<Record<string, unknown>>) => ({ components: [{ id: "root", component: "Column", children: components.map((c) => c.id) }, ...components] }) as never;
    expect(cardFrame({ spec: { components: [{ id: "root", component: "FormFlow", children: [] }] } as never, finalActions: [] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "f", component: "TextField" }, { id: "b", component: "Button" }]), finalActions: ["send"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards" }]), finalActions: ["choose"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "b", component: "Button" }]), finalActions: ["confirm"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards", columns: 1, action: { event: { name: "choose" } } }]), finalActions: ["choose"] })).toBe("bare");
    // Rows with no action of their own are a checklist, an input of the card's own submit: framed, template or not.
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards", columns: 1 }, { id: "b", component: "Button" }]), finalActions: ["submit"] })).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "c", component: "ChoiceCards", columns: 1 }, { id: "b", component: "Button" }]), finalActions: ["submit"], template: { name: "steps", version: 1, args: {} } } as never)).toBe("frame");
    expect(cardFrame({ spec: spec([{ id: "l", component: "List" }, { id: "b", component: "Button" }]), finalActions: ["refresh"] })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "t", component: "TextField" }]), finalActions: [] })).toBe("bare");
  });

  it("frames the question and leaves stays, a compare and a plan review in the reply, as the demo and the old templates drew them (recipes batch 2, A)", () => {
    const spec = (components: Array<Record<string, unknown>>) => ({ components: [{ id: "root", component: "Column", children: [components[0].id] }, ...components] }) as never;
    const plans = [{ value: "starter", title: "Starter", price: "£5" }, { value: "pro", title: "Pro", price: "£15" }];
    const stays = [{ value: "lindenhof", title: "The Lindenhof", image: "https://images.example.com/demo/room.png" }, { value: "isarblick", title: "Hotel Isarblick" }];
    const question = spec([{ id: "plans", component: "ChoiceCards", columns: 3, options: plans, action: { event: { name: "choose" } } }]);
    expect(cardFrame({ spec: question, finalActions: ["choose"] })).toBe("frame");
    // Stays: picture cards two-up, literal or bound to the card's data
    expect(cardFrame({ spec: spec([{ id: "stays", component: "ChoiceCards", columns: 2, options: stays, action: { event: { name: "choose" } } }]), finalActions: ["choose"] })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "stays", component: "ChoiceCards", columns: 2, options: { path: "/stays" }, action: { event: { name: "choose" } } }]), finalActions: ["choose"], data: { stays } })).toBe("bare");
    expect(cardFrame({ spec: spec([{ id: "plans", component: "ChoiceCards", columns: 2, options: { path: "/plans" } }]), finalActions: ["choose"], data: { plans } })).toBe("frame");
    // Stays drawn through a row template child whose picture is in the template (the stays recipe, batch 3)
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

  it("restates the canon's input and collection lists exactly: the eager graph carries no catalogue", () => {
    expect([...FRAME_COMPONENT_LISTS.inputs].sort()).toEqual([...INPUT_COMPONENT_NAMES].sort());
    expect([...FRAME_COMPONENT_LISTS.collections].sort()).toEqual([...COLLECTION_COMPONENT_NAMES].sort());
  });

  it("reads a malformed spec as a display card", () => {
    expect(cardFrame({ spec: {} as never, finalActions: undefined as never })).toBe("bare");
  });
});
