/**
 * The values a field takes, named in an argument refusal. The runner's schema
 * check answers a value outside a field's list with "must be equal to one of
 * the allowed values" and never says which they are: skills run B on mai
 * (2026-11-17) had a manager call `timer` with action "add", which is not one
 * of set, cancel and list, and it was not told which were. The list is read
 * here from the tool's own schema, at the path where the call's value sits,
 * never from the runner's words, so every tool's enum refusal names its values.
 *
 * A field is an enum when its schema has `enum`, a `const`, or a union every
 * branch of which is one of those (TypeBox's `Type.Union` of `Type.Literal`).
 * The walk follows `properties` into objects and `items` into arrays, as deep
 * as a tool's call reasonably goes; a union of objects is not followed.
 */

type SchemaRecord = Record<string, unknown>;

/** The longest list of values a line spells out; a longer one is named by count after these. */
const MAX_LISTED_VALUES = 24;
/** How deep into a call the walk follows objects and arrays. */
const MAX_DEPTH = 6;
/** The longest echo of the value that was sent. */
const MAX_SENT_CHARS = 80;
/** The most lines one refusal gets; the rest are counted. */
const MAX_LINES = 8;

function asRecord(value: unknown): SchemaRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as SchemaRecord) : undefined;
}

/** The values the schema allows, when it is an enum; undefined when it is not one. */
function allowedValues(schema: SchemaRecord): unknown[] | undefined {
  if (Array.isArray(schema.enum)) {
    return schema.enum;
  }
  if ("const" in schema) {
    return [schema.const];
  }
  const branches = schema.anyOf ?? schema.oneOf;
  if (!Array.isArray(branches) || branches.length === 0) {
    return undefined;
  }
  const values: unknown[] = [];
  for (const branch of branches) {
    const own = asRecord(branch) ? allowedValues(branch as SchemaRecord) : undefined;
    if (!own) {
      return undefined;
    }
    values.push(...own);
  }
  return values;
}

function quoted(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    // A value JSON cannot write (a BigInt, a cycle) is named as text.
    text = String(value);
  }
  return text.length > MAX_SENT_CHARS ? `${text.slice(0, MAX_SENT_CHARS)}...` : text;
}

/** `"set", "cancel" or "list"`, and a long list cut with how many more. */
function listOf(values: readonly unknown[]): string {
  const shown = values.slice(0, MAX_LISTED_VALUES).map(quoted);
  if (values.length > MAX_LISTED_VALUES) {
    return `${shown.join(", ")} and ${values.length - MAX_LISTED_VALUES} more`;
  }
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} or ${shown.at(-1)}` : (shown[0] ?? "");
}

function walk(schema: SchemaRecord | undefined, value: unknown, path: string, depth: number, lines: string[]): void {
  if (!schema || value === undefined || depth > MAX_DEPTH) {
    return;
  }
  const allowed = allowedValues(schema);
  if (allowed) {
    if (!allowed.some((option) => option === value)) {
      lines.push(`${path || "The call"} takes ${listOf(allowed)}, not ${quoted(value)}.`);
    }
    return;
  }
  const properties = asRecord(schema.properties);
  const record = asRecord(value);
  if (properties && record) {
    for (const [name, field] of Object.entries(properties)) {
      if (Object.hasOwn(record, name)) {
        walk(asRecord(field), record[name], path ? `${path}.${name}` : name, depth + 1, lines);
      }
    }
    return;
  }
  const items = asRecord(schema.items);
  if (items && Array.isArray(value)) {
    value.forEach((item, index) => walk(items, item, `${path}.${index}`, depth + 1, lines));
  }
}

/**
 * One line for each value of the call that is outside its field's list, naming
 * the values the field takes; none when every enum value is one it takes.
 */
export function describeEnumMismatches(schema: unknown, args: unknown): string[] {
  const lines: string[] = [];
  walk(asRecord(schema), args, "", 0, lines);
  if (lines.length <= MAX_LINES) {
    return lines;
  }
  return [...lines.slice(0, MAX_LINES), `And ${lines.length - MAX_LINES} more values outside their fields' lists.`];
}
