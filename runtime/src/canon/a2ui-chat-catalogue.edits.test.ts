import { describe, expect, it } from "vitest";
import {
  COMPONENTS,
  DONE_LABEL_MAX_CHARS,
  readEditableFieldPaths,
  sameFieldValue,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

/**
 * A card's edits (private-repo task card-edits-reach-the-agent): which fields a person edits in place
 * (`readEditableFieldPaths`, what the browser saves and the agent reads), when a field holds what it held
 * (`sameFieldValue`), and a button's `changedLabel`, which it reads as once one has changed.
 */

type Component = Record<string, unknown>;

const EMAIL: Component[] = [
  { id: "root", component: "Column", children: ["heading", "to", "secret", "body", "files", "items", "revise"] },
  { id: "heading", component: "Text", text: { path: "/title" } },
  { id: "to", component: "TextField", label: "To", value: { path: "/to" } },
  { id: "secret", component: "VaultField", label: "Key", value: { path: "/__vault/api_key" } },
  { id: "body", component: "TextField", label: "Message", variant: "longText", value: { path: "/body" } },
  {
    id: "files",
    component: "ChoicePicker",
    label: "Attachments",
    displayStyle: "files",
    variant: "multipleSelection",
    options: { path: "/attachments/offered" },
    value: { path: "/attachments/kept" },
  },
  { id: "items", component: "List", children: { componentId: "row", path: "/rows" } },
  { id: "row", component: "TextField", label: "Item", value: { path: "name" } },
  { id: "revise", component: "Button", label: "Ask for changes", action: { event: { name: "revise" } } },
];

describe("a card's editable fields", () => {
  it("are the absolute values its inputs bind, in card order, each once: never a vault field, a display or an item's relative path", () => {
    expect(readEditableFieldPaths(EMAIL)).toEqual(["/to", "/body", "/attachments/kept"]);
    const twice = [...EMAIL, { id: "to-again", component: "TextField", label: "To", value: { path: "/to" } }];
    expect(readEditableFieldPaths(twice)).toEqual(["/to", "/body", "/attachments/kept"]);
    expect(
      readEditableFieldPaths([{ id: "pick", component: "ChoiceCards", options: [], value: { path: "/pick" } }]),
    ).toEqual(["/pick"]);
    expect(readEditableFieldPaths(null)).toEqual([]);
  });
});

describe("a field holding what it held", () => {
  it("is equal values, or two empties: nothing, an empty text and an empty list", () => {
    expect(sameFieldValue("Hi", "Hi")).toBe(true);
    expect(sameFieldValue("Hi", "Hi!")).toBe(false);
    for (const empty of [undefined, null, "", []]) {
      expect(sameFieldValue(empty, "")).toBe(true);
      expect(sameFieldValue(empty, undefined)).toBe(true);
    }
    expect(sameFieldValue("", "x")).toBe(false);
    expect(sameFieldValue(0, "")).toBe(false);
  });

  it("compares lists in order and records by their keys", () => {
    expect(sameFieldValue(["a", "b"], ["a", "b"])).toBe(true);
    expect(sameFieldValue(["a", "b"], ["b", "a"])).toBe(false);
    expect(sameFieldValue({ a: "1", b: "2" }, { b: "2", a: "1" })).toBe(true);
    expect(sameFieldValue({ a: "1" }, { a: "1", b: "2" })).toBe(false);
    expect(sameFieldValue(["a"], { 0: "a" })).toBe(false);
  });
});

describe("a button's changedLabel", () => {
  const card = (button: Component, fields = true) => ({
    components: [
      { id: "root", component: "Column", children: fields ? ["to", "revise"] : ["revise"] },
      ...(fields ? [{ id: "to", component: "TextField", label: "To", value: { path: "/to" } }] : []),
      { id: "revise", component: "Button", label: "Ask for changes", action: { event: { name: "revise" } }, ...button },
    ],
  });
  const at = (input: { components: Component[] }) =>
    `/components/${input.components.findIndex((c) => c.id === "revise")}/changedLabel`;

  it("is a literal word or two, stored on the button", () => {
    expect(COMPONENTS.Button.props.changedLabel).toMatchObject({ kind: "string", max: DONE_LABEL_MAX_CHARS });
    expect(COMPONENTS.Button.props.changedLabel?.bindable).toBeUndefined();
    const result = validateCardStructure(card({ changedLabel: "Review changes" }));
    expect(result.ok ? result.card.components.find((c) => c.id === "revise") : result.errors).toMatchObject({
      changedLabel: "Review changes",
    });
  });

  it("refuses one bound, too long, empty or on two lines", () => {
    for (const changedLabel of [{ path: "/word" }, "x".repeat(DONE_LABEL_MAX_CHARS + 1), " ", "Review\nchanges"]) {
      const input = card({ changedLabel });
      const result = validateCardStructure(input);
      expect(result.ok, JSON.stringify(changedLabel)).toBe(false);
      expect(result.ok ? [] : result.errors.map((error) => error.path)).toContain(at(input));
    }
  });

  it("refuses one on a card with no field the person can change, where it would never be drawn", () => {
    const input = card({ changedLabel: "Review changes" }, false);
    const result = validateCardStructure(input);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.objectContaining({ path: at(input), message: expect.stringContaining("has none") }),
    ]);
  });
});
