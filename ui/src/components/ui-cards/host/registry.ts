/**
 * The merged view registry: the canon's catalogue (BUILD.md S1, through
 * ./canon) joined to the React components (S8) into the entries the engine
 * draws with.
 *
 * The engine needs, per component, which props are dynamic (resolve `{ path }`
 * bindings), which carry an action, which refer to other components and how.
 * That is the canon's `COMPONENTS` record, kind by kind: a value prop with
 * `bindable: true` becomes the engine's Dynamic def of its type, a literal-only
 * one stays static, `binding` becomes `DynamicValue`, `child` and `children`
 * become component references, `action` an action. Every catalogue component
 * gets an engine entry whether or not a view has merged for it yet, so the
 * generated schema is the whole catalogue (registry.test.ts pins the parity)
 * and a card naming an unmerged component draws a diagnostic, not an unknown.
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
import { COMPONENTS, ICONS, type ComponentSpec, type PropSpec } from "./canon";
import { prop } from "./engine";
import { registryB } from "../registry-b";

export type Catalogue = Readonly<Record<string, ComponentSpec>>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyComponent = FC<ComponentProps<any>>;

// IMPORT SLOT (coordinator, at the components merge): the placeholders go and
// the two lanes' registries come in their place:
//   import { registryA } from "../registry-a";
//   export const VIEW_COMPONENTS: Record<string, AnyComponent> = { ...registryA, ...registryB };
// components-b is in (2026-10-08); the five placeholders stand in for components-a until it merges.
export const VIEW_COMPONENTS: Record<string, AnyComponent> = { Text, Column, Row, Button, TextField, ...registryB };

/** One prop's engine schema from its canon spec. Only `bindable: true` admits a `{ path }` binding, for an enum too. */
function schemaFor(spec: PropSpec): z.ZodTypeAny {
  const bindable = spec.bindable === true;
  switch (spec.kind) {
    case "string":
      return bindable ? prop.string() : z.string();
    case "number":
      return bindable ? prop.number() : z.number();
    case "boolean":
      return bindable ? prop.boolean() : z.boolean();
    case "enum": {
      if (!spec.enum || spec.enum.length === 0) return bindable ? prop.string() : z.string();
      const values = spec.enum as unknown as [string, ...string[]];
      // A bindable enum (Badge.tone) resolves through the engine; its literal is still held to the list.
      return bindable ? prop.boundOneOf(values) : prop.oneOf(values);
    }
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
      return bindable ? prop.value() : z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]);
  }
}

/** Props whose value is a URL the renderer re-checks at draw time (defence in depth over the canon's literal check). */
const URL_PROPS: Readonly<Record<string, Readonly<Record<string, "link" | "media">>>> = {
  Link: { href: "link" },
  Image: { url: "media" },
  AudioPlayer: { url: "media" },
};

/** Joins the catalogue to the components: an entry per catalogue component, with a view where one has merged. */
export function buildViews(catalogue: Catalogue, components: Record<string, AnyComponent>): View[] {
  for (const name of Object.keys(components)) {
    if (!catalogue[name]) throw new Error(`ui-cards: no catalogue entry for the component "${name}"`);
  }
  return Object.entries(catalogue).map(([name, entry]) => {
    const shape: Record<string, z.ZodTypeAny> = {};
    const refs = new Map<string, "single" | "list">();
    const actions = new Set<string>();
    const enums = new Map<string, readonly string[]>();
    const urls = new Map<string, "link" | "media">(Object.entries(URL_PROPS[name] ?? {}));
    for (const [propName, spec] of Object.entries(entry.props)) {
      // Every prop optional and unknown props admitted: the schema tells the
      // engine how to bind each prop, and the canon's validator, which runs
      // before a card is stored, is what refuses a missing or unknown one. A
      // stored card is drawn as it is, never refused twice.
      shape[propName] = schemaFor(spec).optional();
      if (spec.kind === "child") refs.set(propName, "single");
      if (spec.kind === "children") refs.set(propName, "list");
      if (spec.kind === "action") actions.add(propName);
      if (spec.kind === "enum" && spec.enum) enums.set(propName, spec.enum);
    }
    return { name, schema: z.object(shape).passthrough(), view: components[name], refs, actions, enums, urls };
  });
}

export const VIEWS: View[] = buildViews(COMPONENTS, VIEW_COMPONENTS);

/** The icon names a card may draw, for the few views that take one (re-checked at draw time by the binding). */
export const ICON_NAMES: ReadonlySet<string> = new Set(ICONS);
