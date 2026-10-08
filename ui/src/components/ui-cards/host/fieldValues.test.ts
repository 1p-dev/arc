// The values a press carries, keyed as the door's acceptor keys them
// (runtime/src/ui-cards/spec-fields.ts): the bound absolute path without its
// slash, from `value`-like props only, never a template child, a bound option
// list, a display binding or a vault capture.
import { describe, expect, it } from "vitest";
import { collectFieldValues, declaredFieldPaths } from "./fieldValues";

const spec = {
  components: [
    { id: "root", component: "Column", children: ["title", "choices", "name", "items", "secret"] },
    { id: "title", component: "Text", text: { path: "/title" } },
    { id: "choices", component: "ChoiceCards", options: { path: "/options" }, value: { path: "/selection" }, action: { event: { name: "choose" } } },
    { id: "name", component: "TextField", label: "Name", value: { path: "/answers/name" } },
    { id: "items", component: "Column", children: { componentId: "item", path: "/rows" } },
    { id: "item", component: "Text", text: { path: "label" } },
    { id: "secret", component: "VaultField", label: "Key", value: { path: "/__vault/deploy_key" } },
    { id: "literal", component: "TextField", label: "Fixed", value: "fixed" },
  ],
};

describe("the fields a press carries", () => {
  it("keys each value-bound absolute path without its slash, and nothing else", () => {
    expect([...declaredFieldPaths(spec)]).toEqual([
      ["selection", "/selection"],
      ["answers/name", "/answers/name"],
    ]);
  });

  it("reads the declared fields from the data model and leaves out what has no value", () => {
    const model: Record<string, unknown> = { "/selection": ["opt-0", "opt-2"], "/answers/name": "Ada", "/title": "ignored", "/__vault/deploy_key": "never" };
    expect(collectFieldValues(spec, (path) => model[path])).toEqual({ selection: ["opt-0", "opt-2"], "answers/name": "Ada" });
    expect(collectFieldValues(spec, () => undefined)).toEqual({});
    expect(collectFieldValues(spec, (path) => (path === "/selection" ? null : "x"))).toEqual({ "answers/name": "x" });
  });
});
