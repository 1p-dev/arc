import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { AccountUsedForRowSchema } from "./agents-models-skills.js";

describe("a Used for row", () => {
  const row = { kind: "embedding", place: "routable", routable: true, phrase: "pay_per_use", canBill: true };

  it("may name the models the operator turned off for the kind", () => {
    expect(Value.Check(AccountUsedForRowSchema, row)).toBe(true);
    expect(Value.Check(AccountUsedForRowSchema, { ...row, turnedOff: ["openai/one"] })).toBe(true);
    expect(Value.Check(AccountUsedForRowSchema, { ...row, turnedOff: "openai/one" })).toBe(false);
  });
});
