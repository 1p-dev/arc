/**
 * What a press carries (BUILD.md S5): the values of the fields the card
 * declared, read from the data model at press time and keyed the way the
 * door's acceptor keys them (`runtime/src/ui-cards/spec-fields.ts`,
 * `collectDeclaredFields`): the bound absolute path without its leading
 * slash. A field is a component's `value` prop (or `selections`, `selected`)
 * bound to `{ path: "/..." }`; a template child (`{ componentId, path }`), a
 * bound `options` or `items` list, a display binding (a Text's `text`) and a
 * vault capture (the canon's `VAULT_PATH_PATTERN`) are not values a press
 * writes. The acceptor refuses a key the card never declared and checks each
 * value against the seeded type and the field's options, so the envelope
 * carries exactly these and nothing a component invented.
 */
import { VAULT_PATH_PATTERN } from "./canon";
import type { CardSpec } from "./cardRecord";

const VALUE_PROPS = new Set(["value", "selections", "selected"]);

function boundPath(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { path?: unknown; componentId?: unknown };
  if (typeof record.componentId === "string") return undefined;
  return typeof record.path === "string" && record.path.startsWith("/") ? record.path : undefined;
}

/** The fields a press may carry: the acceptor's key to the absolute path, in spec order. */
export function declaredFieldPaths(spec: Pick<CardSpec, "components">): Map<string, string> {
  const fields = new Map<string, string>();
  for (const component of spec.components ?? []) {
    for (const [prop, raw] of Object.entries(component)) {
      if (!VALUE_PROPS.has(prop)) continue;
      const path = boundPath(raw);
      if (!path || VAULT_PATH_PATTERN.test(path)) continue;
      const key = path.replace(/^\//, "");
      if (key && !fields.has(key)) fields.set(key, path);
    }
  }
  return fields;
}

/** The declared fields' current values, by the acceptor's key; a field the model has no value for is left out. */
export function collectFieldValues(spec: Pick<CardSpec, "components">, read: (path: string) => unknown): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, path] of declaredFieldPaths(spec)) {
    const value = read(path);
    if (value !== undefined && value !== null) values[key] = value;
  }
  return values;
}
