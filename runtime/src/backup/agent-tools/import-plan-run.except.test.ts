import { describe, expect, it } from "vitest";
import { checkExceptKeys } from "./import-plan-run.js";

describe("checkExceptKeys", () => {
  it("keeps <type>:<id> in backticks in the refusal, so chat rendering does not eat it", () => {
    let message = "";
    try {
      checkExceptKeys(["chat"], new Set(["chat:agent:main:chat:1"]));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("exact `<type>:<id>`");
  });

  it("accepts a key the archive holds", () => {
    expect(() => checkExceptKeys(["chat:agent:main:chat:1"], new Set(["chat:agent:main:chat:1"]))).not.toThrow();
  });
});
