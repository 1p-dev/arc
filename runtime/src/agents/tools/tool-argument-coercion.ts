/**
 * A tool call's arguments as models send them, read as the types the tool's
 * schema declares, before the schema check. Pure; the caller is
 * `prepareCheckedToolArguments` (`tool-arguments.ts`), which every model tool
 * call passes through.
 *
 * Models (Haiku 5.5 and Sonnet 5.5 among them) often send a number or a
 * switch as text (`"50"`, `"true"`) and sometimes a nested object as JSON text
 * (`"{\"percent\": 50}"`). The runner's own conversion does nothing for Player
 * One's tools: pi-ai's `validateToolArguments` runs TypeBox 1.x's
 * `Value.Convert`, which knows a schema by its `~kind` property, and skips its
 * JSON Schema fallback for any schema carrying `Symbol.for("TypeBox.Kind")`,
 * which is exactly the mark @sinclair/typebox 0.34 puts on ours. So
 * `limit: "5"` reached the integer check as text and the call was refused
 * (COMPACTION's live check, 654c86e9e8, worked around it in three tools).
 *
 * The reading never changes what the model meant:
 * - a decimal number written as text, for a number or integer field; an
 *   integer field takes only a whole number JavaScript holds exactly, so
 *   `"1.5"` stays text and is refused;
 * - `"true"` or `"false"`, in any case, for a boolean field;
 * - JSON text of an object or an array, for an object or array field;
 * - inside objects and arrays: properties, additional and pattern properties,
 *   array items and tuples, `allOf`, `anyOf` and `oneOf`. A `$ref`, `not` or
 *   `if` is not followed; what it describes is left for the schema check.
 * A value that already has a type the field takes is left alone (a string
 * field keeps `"50"`), and so is anything else, `""` included: the schema
 * check answers it. A union (`anyOf`, `oneOf`) is read only when the value fits
 * no branch as sent and every branch that fits after reading reads it the same
 * way.
 *
 * Not reused: pi-ai's fallback (`coerceWithJsonSchema`, unexported) and
 * @sinclair/typebox's `Value.Convert` both change meaning (null to 0, true to
 * 1, `"1.5"` to 1 in an integer field, a number to text in a string field; pi
 * takes a union's first branch that passes after converting), and neither reads
 * JSON text.
 */

import { isDeepStrictEqual } from "node:util";

type JsonRecord = Record<string, unknown>;

export type ReadOptions = {
  /**
   * Applied to each object or array read out of JSON text, before it is held
   * to its field's schema (so a union can pick its branch by what the text
   * means, not what it spelled). Pure, and the same value back when nothing
   * changes.
   */
  afterJsonText?: (value: unknown) => unknown;
};

/** Deeper than any tool schema; a guard, not a limit anyone meets. */
const MAX_DEPTH = 32;

/** Longer than any number a field takes; longer text is left as sent, unread. */
const MAX_NUMBER_TEXT = 64;

/** A double holds every decimal of this many significant digits; more may round. */
const MAX_SIGNIFICANT_DIGITS = 15;

/** Linear on any input: one way to match each digit run. */
const DECIMAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

/** The digits of a number's text that carry its value: no leading or trailing zeros, no point, no exponent. */
function significantDigits(text: string): number {
  const mantissa = text.replace(/^[+-]/, "").split(/e/i, 1)[0].replace(".", "");
  return mantissa.replace(/^0+/, "").replace(/0+$/, "").length;
}

/**
 * A decimal number sent as text as that number, as `Number` reads it (so
 * `"+4"`, `".5"`, `"5."` and `"007"` are read, which JSON would refuse);
 * anything else as it came. Text that would round is left as it came: more
 * than 15 significant digits, or a nonzero number that reads as 0 (`"1e-400"`).
 * `-0` is read as 0.
 */
function readNumberText(value: unknown, options: { integer?: boolean } = {}): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const text = value.trim();
  if (text.length > MAX_NUMBER_TEXT || !DECIMAL_TEXT.test(text)) {
    return value;
  }
  const digits = significantDigits(text);
  const parsed = Number(text);
  if (digits > MAX_SIGNIFICANT_DIGITS || (parsed === 0 && digits > 0)) {
    return value;
  }
  const exact = options.integer ? Number.isSafeInteger(parsed) : Number.isFinite(parsed);
  return exact ? (parsed === 0 ? 0 : parsed) : value;
}

