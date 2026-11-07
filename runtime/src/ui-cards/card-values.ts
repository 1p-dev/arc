import { DECK_MARKS } from "../canon/a2ui-chat-catalogue.mjs";
import { collectDeclaredFields, FORM_SKIPPED_KEY, formAllowsSkip, readDataPath } from "./spec-fields.js";
import type { CardLimits, CardRecord } from "./types.js";

/**
 * A card's field values as the person sends them, checked against what the card declared: each key one of its
 * fields, each value the type the card seeded, sized, among the options the field offers, and a list of files' kept
 * list the offered paths, each once. A press carries them (`accept.ts`), and so does the save of what the person typed
 * (`card-edits.ts`), which holds them to the card's own input fields first.
 */

export type ValueProblem = { path: string; message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

/** Keys that reach `Object.prototype` when a record is merged into the data model. */
export const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isPrimitive(value: unknown): boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export function checkValues(
  card: CardRecord,
  values: Record<string, unknown>,
  limits: Pick<CardLimits, "maxDataBytes" | "maxTextChars" | "maxListItems">,
): ValueProblem | null {
  const bytes = Buffer.byteLength(JSON.stringify(values), "utf8");
  if (bytes > limits.maxDataBytes) {
    return { path: "/values", message: `values are ${bytes} bytes; the limit is ${limits.maxDataBytes}` };
  }
  const declared = collectDeclaredFields(card.spec, card.data);
  for (const [key, value] of Object.entries(values)) {
    const field = declared.get(key);
    if (!field) {
      // A FormFlow skip: the form's own action with `skipped: true`, only on a form that offers it.
      if (key === FORM_SKIPPED_KEY && value === true && formAllowsSkip(card.spec)) {
        continue;
      }
      return { path: `/values/${key}`, message: `"${key}" is not a field of this card` };
    }
    const seeded = readDataPath(card.data, `/${key}`);
    if (seeded !== undefined && seeded !== null && jsonType(seeded) !== jsonType(value)) {
      return { path: `/values/${key}`, message: `"${key}" must be a ${jsonType(seeded)}, not a ${jsonType(value)}` };
    }
    if (typeof value === "string") {
      if (value.length > limits.maxTextChars) {
        return {
          path: `/values/${key}`,
          message: `"${key}" is ${value.length} characters; the limit is ${limits.maxTextChars}`,
        };
      }
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        return { path: `/values/${key}`, message: `"${key}" must be a finite number` };
      }
    } else if (Array.isArray(value)) {
      if (value.length > limits.maxListItems) {
        return {
          path: `/values/${key}`,
          message: `"${key}" has ${value.length} items; the limit is ${limits.maxListItems}`,
        };
      }
      if (!value.every((item) => isPrimitive(item))) {
        return { path: `/values/${key}`, message: `"${key}" must be a list of strings, numbers or booleans` };
      }
      if (value.some((item) => typeof item === "string" && item.length > limits.maxTextChars)) {
        return { path: `/values/${key}`, message: `an item of "${key}" is past ${limits.maxTextChars} characters` };
      }
    } else if (isPlainObject(value)) {
      const entries = Object.entries(value);
      if (entries.length > limits.maxListItems) {
        return {
          path: `/values/${key}`,
          message: `"${key}" has ${entries.length} entries; the limit is ${limits.maxListItems}`,
        };
      }
      if (!entries.every(([, inner]) => isPrimitive(inner))) {
        return { path: `/values/${key}`, message: `"${key}" must map names to strings, numbers or booleans` };
      }
      if (
        entries.some(
          ([name, inner]) =>
            name.length > limits.maxTextChars || (typeof inner === "string" && inner.length > limits.maxTextChars),
        )
      ) {
        return { path: `/values/${key}`, message: `an entry of "${key}" is past ${limits.maxTextChars} characters` };
      }
      if (field.marks) {
        // A deck's marks (DECISIONS 88): a card of this deck to the person's word for it, nothing else.
        const wrong = entries.find(
          ([card, mark]) =>
            PROTOTYPE_KEYS.has(card) ||
            !field.options?.includes(card) ||
            !(DECK_MARKS as readonly unknown[]).includes(mark),
        );
        if (wrong) {
          return {
            path: `/values/${key}`,
            message: `"${wrong[0]}": ${JSON.stringify(wrong[1])} is not a mark on a card of this deck (${DECK_MARKS.join(" or ")})`,
          };
        }
        continue;
      }
    } else if (typeof value !== "boolean") {
      return { path: `/values/${key}`, message: `"${key}" has an unsupported value` };
    }
    // A list of files' kept list: offered paths, each once (the composer names each kept and each taken off).
    if (
      field.files &&
      (!Array.isArray(value) ||
        !value.every((item) => typeof item === "string") ||
        new Set(value).size !== value.length)
    ) {
      return { path: `/values/${key}`, message: `"${key}" is a list of the offered files' paths, each once` };
    }
    if (field.options) {
      const chosen = Array.isArray(value) ? value : [value];
      const outside = chosen.find((item) => !field.options?.includes(String(item)));
      if (outside !== undefined) {
        return { path: `/values/${key}`, message: `"${String(outside)}" is not one of the options for "${key}"` };
      }
    }
  }
  return null;
}
