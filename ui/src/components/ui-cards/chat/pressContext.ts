/**
 * The context a press carries to the agent (BUILD.md S5; live check 2026-10-12, fault 2). A row's Button declared
 * `context: { product: { path: "name" } }`, the surface resolved it against the row pressed, and the chat dropped it:
 * Mai got `values: {}` and could not tell which product was shortlisted. Of what the pressed control's event resolved
 * to, the press carries the keys the card declared on that action (`event.context`), each a plain value: a text, a
 * number, true or false, or a list of them, which is what the acceptor takes (runtime/src/ui-cards/accept.ts). What a
 * component adds itself (a deck's or a choice's `value`, a form's `values` and `skipped`) already travels as the press's
 * values, and a key that resolved to a record is left out.
 */
import type { CardSpec } from "../host/cardRecord";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isPlainValue = (value: unknown): boolean =>
  typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));

/** The context keys the card declares on `action`, over every component that raises it. */
function declaredKeys(spec: CardSpec, action: string): Set<string> {
  const keys = new Set<string>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 12 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, inner] of Object.entries(value)) {
      if (key === "action" && isRecord(inner)) {
        const event = isRecord(inner.event) ? inner.event : inner;
        if (typeof event.name === "string" && event.name.trim() === action && isRecord(event.context)) {
          for (const name of Object.keys(event.context)) keys.add(name);
        }
      }
      walk(inner, depth + 1);
    }
  };
  for (const component of spec.components) walk(component, 0);
  return keys;
}

export function declaredContext(spec: CardSpec, action: string, context: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!context) return undefined;
  const keys = declaredKeys(spec, action);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(context)) {
    if (!keys.has(key)) continue;
    if (isPlainValue(value) || (Array.isArray(value) && value.every(isPlainValue))) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