/** "true" or "false" sent as text, in any case, as the boolean; anything else as it came. */
export function readBooleanText(value: unknown): unknown {
  const text = typeof value === "string" ? value.trim().toLowerCase() : undefined;
  return text === "true" ? true : text === "false" ? false : value;
}

/** JSON text of an object or an array as the value it spells; undefined for anything else. */
function parseJsonText(value: string, kind: "object" | "array", options: ReadOptions = {}): unknown {
  const text = value.trim();
  if (!text.startsWith(kind === "object" ? "{" : "[")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const found = kind === "object" ? asRecord(parsed) : Array.isArray(parsed) ? parsed : undefined;
    return found && options.afterJsonText ? options.afterJsonText(found) : found;
  } catch {
    return undefined;
  }
}

/** An object, or JSON text of one, as models send a nested shape; undefined for anything else. */
export function readObjectArgument(value: unknown): Record<string, unknown> | undefined {
  return asRecord(value) ?? (typeof value === "string" ? asRecord(parseJsonText(value, "object")) : undefined);
}

function schemaTypes(schema: JsonRecord): string[] {
  if (typeof schema.type === "string") {
    return [schema.type];
  }
  return Array.isArray(schema.type) ? schema.type.filter((type): type is string => typeof type === "string") : [];
}

function hasJsonType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return asRecord(value) !== undefined;
    default:
      // A type this does not know is the validator's to judge.
      return true;
  }
}

/** Text read as one of the field's types: the types' readings never overlap, so the first that reads is the one. */
function readTextAs(types: readonly string[], value: unknown, options: ReadOptions): unknown {
  if (typeof value !== "string") {
    return value;
  }
  for (const type of types) {
    const read: unknown =
      type === "integer"
        ? readNumberText(value, { integer: true })
        : type === "number"
          ? readNumberText(value)
          : type === "boolean"
            ? readBooleanText(value)
            : type === "object" || type === "array"
              ? (parseJsonText(value, type, options) ?? value)
              : value;
    if (read !== value) {
      return read;
    }
  }
  return value;
}

/** The schema a key of an object is held to, or undefined when none is, or which is unclear. */
function propertySchema(schema: JsonRecord, key: string): unknown {
  const properties = asRecord(schema.properties);
  if (properties && Object.hasOwn(properties, key)) {
    return properties[key];
  }
  const patterns = asRecord(schema.patternProperties);
  if (patterns) {
    const matched = Object.entries(patterns).filter(([pattern]) => patternMatches(pattern, key));
    if (matched.length > 0) {
      return matched.length === 1 ? matched[0][1] : undefined;
    }
  }
  return asRecord(schema.additionalProperties);
}

/** Tool schemas are fixed, so each pattern is compiled once; null for one that does not compile. */
const compiledPatterns = new Map<string, RegExp | null>();

function patternMatches(pattern: string, key: string): boolean {
  let compiled = compiledPatterns.get(pattern);
  if (compiled === undefined) {
    try {
      compiled = new RegExp(pattern, "u");
    } catch {
      compiled = null;
    }
    compiledPatterns.set(pattern, compiled);
  }
  return compiled?.test(key) ?? false;
}

/** The schema an array's item at `index` is held to: a tuple's position, then the rest. */
function itemSchema(schema: JsonRecord, index: number): unknown {
  const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : undefined;
  const tuple = prefix ?? (Array.isArray(schema.items) ? schema.items : undefined);
  if (tuple && index < tuple.length) {
    return tuple[index];
  }
  if (prefix) {
    return asRecord(schema.items);
  }
  return tuple ? asRecord(schema.additionalItems) : asRecord(schema.items);
}

function readObject(schema: JsonRecord, value: JsonRecord, depth: number, options: ReadOptions): JsonRecord {
  let changed = false;
  const entries = Object.entries(value).map(([key, child]): [string, unknown] => {
    const childSchema = propertySchema(schema, key);
    const read = childSchema === undefined ? child : readAsSchema(childSchema, child, depth + 1, options);
    changed ||= !Object.is(read, child);
    return [key, read];
  });
  // fromEntries defines each key, so a `__proto__` key stays a key.
  return changed ? Object.fromEntries(entries) : value;
}

function readArray(schema: JsonRecord, value: unknown[], depth: number, options: ReadOptions): unknown[] {
  let changed = false;
  const read = value.map((item, index) => {
    const schemaForItem = itemSchema(schema, index);
    const next = schemaForItem === undefined ? item : readAsSchema(schemaForItem, item, depth + 1, options);
    changed ||= !Object.is(next, item);
    return next;
  });
  return changed ? read : value;
}

