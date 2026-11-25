/**
 * A coding harness's step input kept valid JSON when it has to be cut (`harness-text.ts` caps it, `acp-turn-
 * transcript.ts` stores it). A step's input is the harness's own call arguments as JSON text; cutting that text at a
 * length left invalid JSON in every long step's row (730 of 21,226 stored inputs on mai, 25 Nov 2026: JSONDecodeError
 * at char 4000), and every reader that parses it (a memory check, a restart's notice, a person) lost the call.
 *
 * So a JSON input is cut inside its values: each string longer than a limit keeps its head and ends with the usual
 * marker, the limit shrinking until the whole fits. An input whose structure alone is too big (thousands of keys) is
 * kept as `{"truncated": true, "head": "<its text's start>"}`, still JSON and plainly marked.
 */

/** A string value is never cut below this: past it, the structure is what is too big. */
const MIN_STRING_CHARS = 32;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** The text parsed as JSON when it is an object or an array, else undefined (a plain-text input). */
export function parseJsonInput(text: string): JsonValue[] | { [key: string]: JsonValue } | undefined {
  const lead = text.trimStart().charAt(0);
  if (lead !== "{" && lead !== "[") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as JsonValue;
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Pure. `value` with every string longer than `limit` cut to it and marked. */
function cutStrings(value: JsonValue, limit: number, marker: string): JsonValue {
  if (typeof value === "string") {
    return value.length > limit ? `${value.slice(0, limit)}${marker}` : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cutStrings(item, limit, marker));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutStrings(item, limit, marker)]));
  }
  return value;
}

/** Pure. The longest string in `value`, the most any cut needs to consider. */
function longestString(value: JsonValue): number {
  if (typeof value === "string") {
    return value.length;
  }
  if (Array.isArray(value)) {
    return value.reduce<number>((most, item) => Math.max(most, longestString(item)), 0);
  }
  if (value && typeof value === "object") {
    return Object.values(value).reduce<number>((most, item) => Math.max(most, longestString(item)), 0);
  }
  return 0;
}

/** Pure. `{"truncated":true,"head":…}` holding as much of `text`'s start as fits in `max`. */
function headOnly(text: string, max: number, marker: string): string {
  for (let keep = Math.max(0, max - 40); keep >= 0; keep = keep > 64 ? Math.floor(keep * 0.8) : keep - 16) {
    const out = JSON.stringify({ truncated: true, head: `${text.slice(0, keep)}${marker}` });
    if (out.length <= max) {
      return out;
    }
    if (keep === 0) {
      break;
    }
  }
  return JSON.stringify({ truncated: true });
}

/**
 * Pure. `value` as JSON text of at most `max` characters: whole when it fits, else its long strings cut (marked), else
 * its text's head under `truncated`. `text` is the value's own JSON text, for that last form; `marker` ends what was cut.
 */
export function capJsonInput(value: JsonValue, text: string, max: number, marker: string): string {
  const whole = JSON.stringify(value);
  if (whole.length <= max) {
    return whole;
  }
  for (
    let limit = Math.min(longestString(value) - 1, max);
    limit >= MIN_STRING_CHARS;
    limit = Math.floor(limit * 0.75)
  ) {
    const out = JSON.stringify(cutStrings(value, limit, marker));
    if (out.length <= max) {
      return out;
    }
  }
  return headOnly(text, max, marker);
}

/** Pure. Each string in `value` passed through `map` (a re-mask of a value a cut left at its end). */
export function mapJsonStrings(value: JsonValue, map: (text: string) => string): JsonValue {
  if (typeof value === "string") {
    return map(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => mapJsonStrings(item, map));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapJsonStrings(item, map)]));
  }
  return value;
}
