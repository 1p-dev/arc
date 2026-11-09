// Shared provider-tool helpers for plugin-owned schema compatibility rewrites.

export const XAI_UNSUPPORTED_SCHEMA_KEYWORDS = new Set([
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minContains",
  "maxContains",
]);

/**
 * Where a JSON Schema keeps its SUBSCHEMAS. The cleaner has to walk all of
 * them, because a constraint a provider refuses is refused wherever it sits.
 * It used to walk only `properties`, `items` and the three combinators, which
 * held for every built-in tool until the first `Type.Record` with a constrained
 * value (the `decide` tool's `questions`, 2026-09-17): TypeBox renders a record
 * as `patternProperties`, the `minLength` under it went to xAI untouched, and
 * xAI refuses the whole request for one such keyword.
 *
 * Everything NOT listed here is copied as it stands and never walked: `default`,
 * `const`, `enum` and `examples` hold data, and a data object may well have a
 * key called `minLength`. Likewise the KEYS of the three maps below are names
 * (or patterns) chosen by the tool, never keywords, so a property that is
 * itself called `maxItems` survives.
 */
const SUBSCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
const SUBSCHEMA_LIST_KEYWORDS: ReadonlySet<string> = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
/** One subschema, or (for `items` and `additionalProperties`) a list or a boolean. */
const SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "items",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
]);

export function stripUnsupportedSchemaKeywords(schema: unknown, unsupportedKeywords: ReadonlySet<string>): unknown {
  if (!schema || typeof schema !== "object") {
    return schema;
  }
  if (Array.isArray(schema)) {
    return schema.map((entry) => stripUnsupportedSchemaKeywords(entry, unsupportedKeywords));
  }
  const obj = schema as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (unsupportedKeywords.has(key)) {
      continue;
    }
    if (SUBSCHEMA_MAP_KEYWORDS.has(key) && value && typeof value === "object" && !Array.isArray(value)) {
      cleaned[key] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [
          childKey,
          stripUnsupportedSchemaKeywords(childValue, unsupportedKeywords),
        ]),
      );
      continue;
    }
    if (SUBSCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(value)) {
      cleaned[key] = value.map((entry) => stripUnsupportedSchemaKeywords(entry, unsupportedKeywords));
      continue;
    }
    if (SUBSCHEMA_KEYWORDS.has(key) && value && typeof value === "object") {
      // The recursion maps a list entry by entry, so tuple-form `items` needs no
      // case of its own; a boolean (`additionalProperties: false`) is not an
      // object and falls through to be copied.
      cleaned[key] = stripUnsupportedSchemaKeywords(value, unsupportedKeywords);
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

export function stripXaiUnsupportedKeywords(schema: unknown): unknown {
  return stripUnsupportedSchemaKeywords(schema, XAI_UNSUPPORTED_SCHEMA_KEYWORDS);
}
