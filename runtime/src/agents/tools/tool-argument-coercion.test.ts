import { validateToolArguments } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { readToolArgumentsAsSchemaTypes } from "./tool-argument-coercion.js";
import { prepareCheckedToolArguments, TOOL_ARGUMENT_REFUSAL_CODE } from "./tool-arguments.js";
import { readPlatformRefusalCodeFromText } from "./tool-refusal.js";

/**
 * What a model sends as text is read as the type its field declares, and
 * nothing else is (tool-argument-coercion.ts). The schemas are built with
 * @sinclair/typebox, as every Player One tool's is, because those are the
 * schemas the runner's own conversion skips.
 */

/** One field, `value`, of the given schema, as a tool's parameters. */
function oneField(field: unknown) {
  return Type.Object({ value: field as never });
}

function read(field: unknown, value: unknown): unknown {
  return (readToolArgumentsAsSchemaTypes(oneField(field), { value }) as { value: unknown }).value;
}

/** The runner's own check alone, as a tool with this schema meets it: the arguments it passes, or the refusal. */
function runnerCheck(parameters: unknown, args: Record<string, unknown>): { ok: true } | { ok: false; error: string } {
  try {
    validateToolArguments(
      { name: "t", description: "", parameters: parameters as never },
      { type: "toolCall", id: "c", name: "t", arguments: args },
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

describe("a value sent as text is read as its field's type", () => {
  it.each([
    ["a whole number, integer field", Type.Integer(), "50", 50],
    ["a whole number with spaces", Type.Integer(), " 7 ", 7],
    ["a negative whole number", Type.Integer(), "-3", -3],
    ["a whole number in exponent form", Type.Integer(), "1e3", 1000],
    ["a whole number written with a point", Type.Integer(), "1.0", 1],
    ["a fraction, number field", Type.Number(), "0.25", 0.25],
    ["a signed number in exponent form", Type.Number(), "-1.5e2", -150],
    ["a number with a plus sign", Type.Number(), "+4", 4],
    ["true", Type.Boolean(), "true", true],
    ["false in capitals", Type.Boolean(), "FALSE", false],
    ["true with spaces and mixed case", Type.Boolean(), " True ", true],
    ["JSON text of an object", Type.Object({ percent: Type.Integer() }), '{"percent": 50}', { percent: 50 }],
    ["JSON text of an array", Type.Array(Type.String()), '["a", "b"]', ["a", "b"]],
    ["a number in a nullable field", Type.Union([Type.Integer(), Type.Null()]), "5", 5],
  ])("%s", (_case, field, sent, expected) => {
    expect(read(field, sent)).toEqual(expected);
  });

  // A reproduction of the defect, not a pin of pi-ai: if an upgrade makes the
  // first expectation fail, the runner converts these schemas itself, and the
  // reading here may be redundant. Check before removing either.
  it("is what makes the runner's check pass on a TypeBox schema, which it does not convert itself", () => {
    const parameters = Type.Object({ limit: Type.Integer({ minimum: 1 }), regex: Type.Boolean() });
    const sent = { limit: "5", regex: "true" };

    expect(runnerCheck(parameters, sent)).toMatchObject({ ok: false, error: expect.stringContaining("limit") });
    expect(runnerCheck(parameters, readToolArgumentsAsSchemaTypes(parameters, sent) as never)).toEqual({ ok: true });
  });
});

describe("a number that would round is left as text", () => {
  it.each([
    ["negative zero, number field", Type.Number(), "-0", 0],
    ["negative zero, integer field", Type.Integer(), "-0", 0],
    ["negative zero with decimals", Type.Number(), "-0.0", 0],
    ["fifteen significant digits", Type.Number(), "123456789012345", 123456789012345],
    ["a fraction of fifteen significant digits", Type.Number(), "0.123456789012345", 0.123456789012345],
    ["trailing zeros past fifteen digits", Type.Number(), "1.00000000000000000000", 1],
    ["leading zeros past fifteen digits", Type.Number(), "0000000000000000012", 12],
    ["zero written long", Type.Number(), "0.00000000000000000000", 0],
  ])("reads %s", (_case, field, sent, expected) => {
    expect(Object.is(read(field, sent), expected)).toBe(true);
  });

  it.each([
    ["sixteen significant digits", Type.Number(), "1234567890123456"],
    ["sixteen significant digits in a fraction", Type.Number(), "0.1234567890123456"],
    ["sixteen significant digits with an exponent", Type.Number(), "1.234567890123456e3"],
    ["a nonzero number that underflows to zero", Type.Number(), "1e-400"],
    ["a negative one", Type.Number(), "-1e-400"],
    ["the same in an integer field", Type.Integer(), "1e-400"],
  ])("leaves %s as text", (_case, field, sent) => {
    expect(read(field, sent)).toBe(sent);
  });

  it("reads what Number reads, not only what JSON would", () => {
    expect(read(Type.Number(), ".5")).toBe(0.5);
    expect(read(Type.Number(), "5.")).toBe(5);
    expect(read(Type.Integer(), "007")).toBe(7);
  });
});

describe("anything else is left for the schema check to refuse", () => {
  it.each([
    ["a fraction in an integer field", Type.Integer(), "1.5"],
    ["a whole number JavaScript cannot hold exactly", Type.Integer(), "9007199254740993"],
    ["empty text, integer field", Type.Integer(), ""],
    ["empty text, number field", Type.Number(), ""],
    ["blank text", Type.Number(), "   "],
    ["NaN", Type.Number(), "NaN"],
    ["Infinity", Type.Number(), "Infinity"],
    ["a number past the largest", Type.Number(), "1e400"],
    ["hexadecimal", Type.Number(), "0x10"],
    ["a thousands separator", Type.Number(), "1,000"],
    ["a number with a unit", Type.Integer(), "50%"],
    ["words around a number", Type.Number(), "5 apples"],
    ["yes", Type.Boolean(), "yes"],
    ["1 for a switch", Type.Boolean(), "1"],
    ["text that is not JSON", Type.Object({}), "not json"],
    ["broken JSON", Type.Object({}), '{"broken": '],
    ["array text for an object", Type.Object({}), "[1]"],
    ["object text for an array", Type.Array(Type.Integer()), '{"a": 1}'],
  ])("%s", (_case, field, sent) => {
    expect(read(field, sent)).toBe(sent);
  });

  it("leaves a very long run of digits as text, at once", () => {
    const sent = `${"1".repeat(100_000)}x`;
    const started = performance.now();

    expect(read(Type.Number(), sent)).toBe(sent);
    expect(read(Type.Number(), "1".repeat(100_000))).toBe("1".repeat(100_000));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("refuses such a call with the coded refusal, before the tool runs", () => {
    const tool = { name: "sessions_history", parameters: Type.Object({ limit: Type.Integer({ minimum: 1 }) }) };
    let message = "";
    try {
      prepareCheckedToolArguments(tool, { limit: "1.5" });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(readPlatformRefusalCodeFromText(message)).toBe(TOOL_ARGUMENT_REFUSAL_CODE);
    expect(message).toContain("limit");
  });
});

describe("a value that already has a type its field takes is left alone", () => {
  it.each([
    ["number text in a string field", Type.String(), "50"],
    ["boolean text in a string field", Type.String(), "true"],
    ["JSON text in a string field", Type.String(), '{"a": 1}'],
    ["number text where text is one of the types", Type.Union([Type.Number(), Type.String()]), "1700000000000"],
    ["a fraction in an integer field (refused, never truncated)", Type.Integer(), 1.5],
    ["null in an integer field (refused, never 0)", Type.Integer(), null],
    ["true in a number field (refused, never 1)", Type.Number(), true],
    ["1 in a switch (refused, never true)", Type.Boolean(), 1],
    ["a number in a string field (refused, never text)", Type.String(), 42],
  ])("%s", (_case, field, sent) => {
    expect(read(field, sent)).toBe(sent);
  });
});

describe("the reading goes all the way down", () => {
  const RANGE = Type.Object({ from: Type.Integer(), to: Type.Integer() });

  it.each([
    ["an object's fields", RANGE, { from: "1", to: 3 }, { from: 1, to: 3 }],
    ["an object sent as JSON text, with numbers as text inside", RANGE, '{"from": "1", "to": 3}', { from: 1, to: 3 }],
    ["array items", Type.Array(Type.Integer()), ["1", 2, "3"], [1, 2, 3]],
    ["an array sent as JSON text, with numbers as text inside", Type.Array(Type.Integer()), '[1, "2"]', [1, 2]],
    ["objects in an array", Type.Array(Type.Object({ on: Type.Boolean() })), [{ on: "true" }], [{ on: true }]],
    ["a record's values", Type.Record(Type.String(), Type.Number()), { a: "1", b: 2 }, { a: 1, b: 2 }],
    [
      "additional properties held to a schema",
      Type.Object({}, { additionalProperties: Type.Boolean() }),
      { x: "false" },
      { x: false },
    ],
    ["a tuple's positions", Type.Tuple([Type.Integer(), Type.Boolean()]), ["1", "true"], [1, true]],
  ])("%s", (_case, field, sent, expected) => {
    expect(read(field, sent)).toEqual(expected);
  });

  it("holds a tuple's extra items to additionalItems, and leaves them as sent without it", () => {
    const tuple = { type: "array", items: [{ type: "integer" }, { type: "boolean" }] };

    expect(read({ ...tuple, additionalItems: { type: "integer" } }, ["1", "true", "3", "4"])).toEqual([1, true, 3, 4]);
    expect(read(tuple, ["1", "true", "3"])).toEqual([1, true, "3"]);
  });

  it("leaves a key two patterns take as it came, since which one holds it is unclear", () => {
    const field = { type: "object", patternProperties: { "^n": { type: "integer" }, "^.*$": { type: "boolean" } } };

    expect(read(field, { n1: "1", other: "true" })).toEqual({ n1: "1", other: true });
  });

  it("leaves a field the schema does not declare as it came", () => {
    const parameters = Type.Object({ limit: Type.Integer() });

    expect(readToolArgumentsAsSchemaTypes(parameters, { limit: "2", other: "5" })).toEqual({ limit: 2, other: "5" });
  });
});

describe("a union is read only when exactly one reading fits", () => {
  const TRIGGER = Type.Union([Type.Literal("full"), Type.Object({ percent: Type.Integer() })]);

  it.each([
    ["the object branch, from JSON text", TRIGGER, '{"percent": "50"}', { percent: 50 }],
    ["the literal branch, as sent", TRIGGER, "full", "full"],
    ["a switch among a number and a switch", Type.Union([Type.Integer(), Type.Boolean()]), "true", true],
    ["a number among a number and a switch", Type.Union([Type.Integer(), Type.Boolean()]), "4", 4],
    ["a literal number branch", Type.Union([Type.Literal(1), Type.Literal(2)]), "2", 2],
  ])("%s", (_case, field, sent, expected) => {
    expect(read(field, sent)).toEqual(expected);
  });

  it("leaves a value two branches would read differently as it came", () => {
    const field = Type.Union([
      Type.Object({ a: Type.Integer() }, { required: ["a"] }),
      Type.Object({ b: Type.Boolean() }, { required: ["b"] }),
    ]);
    const sent = { a: "1", b: "true" };

    expect(read(field, sent)).toBe(sent);
  });

  it("leaves text as it came when two branches both read it into something too deep to compare", () => {
    const field = { anyOf: [{ type: "array" }, { type: "array", items: {} }] };
    const deep = "[".repeat(6000) + "]".repeat(6000);

    expect(() => read(field, deep)).not.toThrow();
    expect(read(field, deep)).toBe(deep);
  });

  it("holds JSON text to its branch as afterJsonText leaves it, so a rewritten constant still picks one", () => {
    const field = Type.Union([
      Type.Object({ kind: Type.Literal("new"), n: Type.Integer() }),
      Type.Object({ kind: Type.Literal("other") }),
    ]);
    const afterJsonText = (value: unknown) =>
      (value as { kind?: string }).kind === "old" ? { ...(value as object), kind: "new" } : value;
    const parameters = oneField(field);

    expect(readToolArgumentsAsSchemaTypes(parameters, { value: '{"kind": "old", "n": "2"}' })).toEqual({
      value: '{"kind": "old", "n": "2"}',
    });
    expect(
      readToolArgumentsAsSchemaTypes(parameters, { value: '{"kind": "old", "n": "2"}' }, { afterJsonText }),
    ).toEqual({ value: { kind: "new", n: 2 } });
  });

  it("leaves text no branch reads as it came", () => {
    expect(read(TRIGGER, "half")).toBe("half");
  });

  it("reads JSON text into the branch whose constant it carries", () => {
    const field = Type.Union([
      Type.Object({ kind: Type.Literal("count"), n: Type.Integer() }),
      Type.Object({ kind: Type.Literal("switch"), on: Type.Boolean() }),
    ]);

    expect(read(field, '{"kind": "switch", "on": "true"}')).toEqual({ kind: "switch", on: true });
    expect(read(field, '{"kind": "count", "n": "3"}')).toEqual({ kind: "count", n: 3 });
  });

  it("does not read into a closed branch a key it does not take", () => {
    const field = Type.Union([
      Type.Object({ n: Type.Integer() }, { additionalProperties: false }),
      Type.Object({ n: Type.Integer(), on: Type.Boolean() }),
    ]);

    expect(read(field, { n: "1", on: "true" })).toEqual({ n: 1, on: true });
  });

  it("leaves a value that fits a branch as sent, an optional field given as undefined included", () => {
    const field = Type.Union([
      Type.Object({ a: Type.Optional(Type.Number()), s: Type.String() }),
      Type.Object({ s: Type.Number() }),
    ]);
    const sent = { a: undefined, s: "7" };

    expect(read(field, sent)).toBe(sent);
  });

  it("reads oneOf as anyOf, and every part of allOf", () => {
    const oneOf = { oneOf: [{ type: "integer" }, { type: "null" }] };
    const allOf = Type.Intersect([Type.Object({ a: Type.Integer() }), Type.Object({ b: Type.Boolean() })]);

    expect(read(oneOf, "5")).toBe(5);
    expect(read(allOf, { a: "1", b: "false" })).toEqual({ a: 1, b: false });
  });
});

describe("the call itself", () => {
  const PARAMETERS = Type.Object({ limit: Type.Integer(), nested: Type.Object({ on: Type.Boolean() }) });

  it("comes back by identity when nothing was read, at every depth", () => {
    const sent = { limit: 2, nested: { on: true } };
    const result = readToolArgumentsAsSchemaTypes(PARAMETERS, sent) as typeof sent;

    expect(result).toBe(sent);
    expect(result.nested).toBe(sent.nested);
  });

  it("is never changed in place", () => {
    const sent = Object.freeze({ limit: "2", nested: Object.freeze({ on: "true" }) });

    expect(readToolArgumentsAsSchemaTypes(PARAMETERS, sent)).toEqual({ limit: 2, nested: { on: true } });
    expect(sent).toEqual({ limit: "2", nested: { on: "true" } });
  });

  it("keeps a __proto__ key a key, so a call cannot set the result's prototype", () => {
    const sent = JSON.parse('{"__proto__": {"limit": 9}, "limit": "5"}') as Record<string, unknown>;
    const result = readToolArgumentsAsSchemaTypes(PARAMETERS, sent) as Record<string, unknown>;

    expect(result.limit).toBe(5);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
  });

  it("reads a plain JSON Schema the same way", () => {
    const parameters = {
      type: "object",
      properties: { limit: { type: "integer" }, on: { type: ["boolean", "null"] } },
    };

    expect(readToolArgumentsAsSchemaTypes(parameters, { limit: "3", on: "false" })).toEqual({ limit: 3, on: false });
  });
});
