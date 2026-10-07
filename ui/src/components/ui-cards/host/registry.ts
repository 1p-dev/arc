/**
 * The merged view registry: the catalogue's prop kinds (BUILD.md S1) joined
 * to the React components (S8) into the entries the engine draws with.
 *
 * The engine needs, per component, which props are dynamic (resolve `{ path }`
 * bindings), which carry an action, which refer to other components and how.
 * That is the canon's `COMPONENTS` record (`runtime/src/canon/a2ui-chat-catalogue.mjs`,
 * `{ props: Record<name, PropSpec>, children }`), and the table below is its shape
 * for the five placeholders only. Until the canon lane merges there is nothing
 * to import; at merge the coordinator points `CATALOGUE` at the canon (one owner
 * per fact: a relative import of the zero-dependency module, or a UI copy pinned
 * by a parity test) and the components lanes' registries at `COMPONENTS`.
 */
import type { FC } from "react";
import { z } from "zod";
import type { ComponentProps } from "../components/contract";
import Button from "../components/Button";
import Column from "../components/Column";
import Row from "../components/Row";
import Text from "../components/Text";
import TextField from "../components/TextField";
import type { View } from "./binding";
import { prop } from "./engine";

export type PropKind = "string" | "number" | "boolean" | "enum" | "binding" | "child" | "children" | "action" | "checks" | "object";
export type PropSpec = { kind: PropKind; required?: boolean; enum?: string[]; max?: number; bindable?: boolean };
export type CatalogueComponent = { props: Record<string, PropSpec>; children: "none" | "single" | "list" };
export type Catalogue = Record<string, CatalogueComponent>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyComponent = FC<ComponentProps<any>>;

/** The five placeholders' entries, in the canon's shape. Replaced by the canon's `COMPONENTS` at merge. */
export const PLACEHOLDER_CATALOGUE: Catalogue = {
  Text: {
    props: { text: { kind: "string", required: true, max: 4000 }, usageHint: { kind: "string", bindable: false } },
    children: "none",
  },
  Column: {
    props: {
      children: { kind: "children", required: true },
      alignment: { kind: "string", bindable: false },
      distribution: { kind: "string", bindable: false },
    },
    children: "list",
  },
  Row: {
    props: {
      children: { kind: "children", required: true },
      alignment: { kind: "string", bindable: false },
      distribution: { kind: "string", bindable: false },
    },
    children: "list",
  },
  Button: {
    props: {
      label: { kind: "string", max: 80 },
      variant: { kind: "string", bindable: false },
      action: { kind: "action", required: true },
      child: { kind: "child" },
    },
    children: "single",
  },
  TextField: {
    props: {
      label: { kind: "string", required: true, max: 80 },
      value: { kind: "string" },
      placeholder: { kind: "string" },
      description: { kind: "string" },
      required: { kind: "boolean", bindable: false },
      textFieldType: { kind: "string", bindable: false },
    },
    children: "none",
  },
};

// IMPORT SLOT (coordinator, at the components merge): the placeholders go and
// the two lanes' registries come in their place:
//   import { registryA } from "../components/registry-a";
//   import { registryB } from "../components/registry-b";
//   export const COMPONENTS: Record<string, AnyComponent> = { ...registryA, ...registryB };
export const COMPONENTS: Record<string, AnyComponent> = { Text, Column, Row, Button, TextField };

/** One prop's engine schema from its canon spec. `bindable: false` makes a value prop static. */
function schemaFor(spec: PropSpec): z.ZodTypeAny {
  const bindable = spec.bindable !== false;
  switch (spec.kind) {
    case "string":
      return bindable ? prop.string() : z.string();
    case "number":
      return bindable ? prop.number() : z.number();
    case "boolean":
      return bindable ? prop.boolean() : z.boolean();
    case "enum":
      return spec.enum && spec.enum.length > 0 ? prop.oneOf(spec.enum as [string, ...string[]]) : z.string();
    case "binding":
      return prop.binding();
    case "child":
      return prop.child();
    case "children":
      return prop.children();
    case "action":
      return prop.action();
    case "checks":
      return z.array(z.unknown());
    case "object":
      return z.record(z.string(), z.unknown());
  }
}

/** Joins a catalogue to its components: an entry per component that has both. */
export function buildViews(catalogue: Catalogue, components: Record<string, AnyComponent>): View[] {
  return Object.entries(components).map(([name, component]) => {
    const entry = catalogue[name];
    if (!entry) throw new Error(`ui-cards: no catalogue entry for the component "${name}"`);
    const shape: Record<string, z.ZodTypeAny> = {};
    const refs = new Map<string, "single" | "list">();
    const actions = new Set<string>();
    for (const [propName, spec] of Object.entries(entry.props)) {
      const schema = schemaFor(spec);
      shape[propName] = spec.required ? schema : schema.optional();
      if (spec.kind === "child") refs.set(propName, "single");
      if (spec.kind === "children") refs.set(propName, "list");
      if (spec.kind === "action") actions.add(propName);
    }
    return { name, schema: z.object(shape).strict(), view: component, refs, actions };
  });
}

export const VIEWS: View[] = buildViews(PLACEHOLDER_CATALOGUE, COMPONENTS);
