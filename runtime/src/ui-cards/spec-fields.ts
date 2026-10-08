import { VAULT_PATH_PATTERN } from "../canon/a2ui-chat-catalogue.mjs";
import type { CardSpec } from "./types.js";

/**
 * What a card declares, read off its normalised spec: the data paths its
 * components bind (the fields a press may carry values for), the option sets
 * those fields choose from, and the action names its buttons raise. The
 * acceptor checks a press against exactly this, so a press can never write a
 * value the card never asked for or raise an action the card never showed.
 *
 * Read from the A2UI v0.9.1 shape itself, not from a component table of our
 * own: a component is flat (`{ id, component: "Name", ...props }`), a value
 * binding is `{ path: "/x" }`, a template child is `{ componentId, path }`
 * and binds a list rather than a field, an action is `{ event: { name } }`
 * under an `action` prop, options are an `options` or `items` prop of strings or of
 * objects with a `value`. The catalogue (seam S1) is the one owner of which
 * components exist; this module owns nothing about them.
 */

export type DeclaredField = {
  /** The data path as the renderer binds it, without the leading slash. */
  key: string;
  /** The values the field may take, when the component lists them. */
  options?: string[];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readBinding(value: unknown): string | undefined {
  if (!isPlainObject(value) || typeof value.componentId === "string") {
    return undefined;
  }
  const path = value.path;
  return typeof path === "string" && path.startsWith("/") ? path : undefined;
}

function pathKey(path: string): string {
  return path.replace(/^\//, "");
}

/** The value at a JSON pointer in the data model, or undefined. */
export function readDataPath(data: Record<string, unknown>, path: string): unknown {
  let current: unknown = data;
  for (const segment of pathKey(path).split("/")) {
    if (segment === "") {
      continue;
    }
    if (!isPlainObject(current) && !Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function optionValues(raw: unknown, data: Record<string, unknown>): string[] | undefined {
  const bound = readBinding(raw);
  const list = bound ? readDataPath(data, bound) : raw;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const values: string[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      values.push(item);
    } else if (isPlainObject(item) && typeof item.value === "string") {
      values.push(item.value);
    } else if (isPlainObject(item) && typeof item.id === "string") {
      values.push(item.id);
    }
  }
  return values;
}

/**
 * The props through which an input writes its value back to the data model.
 * The UI reads a press's values through the same three
 * (`ui/src/components/ui-cards/host/fieldValues.ts`).
 */
export const VALUE_PROPS: ReadonlySet<string> = new Set(["value", "selections", "selected"]);

/**
 * The keys a press writes: a component's value prop bound to the model, a
 * vault capture never. A narrower set than {@link collectDeclaredFields},
 * which also lists display bindings such as a Text's `text`.
 */
export function collectValueFieldKeys(spec: CardSpec): Set<string> {
  const keys = new Set<string>();
  for (const component of spec.components ?? []) {
    if (!isPlainObject(component)) {
      continue;
    }
    for (const prop of VALUE_PROPS) {
      const path = readBinding(component[prop]);
      const key = path && !VAULT_PATH_PATTERN.test(path) ? pathKey(path) : "";
      if (key) {
        keys.add(key);
      }
    }
  }
  return keys;
}

export function collectDeclaredFields(spec: CardSpec, data: Record<string, unknown>): Map<string, DeclaredField> {
  const fields = new Map<string, DeclaredField>();
  for (const component of spec.components ?? []) {
    if (!isPlainObject(component)) {
      continue;
    }
    const options = optionValues(component.options ?? component.items, data);
    for (const [prop, value] of Object.entries(component)) {
      // `options` and `items` bound to the model are the choices a field
      // offers, not a field the press writes.
      if (prop === "id" || prop === "component" || prop === "options" || prop === "items") {
        continue;
      }
      const path = readBinding(value);
      // A vault path is a capture, never a value a press carries (the canon owns the pattern).
      if (!path || VAULT_PATH_PATTERN.test(path)) {
        continue;
      }
      const key = pathKey(path);
      if (!key) {
        continue;
      }
      const existing = fields.get(key) ?? { key };
      // Options belong to the field the component writes, which is its
      // `value`-like prop; a Text bound to the same path lists none.
      if (options && VALUE_PROPS.has(prop)) {
        existing.options = options;
      }
      fields.set(key, existing);
    }
  }
  return fields;
}

/**
 * The press value a FormFlow skip carries. A skip (`allowSkip`) is not an
 * action of its own: it raises the form's own action with `skipped: true`
 * among the values, so the card's final actions stay the ones it declares.
 */
export const FORM_SKIPPED_KEY = "skipped";

/** Whether a FormFlow in the spec offers a skip. */
export function formAllowsSkip(spec: CardSpec): boolean {
  return (spec.components ?? []).some((component) => isPlainObject(component) && component.component === "FormFlow" && component.allowSkip === true);
}

function walkActions(value: unknown, into: Set<string>, depth: number): void {
  if (depth > 12) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      walkActions(item, into, depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }
  for (const [key, inner] of Object.entries(value)) {
    if (key === "action" && isPlainObject(inner)) {
      // The catalogue normalises an action to `{ event: { name, context? } }`
      // (the official shape); the bare `{ name }` is read as well.
      const event = isPlainObject(inner.event) ? inner.event : inner;
      if (typeof event.name === "string" && event.name.trim()) {
        into.add(event.name.trim());
      }
    }
    walkActions(inner, into, depth + 1);
  }
}

/** Every action name a component in the spec can raise. */
export function collectDeclaredActions(spec: CardSpec): Set<string> {
  const actions = new Set<string>();
  for (const component of spec.components ?? []) {
    walkActions(component, actions, 0);
  }
  return actions;
}
