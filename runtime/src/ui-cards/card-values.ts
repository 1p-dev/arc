import { DECK_MARKS } from "../canon/a2ui-chat-catalogue.mjs";
import {
  collectDeclaredFields,
  collectRequiredFieldsForAction,
  type DeclaredField,
  FORM_SKIPPED_KEY,
  formActionAllowsSkip,
  formAllowsSkip,
  readDataPath,
} from "./spec-fields.js";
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

function isChoiceField(field: DeclaredField): boolean {
  return field.options !== undefined && !field.marks && !field.files;
}

/**
 * Normalize a choice field's value against its cardinality and starting data:
 * - Strip `""` from a choice list unless the field offers `""` as an option.
 * - A single-pick choice matches the card's starting shape (string or list of at most one); several picks against a
 *   starting text stay a list for `checkValues` to refuse.
 * - A multi-select choice keeps its list (also with one pick) even when the card seeded a string.
 */
function shapeChoiceValue(field: DeclaredField, seeded: unknown, raw: unknown): unknown {
  if (!isChoiceField(field)) {
    return raw;
  }
  const offersEmpty = Boolean(field.options?.includes(""));
  if (typeof raw === "string") {
    return Array.isArray(seeded) ? (raw === "" && !offersEmpty ? [] : [raw]) : raw;
  }
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    return raw;
  }
  const cleaned = !offersEmpty && raw.includes("") ? raw.filter((item) => item !== "") : raw;
  if (!field.multiple && typeof seeded === "string" && cleaned.length <= 1) {
    return cleaned[0] ?? "";
  }
  return cleaned;
}

export function normalizeChoiceValues(
  card: Pick<CardRecord, "spec" | "data">,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const declared = collectDeclaredFields(card.spec, card.data);
  let out: Record<string, unknown> | null = null;
  for (const [key, raw] of Object.entries(values)) {
    if (PROTOTYPE_KEYS.has(key)) {
      continue;
    }
    const field = declared.get(key);
    if (!field) {
      continue;
    }
    const value = shapeChoiceValue(field, readDataPath(card.data, `/${key}`), raw);
    if (value !== raw) {
      out ??= { ...values };
      out[key] = value;
    }
  }
  return out ?? values;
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
    const multiListOnString =
      isChoiceField(field) &&
      field.multiple === true &&
      typeof seeded === "string" &&
      Array.isArray(value) &&
      value.every((item) => typeof item === "string");
    if (seeded !== undefined && seeded !== null && jsonType(seeded) !== jsonType(value) && !multiListOnString) {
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
      const chosen = Array.isArray(value) ? value : value === "" && isChoiceField(field) ? [] : [value];
      const outside = chosen.find((item) => !field.options?.includes(String(item)));
      if (outside !== undefined) {
        return { path: `/values/${key}`, message: `"${String(outside)}" is not one of the options for "${key}"` };
      }
    }
  }
  return null;
}

/**
 * Verify that every required field in scope for `action` has a real value on a
 * final submit (matching each UI input component's `blocking` rule). A
 * legitimate `FormFlow` skip (`allowSkip: true` with `skipped: true`) bypasses
 * required fields. Never logs or prints secret values.
 */
export function checkRequiredFields(
  card: Pick<CardRecord, "spec" | "data">,
  action: string,
  values: Record<string, unknown>,
  providedVaultKeys?: ReadonlySet<string>,
): ValueProblem | null {
  if (values[FORM_SKIPPED_KEY] === true && formActionAllowsSkip(card.spec, action)) {
    return null;
  }
  const required = collectRequiredFieldsForAction(card.spec, card.data, action);
  for (const field of required) {
    if (field.vault) {
      if (!providedVaultKeys?.has(field.key)) {
        return { path: `/values/${field.key}`, message: `"${field.label}" is required` };
      }
      continue;
    }
    const value = values[field.key];
    let complete = false;
    switch (field.component) {
      case "TextField":
        complete =
          (typeof value === "string" && value.trim().length > 0) ||
          (typeof value === "number" && Number.isFinite(value));
        break;
      case "DateTimeInput":
        complete = typeof value === "string" && value.trim().length > 0;
        break;
      case "CheckBox":
        complete = value === true;
        break;
      case "ConfirmField":
        complete = typeof value === "boolean";
        break;
      case "KeyValueField":
        complete =
          isPlainObject(value) &&
          Object.values(value).some((inner) =>
            typeof inner === "string" ? inner.trim().length > 0 : inner !== undefined && inner !== null,
          );
        break;
      case "ChoicePicker": {
        if (field.files && !field.hasOfferedFiles) {
          complete = true;
          break;
        }
        const need = field.minSelections ?? 1;
        const count = Array.isArray(value)
          ? value.filter((item) =>
              typeof item === "string" ? item.trim().length > 0 : item !== undefined && item !== null,
            ).length
          : typeof value === "string" && value.trim().length > 0
            ? 1
            : 0;
        complete = count >= need;
        break;
      }
      default:
        complete = value !== undefined && value !== null && value !== "";
        break;
    }
    if (!complete) {
      return { path: `/values/${field.key}`, message: `"${field.label}" is required` };
    }
  }
  return null;
}
