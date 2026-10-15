import { describe, expect, it } from "vitest";
import { collectDeclaredActions, collectDeclaredFields, readDataPath } from "./spec-fields.js";
import type { CardSpec } from "./types.js";

const spec: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["q", "plan", "seats", "secret", "go", "cancel", "rows"] },
    { id: "q", component: "Text", text: { path: "/question" } },
    {
      id: "plan",
      component: "ChoicePicker",
      value: { path: "/plan" },
      options: [
        { value: "free", label: "Free" },
        { value: "pro", label: "Pro" },
      ],
    },
    { id: "seats", component: "Slider", value: { path: "/seats" }, min: 1, max: 10 },
    { id: "secret", component: "VaultField", value: { path: "/__vault/stripe_key" }, label: "Key" },
    { id: "go", component: "Button", label: "Go", action: { event: { name: "choose", context: { from: "go" } } } },
    { id: "cancel", component: "Button", label: "Cancel", action: { event: { name: "cancel" } } },
    { id: "tags", component: "ChoicePicker", value: { path: "/tags" }, multiple: true, items: { path: "/tagOptions" } },
    // A template child binds a list, not a field.
    { id: "rows", component: "List", children: { componentId: "row", path: "/rows" } },
  ],
};

describe("collectDeclaredFields", () => {
  it("lists every bound data path except the vault and template lists, with options where the component lists them", () => {
    const fields = collectDeclaredFields(spec, { tagOptions: ["a", "b"] });
    expect([...fields.keys()].toSorted()).toEqual(["plan", "question", "seats", "tags"]);
    expect(fields.get("plan")).toEqual({ key: "plan", options: ["free", "pro"] });
    expect(fields.get("tags")).toEqual({ key: "tags", options: ["a", "b"] });
    expect(fields.get("seats")).toEqual({ key: "seats" });
    expect(fields.get("question")).toEqual({ key: "question" });
  });

  it("gives a display binding no options even when it shares a path with a chooser", () => {
    const shared: CardSpec = {
      components: [
        { id: "a", component: "Text", text: { path: "/plan" } },
        { id: "b", component: "ChoicePicker", value: { path: "/plan" }, options: ["x"] },
      ],
    };
    expect(collectDeclaredFields(shared, {}).get("plan")).toEqual({ key: "plan", options: ["x"] });
  });
});

describe("the quiz skill's cards (DECISIONS 88)", () => {
  it("never lists a question's reveal as a field: it is the agent's answer key, not something a press writes", () => {
    const question: CardSpec = {
      components: [
        {
          id: "root",
          component: "ChoiceCards",
          options: { path: "/options" },
          value: { path: "/pick" },
          reveal: { path: "/reveal" },
          action: { event: { name: "answer" } },
        },
      ],
    };
    const fields = collectDeclaredFields(question, {
      options: [{ value: "kotor" }, { value: "valletta" }],
      reveal: { answer: "valletta" },
    });
    expect([...fields.keys()]).toEqual(["pick"]);
    expect(fields.get("pick")).toEqual({ key: "pick", options: ["kotor", "valletta"] });
  });

  it("gives a deck that turns over and is marked its cards' values as the keys its marks may carry", () => {
    const deck = (props: Record<string, unknown>): CardSpec => ({
      components: [
        {
          id: "root",
          component: "CardStack",
          children: { componentId: "front", path: "/cards" },
          back: { componentId: "back", path: "/cards" },
          value: { path: "/marks" },
          ...props,
        },
        { id: "front", component: "Text", text: { path: "front" } },
        { id: "back", component: "Text", text: { path: "back" } },
      ],
    });
    const cards = [{ value: "manzana" }, { id: "pan" }, { value: "", id: "queso" }];
    expect(collectDeclaredFields(deck({}), { cards }).get("marks")).toEqual({
      key: "marks",
      options: ["manzana", "pan", "queso"],
      marks: true,
    });
    // A deck that picks one keeps its value a plain field; one with no back takes no marks.
    expect(collectDeclaredFields(deck({ back: undefined }), { cards }).get("marks")).toEqual({ key: "marks" });
  });
});

describe("collectDeclaredActions", () => {
  it("finds every action name under an action prop, nested or not", () => {
    expect([...collectDeclaredActions(spec)].toSorted()).toEqual(["cancel", "choose"]);
  });

  it("finds an action inside a list of items, in either spelling", () => {
    const listed: CardSpec = {
      components: [
        { id: "l", component: "List", items: [{ action: { event: { name: "open" } } }, { action: { name: "more" } }] },
      ],
    };
    expect([...collectDeclaredActions(listed)].toSorted()).toEqual(["more", "open"]);
  });
});

describe("readDataPath", () => {
  it("walks a JSON pointer into nested objects and arrays", () => {
    expect(readDataPath({ a: { b: [10, 20] } }, "/a/b/1")).toBe(20);
    expect(readDataPath({ a: 1 }, "/a/b")).toBeUndefined();
    expect(readDataPath({ a: 1 }, "/")).toEqual({ a: 1 });
  });
});
