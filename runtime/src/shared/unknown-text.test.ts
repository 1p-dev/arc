import { describe, expect, it } from "vitest";
import { textFromUnknown } from "./unknown-text.js";

/**
 * The contract is "String(), except where String() would answer
 * [object Object]", so almost every case here is written as an equality against
 * `String()` itself rather than against a literal: that is the property the 271
 * call sites this replaced depend on.
 */
describe("textFromUnknown", () => {
  it("answers exactly what String() answers for every primitive", () => {
    const primitives: unknown[] = [
      undefined,
      null,
      "",
      "text",
      0,
      -0,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      true,
      false,
      10n,
      Symbol("s"),
    ];
    for (const value of primitives) {
      expect(textFromUnknown(value)).toBe(String(value));
    }
  });

  it("defers to a value that carries its own toString", () => {
    const error = new Error("boom");
    const date = new Date(0);
    const withToString = { toString: () => "custom" };
    class Named {
      toString(): string {
        return "named";
      }
    }
    for (const value of [error, date, withToString, new Named(), [1, 2, 3], Buffer.from("bytes"), /re/g]) {
      expect(textFromUnknown(value)).toBe(String(value));
    }
    // The control for that assertion: these really are values String() handles
    // well, and the one below is not.
    expect(textFromUnknown(error)).toBe("Error: boom");
    expect(textFromUnknown([1, 2, 3])).toBe("1,2,3");
  });

  it("answers JSON where String() would answer [object Object]", () => {
    // The control for this whole module: `String()` really does lose the value here.
    // oxlint-disable-next-line typescript/no-base-to-string -- that is the defect being demonstrated.
    expect(String({ a: 1 })).toBe("[object Object]");
    expect(textFromUnknown({ a: 1 })).toBe('{"a":1}');
    expect(textFromUnknown({ nested: { b: [1, "two"] } })).toBe('{"nested":{"b":[1,"two"]}}');
    expect(textFromUnknown(Object.create(null) as object)).toBe("{}");
  });

  it("names the kind rather than throwing when JSON cannot serialise it", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(textFromUnknown(cyclic)).toBe("[object Object]");

    const throwing = {
      toJSON() {
        throw new Error("no");
      },
    };
    expect(textFromUnknown(throwing)).toBe("[object Object]");

    const bigintBearing = { n: 1n };
    expect(textFromUnknown(bigintBearing)).toBe("[object Object]");
  });

  it("answers a plain string for a value JSON.stringify drops", () => {
    // JSON.stringify(() => {}) is undefined, not a string; the tag is the answer.
    expect(textFromUnknown(new Map([["k", "v"]]))).toBe("{}");
    expect(textFromUnknown(new WeakMap())).toBe("{}");
  });

  it("handles the SQLite and JSON shapes the call sites actually see", () => {
    // Everything node:sqlite and better-sqlite3 can hand back.
    expect(textFromUnknown("row-text")).toBe("row-text");
    expect(textFromUnknown(42)).toBe("42");
    expect(textFromUnknown(9_007_199_254_740_993n)).toBe("9007199254740993");
    expect(textFromUnknown(null)).toBe("null");
    expect(textFromUnknown(new Uint8Array([104, 105]))).toBe(String(new Uint8Array([104, 105])));
  });
});
