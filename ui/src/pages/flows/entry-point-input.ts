/**
 * Reading a flow build's declared Entry Point inputs, and turning what someone
 * typed into the `input` the runtime will accept (#583).
 *
 * The authority on a valid input is `validateInputAgainstSchema` in
 * `plugin/src/runtime/flowRunsTool.ts`, which #582 made the gate on every
 * start. These rules mirror it deliberately: `required` must be present, a
 * declared `type` must match, and `additionalProperties: false` rejects
 * anything unnamed. If the two ever disagree the UI builds an input the RPC
 * then refuses, which is the bug this fixes wearing different clothes -- so
 * they must be changed together.
 *
 * Kept free of React so the coercion can be tested without rendering.
 */

export type EntryPointFieldType = "string" | "number" | "integer" | "boolean";

export type EntryPointField = {
  name: string;
  /** Unrecognised declared types fall back to `string`: a text box the user can
   *  fill is more useful than a field the form refuses to draw. */
  type: EntryPointFieldType;
  required: boolean;
  description?: string;
};

const KNOWN_TYPES: EntryPointFieldType[] = ["string", "number", "integer", "boolean"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The declared fields, or null when this build has no Entry Point to prompt
 * for. Null is the "keep the one-click Run" signal, and it must stay distinct
 * from an empty array: a schema declaring no properties is still an Entry
 * Point, and prompting with an empty form would be absurd, so both answer null.
 */
export function readEntryPointFields(schema: unknown): EntryPointField[] | null {
  if (!isPlainObject(schema)) return null;
  const properties = isPlainObject(schema.properties) ? schema.properties : null;
  if (!properties) return null;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [],
  );
  const fields: EntryPointField[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    const prop = isPlainObject(raw) ? raw : {};
    const declared = typeof prop.type === "string" ? prop.type : "string";
    fields.push({
      name,
      type: (KNOWN_TYPES as string[]).includes(declared) ? (declared as EntryPointFieldType) : "string",
      required: required.has(name),
      description: typeof prop.description === "string" ? prop.description : undefined,
    });
  }
  return fields.length > 0 ? fields : null;
}

export type CoerceResult =
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * Form values are strings; the schema wants types. An optional field left blank
 * is OMITTED rather than sent as an empty string, because `""` against a
 * `number` is a type error the RPC would refuse and "I did not fill this in"
 * is what the user meant.
 */
export function coerceEntryPointInput(
  fields: EntryPointField[],
  raw: Record<string, string | boolean>,
): CoerceResult {
  const input: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const field of fields) {
    const value = raw[field.name];
    if (field.type === "boolean") {
      // A checkbox always has a value, so a boolean is never "missing".
      input[field.name] = value === true || value === "true";
      continue;
    }
    const text = typeof value === "string" ? value.trim() : "";
    if (text === "") {
      if (field.required) errors.push(`"${field.name}" is required`);
      continue;
    }
    if (field.type === "string") {
      input[field.name] = text;
      continue;
    }
    const num = Number(text);
    if (!Number.isFinite(num)) {
      // Not `a ${field.type}`: that renders "a integer" in front of the person
      // who has to act on it.
      errors.push(`"${field.name}" must be a number`);
      continue;
    }
    if (field.type === "integer" && !Number.isInteger(num)) {
      errors.push(`"${field.name}" must be a whole number`);
      continue;
    }
    input[field.name] = num;
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, input };
}
