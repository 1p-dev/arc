// Gate 5: `Catalog.fromSchema` keeps every prop of a component definition. A
// sample component with string, number, boolean, enum, binding, child, children
// and action props goes through the engine's generated catalogue schema and back;
// each prop must come back with the same name, accept the same values, and be
// treated the same way by the binder and the child-reference map. The same
// assertions run on the source schema first, so the round trip is compared
// against the source and not against itself.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { A2UI_VERSION, Engine, describeSchema, loadCatalogue, prop, refFields } from "./engine";

const Sample = {
  name: "Sample",
  schema: z
    .object({
      text: prop.string("a string"),
      count: prop.number("a number"),
      on: prop.boolean("a boolean"),
      tone: prop.oneOf(["calm", "warn"], "an enum"),
      source: prop.binding("a binding"),
      child: prop.child("a child"),
      children: prop.children("children"),
      action: prop.action("an action"),
    })
    .strict(),
  view: null,
};
const PROPS = ["text", "count", "on", "tone", "source", "child", "children", "action"];

const literal = {
  text: "hello",
  count: 3,
  on: true,
  tone: "calm",
  source: { path: "/options" },
  child: "label",
  children: ["a", "b"],
  action: { event: { name: "go", context: { id: "x" } } },
};
const bound = {
  text: { path: "/t" },
  count: { path: "/n" },
  on: { path: "/b" },
  tone: "warn",
  source: { call: "pick", args: {} },
  child: "label",
  children: { componentId: "row", path: "/items" },
  action: { event: { name: "go" } },
};

/** Property names declared for a component in the generated catalogue JSON, across its allOf parts. */
function propertyNames(componentSchema: unknown): string[] {
  const names = new Set<string>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj.properties && typeof obj.properties === "object") for (const k of Object.keys(obj.properties)) names.add(k);
    for (const part of (obj.allOf as unknown[]) ?? []) visit(part);
  };
  visit(componentSchema);
  return [...names];
}

function expectEveryProp(schema: z.ZodTypeAny, after: "source" | "round trip") {
  expect(schema.safeParse(literal).success).toBe(true);
  expect(schema.safeParse(bound).success).toBe(true);
  // Each kind still refuses what it refused before, with one widening the engine
  // imposes: a binding-only prop has no standard def of its own, so it is written
  // as `DynamicValue` and comes back admitting literals. The canon refuses those.
  expect(schema.safeParse({ ...literal, tone: "loud" }).success).toBe(false);
  expect(schema.safeParse({ ...literal, source: "a literal" }).success).toBe(after === "round trip");
  expect(schema.safeParse({ ...literal, count: "3" }).success).toBe(false);
  expect(schema.safeParse({ ...literal, action: { name: "bare" } }).success).toBe(false);
  expect(schema.safeParse({ ...literal, unknown: 1 }).success).toBe(false);

  const behaviour = describeSchema(schema);
  expect(behaviour.type).toBe("OBJECT");
  const shape = behaviour.type === "OBJECT" ? behaviour.shape : {};
  expect(Object.keys(shape).sort()).toEqual([...PROPS].sort());
  expect(shape.text).toEqual({ type: "DYNAMIC" });
  expect(shape.count).toEqual({ type: "DYNAMIC" });
  expect(shape.on).toEqual({ type: "DYNAMIC" });
  expect(shape.source).toEqual({ type: "DYNAMIC" });
  expect(shape.tone).toEqual({ type: "STATIC" });
  expect(shape.action).toEqual({ type: "ACTION" });
  expect(shape.children).toEqual({ type: "STRUCTURAL" });

  const refs = refFields(schema);
  expect(refs.get("child")).toEqual({ kind: "single" });
  expect(refs.get("children")).toEqual({ kind: "list" });
  expect(refs.has("text")).toBe(false);
}

describe("gate 5: the catalogue survives its own schema", () => {
  const engine = new Engine({ catalogueId: "player-one-chat", views: [Sample], onAction: () => {} });
  const schema = engine.catalogue.catalogSchema;
  const components = schema.components as Record<string, unknown>;

  it("control: the source schema behaves as the assertions expect", () => {
    expectEveryProp(Sample.schema, "source");
  });

  it("writes every prop into the generated catalogue schema", () => {
    expect(Object.keys(components)).toEqual(["Sample"]);
    expect(propertyNames(components.Sample)).toEqual(expect.arrayContaining(PROPS));
    const text = JSON.stringify(components.Sample);
    for (const name of ["DynamicString", "DynamicNumber", "DynamicBoolean", "DynamicValue", "ComponentId", "ChildList", "Action"]) {
      expect(text).toContain(`#/$defs/${name}`);
    }
  });

  it("rebuilds the same catalogue from that schema, with every prop intact", () => {
    const loaded = loadCatalogue(schema);
    expect(loaded.id).toBe("player-one-chat");
    expect(String(loaded.protocolVersion)).toBe(A2UI_VERSION);
    expect([...loaded.components.keys()]).toEqual(["Sample"]);
    const api = loaded.components.get("Sample");
    expect(api).toBeDefined();
    expectEveryProp(api!.schema, "round trip");
    expect(loaded.componentRefMap.Sample).toMatchObject({ singleRefs: new Set(["child"]), listRefs: new Set(["children"]) });
  });
});
