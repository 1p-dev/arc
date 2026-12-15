import { describe, expect, it } from "vitest";

import { validateInputAgainstSchema } from "../../runtime/src/gateway/player-one-registrations/runtime/flowRunsTool.js";
import { validateEntryPointInput } from "../../runtime/assets/flowdown/runtime/js/helpers.mjs";
import * as flowRuntimeRule from "../../runtime/assets/flowdown/runtime/js/entry-point-schema.mjs";
import * as gatewayRule from "../../runtime/src/flowdown/entry-point-schema.mjs";

const { checkEntryPointInput } = flowRuntimeRule;

/**
 * #584: the RPC gate, the artifact runtime and the UI prompt must agree about
 * what an Entry Point input is, because they are the same rule.
 *
 * They are one implementation now, so this cannot catch drift between them --
 * it catches the day someone adds a second path, which is how the drift it was
 * written for started. Every case runs against BOTH entry points; a case that
 * only ever ran against one would prove the thing that was already true.
 *
 * On the code before this change, the `default` cases fail: the artifact
 * applied schema defaults and the RPC did not, so the same input was two
 * different inputs depending on which validator saw it first.
 *
 * THE FLIP (chunk 23) added a second physical copy after all: the runtime
 * package cannot climb out of itself (the image ships it compiled, and the
 * no-escape ratchet models exactly that), so runtime carries
 * `src/flowdown/entry-point-schema.mjs` -- and this suite pins the two copies
 * together so drift fails here before it can become #584 again.
 *
 * That pin USED to read both files as text and demand they were byte-identical.
 * A source-text pin is coupled to whatever last formatted the file: the runtime
 * copy is inside `runtime/`, the flow runtime's copy is not, so the 120-column
 * oxfmt sweep reflowed one of them and the linter's safe-fix sweep (9bd964e96)
 * added `curly` braces to it as well. Both left the rule behaving identically
 * and the pin red. Re-pinning the new bytes would only re-arm the trap for the
 * next sweep, so the pin now asserts what actually has to hold -- the same
 * exported names, and the same answer on every case -- read through the
 * modules' exports instead of their source text.
 */

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["headcount"],
  properties: {
    headcount: { type: "integer", minimum: 1, maximum: 500 },
    menuTier: { type: "string", enum: ["standard", "premium"], default: "standard" },
    note: { type: "string", minLength: 1, maxLength: 20 },
    invitees: { type: "array", items: { type: "string" }, minItems: 1, uniqueItems: true },
  },
};

type Case = { name: string; input: Record<string, unknown>; accept: boolean; says?: RegExp };

