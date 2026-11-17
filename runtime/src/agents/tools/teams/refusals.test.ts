import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { teamRefusal } from "../../../teams/types.js";
import { isPlatformFaultCode, isPlatformRefusalCode, TOOL_REFUSAL_RESULT_FIELD } from "../tool-refusal.js";
import { sandboxedTeamRefusal, teamStoreRefusal, unknownTeamCallerFault } from "./refusals.js";

/**
 * Every code `TeamRefusalCode` names, read from the store's own source: the
 * union is a type, so there is no value to import, and the refusal census
 * (`tool-refusal.producers.ts`) does not see the codes the tools forward.
 */
function storeRefusalCodes(): string[] {
  const source = readFileSync(new URL("../../../teams/types.ts", import.meta.url), "utf8");
  const union = /export type TeamRefusalCode =([^;]+);/.exec(source)?.[1] ?? "";
  return [...union.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] ?? "");
}

describe("the team tools' refusals", () => {
  it("knows every code the teams store refuses with as a platform refusal", () => {
    const codes = storeRefusalCodes();
    // The control: the union was found and read.
    expect(codes).toContain("team_not_found");
    expect(codes.length).toBeGreaterThanOrEqual(10);
    expect(codes.filter((code) => !isPlatformRefusalCode(code))).toEqual([]);
  });

  it("knows the tools' own codes as platform refusals", () => {
    for (const code of ["team_change_not_allowed", "team_name_taken", "team_not_in_project", "access_denied"]) {
      expect(isPlatformRefusalCode(code), code).toBe(true);
    }
  });

  it("hands a store refusal on as its sentence, marked as a refusal", () => {
    const refused = teamRefusal("team_member_duplicate", "scout is named twice. Name each member once.");
    const result = teamStoreRefusal(refused);
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
      status: "error",
      error: "team_member_duplicate",
      message: "scout is named twice. Name each member once.",
    });
    expect(result.details).toMatchObject({ [TOOL_REFUSAL_RESULT_FIELD]: true });
  });

  it("marks a sandboxed run as a refusal and a run with no agent as a fault", () => {
    expect(sandboxedTeamRefusal().details).toMatchObject({ error: "access_denied", [TOOL_REFUSAL_RESULT_FIELD]: true });
    const fault = unknownTeamCallerFault();
    expect(fault.details).toEqual({ status: "error", error: "no_agent_id", message: expect.any(String) });
    expect(isPlatformFaultCode("no_agent_id")).toBe(true);
  });
});