/**
 * Equal as the validator compares a const or an enum entry: `===` for a
 * scalar, structurally for the rest. A value too deep to compare is unequal,
 * so a union with two such readings is left as sent.
 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  try {
    return isDeepStrictEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Does the value have the shape the schema describes, as far as types,
 * constants, enums, required and closed keys, and items go? Looser than the
 * validator (no bounds, lengths, patterns or formats), so a value this refuses
 * the validator refuses too, and reading such a value can never turn a call
 * that would have passed into a different one.
 */
function fitsShape(value: unknown, schema: unknown, depth: number): boolean {
  const s = asRecord(schema);
  if (!s || depth > MAX_DEPTH) {
    return true;
  }
  if (Object.hasOwn(s, "const") && !sameValue(value, s.const)) {
    return false;
  }
  if (Array.isArray(s.enum) && !s.enum.some((entry) => sameValue(entry, value))) {
    return false;
  }
  const types = schemaTypes(s);
  if (types.length > 0 && !types.some((type) => hasJsonType(value, type))) {
    return false;
  }
  const record = asRecord(value);
  if (record && !objectFits(s, record, depth)) {
    return false;
  }
  if (Array.isArray(value) && !value.every((item, index) => fitsShape(item, itemSchema(s, index), depth + 1))) {
    return false;
  }
  if (Array.isArray(s.allOf) && !s.allOf.every((branch) => fitsShape(value, branch, depth + 1))) {
    return false;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = s[key];
    if (Array.isArray(branches) && branches.length > 0) {
      if (!branches.some((branch) => fitsShape(value, branch, depth + 1))) {
        return false;
      }
    }
  }
  return true;
}

function objectFits(schema: JsonRecord, value: JsonRecord, depth: number): boolean {
  // `in` also finds an inherited key, so for `__proto__`, `constructor` and
  // `prototype` (which the validator checks as own properties) this is the
  // looser of the two, never the stricter.
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some((key) => typeof key === "string" && !(key in value))) {
    return false;
  }
  const properties = asRecord(schema.properties);
  // With pattern properties a key the properties do not name may still be
  // allowed; that is the validator's to judge.
  const closed = schema.additionalProperties === false && !asRecord(schema.patternProperties);
  return Object.keys(value).every((key) => {
    if (closed && !(properties && Object.hasOwn(properties, key))) {
      return false;
    }
    // An optional field given as undefined is taken by the validator.
    const childSchema = propertySchema(schema, key);
    return childSchema === undefined || value[key] === undefined || fitsShape(value[key], childSchema, depth + 1);
  });
}

/** One reading that fits a branch, when the value fits none as sent; the value as it came otherwise. */
function readUnion(branches: readonly unknown[], value: unknown, depth: number, options: ReadOptions): unknown {
  if (branches.some((branch) => fitsShape(value, branch, depth))) {
    return value;
  }
  let found: { read: unknown } | undefined;
  for (const branch of branches) {
    const read = readAsSchema(branch, value, depth, options);
    if (read === value || !fitsShape(read, branch, depth)) {
      continue;
    }
    if (found && !sameValue(found.read, read)) {
      return value;
    }
    found ??= { read };
  }
  return found ? found.read : value;
}

function readAsSchema(schema: unknown, value: unknown, depth: number, options: ReadOptions): unknown {
  const s = asRecord(schema);
  if (!s || depth > MAX_DEPTH) {
    return value;
  }
  const types = schemaTypes(s);
  let next =
    types.length > 0 && !types.some((type) => hasJsonType(value, type)) ? readTextAs(types, value, options) : value;
  const record = asRecord(next);
  if (record) {
    next = readObject(s, record, depth, options);
  } else if (Array.isArray(next)) {
    next = readArray(s, next, depth, options);
  }
  if (Array.isArray(s.allOf)) {
    for (const branch of s.allOf) {
      next = readAsSchema(branch, next, depth + 1, options);
    }
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = s[key];
    if (Array.isArray(branches) && branches.length > 0) {
      next = readUnion(branches, next, depth + 1, options);
    }
  }
  return next;
}

/**
 * Pure. The call's arguments with every value a model sent as text read as
 * the type its field declares (see the module comment for exactly what is
 * read; `options.afterJsonText` sees each value read out of JSON text). The
 * same arguments come back, by identity, when nothing was read, so a caller
 * can tell.
 */
export function readToolArgumentsAsSchemaTypes(schema: unknown, args: unknown, options: ReadOptions = {}): unknown {
  return readAsSchema(schema, args, 0, options);
}