const CASES: Case[] = [
  { name: "a valid input", input: { headcount: 4 }, accept: true },
  { name: "a missing required field", input: {}, accept: false, says: /missing required field "headcount"/ },
  { name: "a wrong type", input: { headcount: "four" }, accept: false, says: /expected type integer/ },
  { name: "a non-integer number", input: { headcount: 2.5 }, accept: false, says: /expected type integer/ },
  { name: "an unknown field", input: { headcount: 4, extra: 1 }, accept: false, says: /unknown field "extra"/ },
  // The four keywords #584 found declared and enforced nowhere.
  { name: "a value outside the enum", input: { headcount: 4, menuTier: "gold" }, accept: false, says: /must be one of/ },
  { name: "a number under minimum", input: { headcount: 0 }, accept: false, says: /at least 1/ },
  { name: "a number over maximum", input: { headcount: 501 }, accept: false, says: /at most 500/ },
  { name: "a string under minLength", input: { headcount: 4, note: "" }, accept: false, says: /must not be empty/ },
  { name: "a string over maxLength", input: { headcount: 4, note: "x".repeat(21) }, accept: false, says: /at most 20 characters/ },
  { name: "an array under minItems", input: { headcount: 4, invitees: [] }, accept: false, says: /at least 1 item/ },
  { name: "an array with duplicates", input: { headcount: 4, invitees: ["a", "a"] }, accept: false, says: /must not contain duplicates/ },
  { name: "an array with a wrongly typed item", input: { headcount: 4, invitees: [1] }, accept: false, says: /invitees"\[0\] expected type string/ },
  { name: "an enum value that is allowed", input: { headcount: 4, menuTier: "premium" }, accept: true },
];

const TYPE_MATRIX_VALUES: unknown[] = [
  null,
  undefined,
  "",
  "text",
  0,
  1,
  2.5,
  Number.NaN,
  true,
  false,
  [],
  ["a"],
  {},
  { a: 1 },
];
const TYPE_MATRIX_TYPES = ["string", "number", "integer", "boolean", "array", "object", "null", "future-keyword"];

describe("the gateway copy of the Entry Point rule", () => {
  it("exports the same names as the flow runtime's copy", () => {
    expect(Object.keys(gatewayRule).toSorted()).toEqual(Object.keys(flowRuntimeRule).toSorted());
    expect(Object.keys(gatewayRule).toSorted()).toEqual([
      "checkEntryPointInput",
      "entryPointActualType",
      "entryPointMatchesType",
    ]);
  });

  it("answers identically on every conformance case, errors and defaults included", () => {
    for (const c of CASES) {
      expect(gatewayRule.checkEntryPointInput(c.input, SCHEMA), c.name).toEqual(
        flowRuntimeRule.checkEntryPointInput(c.input, SCHEMA),
      );
    }
  });

  it("reports the same actual type and type match for every value/type pair", () => {
    for (const value of TYPE_MATRIX_VALUES) {
      expect(gatewayRule.entryPointActualType(value)).toBe(flowRuntimeRule.entryPointActualType(value));
      for (const type of TYPE_MATRIX_TYPES) {
        expect(gatewayRule.entryPointMatchesType(value, type), `${String(value)} as ${type}`).toBe(
          flowRuntimeRule.entryPointMatchesType(value, type),
        );
      }
    }
  });

  /**
   * The control. Without it the three cases above would pass just as happily if
   * the two imports resolved to ONE module, which is the failure mode a copy pin
   * has: it proves the comparison can see a difference.
   */
  it("control: the comparison is between two distinct modules", () => {
    expect(gatewayRule.checkEntryPointInput).not.toBe(flowRuntimeRule.checkEntryPointInput);
    expect(gatewayRule.checkEntryPointInput({}, SCHEMA)).not.toEqual(
      flowRuntimeRule.checkEntryPointInput({ headcount: 4 }, SCHEMA),
    );
  });
});

describe("the RPC gate and the artifact runtime answer the same way", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const rpc = validateInputAgainstSchema(c.input, SCHEMA);
      let artifactAccepted = true;
      let artifactMessage = "";
      try {
        validateEntryPointInput(c.input, SCHEMA);
      } catch (err) {
        artifactAccepted = false;
        artifactMessage = err instanceof Error ? err.message : String(err);
      }

      expect(rpc.ok, `RPC on "${c.name}"`).toBe(c.accept);
      expect(artifactAccepted, `artifact on "${c.name}"`).toBe(c.accept);

      if (!c.accept && c.says) {
        expect(rpc.ok === false && rpc.errors.join("; ")).toMatch(c.says);
        expect(artifactMessage).toMatch(c.says);
      }
    });
  }

  it("applies schema defaults in ONE place, so both see the same input", () => {
    // Fails on the code before #584: the artifact filled `menuTier` and the RPC
    // did not, so a schema with a default meant two different inputs.
    const checked = checkEntryPointInput({ headcount: 4 }, SCHEMA);
    expect(checked.ok && checked.value).toEqual({ headcount: 4, menuTier: "standard" });
    expect(validateEntryPointInput({ headcount: 4 }, SCHEMA)).toEqual({
      headcount: 4,
      menuTier: "standard",
    });
  });

  it("does not overwrite a value the caller supplied with the default", () => {
    const checked = checkEntryPointInput({ headcount: 4, menuTier: "premium" }, SCHEMA);
    expect(checked.ok && checked.value.menuTier).toBe("premium");
  });

  it("reports the wrong type alone, without piling the value checks on top", () => {
    // A number that should be a string is one problem, not three: telling the
    // reader it "must be one of ..." as well sends them at the wrong thing.
    const checked = checkEntryPointInput({ headcount: 4, menuTier: 7 }, SCHEMA);
    expect(checked.ok).toBe(false);
    expect(checked.ok === false && checked.errors).toHaveLength(1);
    expect(checked.ok === false && checked.errors[0]).toMatch(/expected type string/);
  });
});
