import { describe, expect, it } from "vitest";
import type { CardSpec } from "../host/cardRecord";
import { declaredContext } from "./pressContext";

const SPEC: CardSpec = {
  components: [
    { id: "root", component: "Column", children: { componentId: "row", path: "/products" } },
    { id: "pick", component: "Button", label: "Shortlist", action: { event: { name: "shortlist", context: { product: { path: "name" }, tags: { path: "tags" }, list: "kettles" } } } },
    { id: "deck", component: "CardStack", value: { path: "/marks" }, action: { event: { name: "choose" } } },
    { id: "form", component: "FormFlow", action: { event: { name: "submit", context: { form: "signup" } } } },
  ],
};

describe("the context a press carries to the agent (live check 2026-10-12, fault 2)", () => {
  it("keeps the keys the card declared on that action, as the surface resolved them", () => {
    expect(declaredContext(SPEC, "shortlist", { product: "Smeg", tags: ["steel", "1.7 l"], list: "kettles" })).toEqual({ product: "Smeg", tags: ["steel", "1.7 l"], list: "kettles" });
  });

  it("leaves out what a component adds itself, a key of another action, and a record", () => {
    // A deck's choice and a form's answers travel as the press's values; skipped likewise.
    expect(declaredContext(SPEC, "choose", { value: "card-2" })).toBeUndefined();
    expect(declaredContext(SPEC, "submit", { form: "signup", values: { name: "Ada" }, skipped: true })).toEqual({ form: "signup" });
    expect(declaredContext(SPEC, "shortlist", { form: "signup", product: { name: "Smeg" } })).toBeUndefined();
    expect(declaredContext(SPEC, "shortlist", undefined)).toBeUndefined();
    expect(declaredContext(SPEC, "shortlist", { product: Number.NaN, tags: [{}] })).toBeUndefined();
  });
});
