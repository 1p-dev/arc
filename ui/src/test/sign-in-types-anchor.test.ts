import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SIGN_IN_CREDENTIAL_TYPES } from "@/components/modelProviders";

/**
 * Which credential types are a sign-in is a runtime canon fact
 * (`SIGN_IN_CREDENTIAL_TYPES` in runtime/src/canon/account-plan.ts): on a
 * provider whose catalogue says a sign-in is a plan, those accounts serve on
 * the plan and their turns cost $0. The UI cannot import the canon, so it keeps
 * a copy, and this pins the copy to the runtime's own source so the two cannot
 * drift apart.
 */
describe("the UI's sign-in credential types, anchored to the runtime canon", () => {
  it("lists exactly the canon's types", () => {
    const path = resolve(process.cwd(), "..", "runtime/src/canon/account-plan.ts");
    expect(existsSync(path), "runtime/src/canon/account-plan.ts has moved: re-point this anchor").toBe(true);
    const source = readFileSync(path, "utf8");
    const declared = source.match(/export const SIGN_IN_CREDENTIAL_TYPES = \[([^\]]*)\] as const;/);
    expect(declared, "the canon no longer declares SIGN_IN_CREDENTIAL_TYPES as a literal list").not.toBeNull();
    const canon = [...declared![1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect([...SIGN_IN_CREDENTIAL_TYPES].sort()).toEqual(canon.sort());
  });
});
