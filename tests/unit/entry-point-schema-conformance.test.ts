import { describe, expect, it } from "vitest";

import { validateInputAgainstSchema } from "../../easyclaw/src/gateway/easy-registrations/runtime/flowRunsTool.js";
import { validateEntryPointInput } from "../../flowdown/runtime/js/helpers.mjs";
import { checkEntryPointInput } from "../../flowdown/runtime/js/entry-point-schema.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
 * THE FLIP (chunk 23) added a second physical copy after all: the gateway
 * package cannot climb out of itself (the image ships it compiled, and the
 * no-escape ratchet models exactly that), so easyclaw carries
 * `src/flowdown/entry-point-schema.mjs` and this suite pins it BYTE-IDENTICAL
 * to the runtime's copy -- drift fails here before it can become #584 again.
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

describe("the gateway copy of the Entry Point rule", () => {
  it("is byte-identical to the runtime's", () => {
    const runtime = readFileSync(join(__dirname, "../../flowdown/runtime/js/entry-point-schema.mjs"), "utf8");
    const gateway = readFileSync(join(__dirname, "../../easyclaw/src/flowdown/entry-point-schema.mjs"), "utf8");
    expect(gateway).toBe(runtime);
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
