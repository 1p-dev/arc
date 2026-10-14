// The engine's catalogue is the canon's catalogue: every component and every
// prop in `COMPONENTS` is in the schema the engine generates, each kind is
// bound the way the canon means it, and a view can only be registered under a
// catalogue name. The kinds are asserted against the canon's own record, so a
// prop the canon adds (the field-props series) is covered the day it lands.
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { COMPONENTS, COMPONENT_NAMES, ICONS } from "./canon";
import { Engine, describeSchema, refFields } from "./engine";
import { VIEWS, VIEW_COMPONENTS, buildViews } from "./registry";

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

describe("the engine catalogue is the canon's catalogue", () => {
  const engine = new Engine({ catalogueId: "player-one-chat", views: VIEWS, onAction: () => {} });
  const generated = engine.catalogue.catalogSchema.components as Record<string, unknown>;

  it("reads a real catalogue: thirty components, several props each", () => {
    expect(COMPONENT_NAMES.length).toBeGreaterThanOrEqual(30);
    expect(Object.keys(COMPONENTS.Button.props).length).toBeGreaterThan(5);
  });

  it("writes every canon component, with every one of its props, into the generated engine schema", () => {
    expect(Object.keys(generated).sort()).toEqual([...COMPONENT_NAMES].sort());
    for (const [name, spec] of Object.entries(COMPONENTS)) {
      const names = propertyNames(generated[name]);
      for (const propName of Object.keys(spec.props)) {
        expect(names, `${name}.${propName} is missing from the generated schema`).toContain(propName);
      }
    }
  });

  it("binds each kind the way the canon means it: bindable values and bindings dynamic, literal-only static, actions, references", () => {
    const seen = { dynamic: 0, static: 0, boundEnum: 0, action: 0, single: 0, list: 0 };
    for (const view of VIEWS) {
      const spec = COMPONENTS[view.name as keyof typeof COMPONENTS];
      const behaviour = describeSchema(view.schema);
      expect(behaviour.type).toBe("OBJECT");
      const shape = behaviour.type === "OBJECT" ? behaviour.shape : {};
      const refs = refFields(view.schema);
      for (const [propName, p] of Object.entries(spec.props)) {
        const label = `${view.name}.${propName} (${p.kind}${p.bindable ? ", bindable" : ""})`;
        const type = shape[propName]?.type;
        switch (p.kind) {
          case "string":
          case "number":
          case "boolean":
          case "object":
            if (p.bindable) {
              expect(type, label).toBe("DYNAMIC");
              seen.dynamic += 1;
            } else {
              expect(type, label).not.toBe("DYNAMIC");
              seen.static += 1;
            }
            break;
          case "enum":
            // A bindable enum (Badge.tone) resolves through the engine; a literal-only one is static. Both keep their list for the draw-time check.
            expect(type, label).toBe(p.bindable ? "DYNAMIC" : "STATIC");
            expect(view.enums.get(propName), label).toEqual(p.enum);
            if (p.bindable) seen.boundEnum += 1;
            else seen.static += 1;
            break;
          case "binding":
            expect(type, label).toBe("DYNAMIC");
            seen.dynamic += 1;
            break;
          case "action":
            expect(type, label).toBe("ACTION");
            expect(view.actions.has(propName), label).toBe(true);
            seen.action += 1;
            break;
          case "child":
            expect(refs.get(propName), label).toEqual({ kind: "single" });
            expect(view.refs.get(propName), label).toBe("single");
            seen.single += 1;
            break;
          case "children":
            expect(type, label).toBe("STRUCTURAL");
            expect(refs.get(propName), label).toEqual({ kind: "list" });
            expect(view.refs.get(propName), label).toBe("list");
            seen.list += 1;
            break;
          case "checks":
            expect(type, label).not.toBe("DYNAMIC");
            break;
        }
      }
    }
    // Every branch above ran against the real catalogue.
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(0);
  });

  it("admits a binding or a literal in the list for a bindable enum, and refuses a literal outside it", () => {
    const badge = VIEWS.find((view) => view.name === "Badge")!;
    const tone = COMPONENTS.Badge.props.tone;
    expect(tone.kind).toBe("enum");
    expect(tone.bindable).toBe(true);
    const shape = (badge.schema as z.ZodObject<Record<string, z.ZodTypeAny>>).shape;
    expect(shape.tone.safeParse({ path: "/status/tone" }).success).toBe(true);
    expect(shape.tone.safeParse(tone.enum![0]).success).toBe(true);
    expect(shape.tone.safeParse("loud").success).toBe(false);
    // Control: a literal-only enum still refuses a binding.
    const text = VIEWS.find((view) => view.name === "Text")!;
    const variant = (text.schema as z.ZodObject<Record<string, z.ZodTypeAny>>).shape.variant;
    expect(COMPONENTS.Text.props.variant.bindable).not.toBe(true);
    expect(variant.safeParse({ path: "/v" }).success).toBe(false);
    expect(variant.safeParse("h3").success).toBe(true);
  });

  it("holds the icon props to the canon's icon list and the URL props to its checks", () => {
    const byName = new Map(VIEWS.map((view) => [view.name, view]));
    expect(byName.get("Icon")?.enums.get("name")).toBe(ICONS);
    expect(byName.get("Button")?.enums.get("icon")).toBe(ICONS);
    expect(byName.get("Link")?.urls.get("href")).toBe("link");
    expect(byName.get("Image")?.urls.get("url")).toBe("media");
    expect(byName.get("AudioPlayer")?.urls.get("url")).toBe("media");
  });

  it("gives every merged view a catalogue entry, and refuses a view under a name the canon lacks", () => {
    for (const name of Object.keys(VIEW_COMPONENTS)) expect(COMPONENT_NAMES, name).toContain(name);
    const drawn = VIEWS.filter((view) => view.view).map((view) => view.name).sort();
    expect(drawn).toEqual(Object.keys(VIEW_COMPONENTS).sort());
    expect(() => buildViews(COMPONENTS, { Nope: VIEW_COMPONENTS.Text })).toThrow(/no catalogue entry/);
  });
});
