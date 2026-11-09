import { describe, expect, it } from "vitest";
import { stripXaiUnsupportedKeywords } from "./clean-for-xai.js";

describe("stripXaiUnsupportedKeywords", () => {
  it("strips minLength and maxLength from string properties", () => {
    const schema = {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 64, description: "A name" },
      },
    };
    const result = stripXaiUnsupportedKeywords(schema) as {
      properties: { name: Record<string, unknown> };
    };
    expect(result.properties.name.minLength).toBeUndefined();
    expect(result.properties.name.maxLength).toBeUndefined();
    expect(result.properties.name.type).toBe("string");
    expect(result.properties.name.description).toBe("A name");
  });

  it("strips minItems and maxItems from array properties", () => {
    const schema = {
      type: "object",
      properties: {
        items: { type: "array", minItems: 1, maxItems: 50, items: { type: "string" } },
      },
    };
    const result = stripXaiUnsupportedKeywords(schema) as {
      properties: { items: Record<string, unknown> };
    };
    expect(result.properties.items.minItems).toBeUndefined();
    expect(result.properties.items.maxItems).toBeUndefined();
    expect(result.properties.items.type).toBe("array");
  });

  it("strips minContains and maxContains", () => {
    const schema = {
      type: "array",
      minContains: 1,
      maxContains: 5,
      contains: { type: "string" },
    };
    const result = stripXaiUnsupportedKeywords(schema) as Record<string, unknown>;
    expect(result.minContains).toBeUndefined();
    expect(result.maxContains).toBeUndefined();
    expect(result.contains).toBeDefined();
  });

  it("strips keywords recursively inside nested objects", () => {
    const schema = {
      type: "object",
      properties: {
        attachment: {
          type: "object",
          properties: {
            content: { type: "string", maxLength: 6_700_000 },
          },
        },
      },
    };
    const result = stripXaiUnsupportedKeywords(schema) as {
      properties: { attachment: { properties: { content: Record<string, unknown> } } };
    };
    expect(result.properties.attachment.properties.content.maxLength).toBeUndefined();
    expect(result.properties.attachment.properties.content.type).toBe("string");
  });

  it("strips keywords inside anyOf/oneOf/allOf variants", () => {
    const schema = {
      anyOf: [{ type: "string", minLength: 1 }, { type: "null" }],
    };
    const result = stripXaiUnsupportedKeywords(schema) as {
      anyOf: Array<Record<string, unknown>>;
    };
    expect(result.anyOf[0].minLength).toBeUndefined();
    expect(result.anyOf[0].type).toBe("string");
  });

  it("strips keywords inside array item schemas", () => {
    const schema = {
      type: "array",
      items: { type: "string", maxLength: 100 },
    };
    const result = stripXaiUnsupportedKeywords(schema) as {
      items: Record<string, unknown>;
    };
    expect(result.items.maxLength).toBeUndefined();
    expect(result.items.type).toBe("string");
  });

  it("preserves all other schema keywords", () => {
    const schema = {
      type: "object",
      description: "A tool schema",
      required: ["name"],
      properties: {
        name: { type: "string", description: "The name", enum: ["foo", "bar"] },
      },
      additionalProperties: false,
    };
    const result = stripXaiUnsupportedKeywords(schema) as Record<string, unknown>;
    expect(result.type).toBe("object");
    expect(result.description).toBe("A tool schema");
    expect(result.required).toEqual(["name"]);
    expect(result.additionalProperties).toBe(false);
  });

  it("passes through primitives and null unchanged", () => {
    expect(stripXaiUnsupportedKeywords(null)).toBeNull();
    expect(stripXaiUnsupportedKeywords("string")).toBe("string");
    expect(stripXaiUnsupportedKeywords(42)).toBe(42);
  });
  it("strips a constraint under patternProperties, which is how a record type is rendered", () => {
    // The decide tool's `questions` (2026-09-17): a Type.Record whose values carry a
    // minLength. Until then nothing built in put a constraint there, the cleaner never
    // looked, and xAI refuses a whole request for one such keyword.
    const schema = {
      type: "object",
      properties: {
        questions: {
          type: "object",
          patternProperties: {
            "^(.*)$": {
              type: "object",
              properties: { instructions: { type: "string", minLength: 1 } },
            },
          },
        },
      },
    };
    const result = stripXaiUnsupportedKeywords(schema);
    expect(JSON.stringify(result)).not.toContain("minLength");
    expect(result).toMatchObject({
      properties: {
        questions: { patternProperties: { "^(.*)$": { properties: { instructions: { type: "string" } } } } },
      },
    });
  });

  it("strips a constraint wherever a subschema can live", () => {
    const constrained = { type: "string", minLength: 2, maxLength: 9 };
    const schema = {
      type: "object",
      $defs: { Name: constrained },
      definitions: { Legacy: constrained },
      dependentSchemas: { a: { properties: { b: constrained } } },
      additionalProperties: constrained,
      unevaluatedProperties: constrained,
      propertyNames: constrained,
      not: constrained,
      // `if` / `then` / `else`, spelt through fromEntries because an object literal
      // with a `then` key reads as a thenable to the linter.
      ...Object.fromEntries(["if", "then", "else"].map((keyword) => [keyword, constrained])),
      properties: {
        tuple: { type: "array", prefixItems: [constrained], items: constrained, contains: constrained },
        legacyTuple: { type: "array", items: [constrained], additionalItems: constrained },
        rest: { type: "array", unevaluatedItems: constrained, minItems: 1, maxItems: 3 },
      },
    };
    const text = JSON.stringify(stripXaiUnsupportedKeywords(schema));
    for (const keyword of ["minLength", "maxLength", "minItems", "maxItems"]) {
      expect(text).not.toContain(keyword);
    }
    // Nothing else went with them: the sixteen places `constrained` was put
    // above each still hold their string type.
    expect(text.match(/"type":"string"/g)?.length).toBe(16);
  });

  it("keeps a PROPERTY that happens to be called like a constraint, and data that mentions one", () => {
    const schema = {
      type: "object",
      properties: {
        // A tool is free to have a parameter named maxItems; that is a name, not a keyword.
        maxItems: { type: "number", description: "How many rows to return" },
        filter: {
          type: "object",
          default: { minLength: 3 },
          examples: [{ maxLength: 10 }],
          enum: [{ minItems: 1 }],
          const: { maxItems: 2 },
        },
      },
      additionalProperties: false,
    };
    const result = stripXaiUnsupportedKeywords(schema) as {
      properties: { maxItems?: unknown; filter: Record<string, unknown> };
      additionalProperties: unknown;
    };
    expect(result.properties.maxItems).toEqual({ type: "number", description: "How many rows to return" });
    expect(result.properties.filter.default).toEqual({ minLength: 3 });
    expect(result.properties.filter.examples).toEqual([{ maxLength: 10 }]);
    expect(result.properties.filter.enum).toEqual([{ minItems: 1 }]);
    expect(result.properties.filter.const).toEqual({ maxItems: 2 });
    expect(result.additionalProperties).toBe(false);
  });
});
