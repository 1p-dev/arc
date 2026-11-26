import { describe, expect, it } from "vitest";
import { GENERIC_ASSIST_DEFINITION, siteAssistDefinitionSchema } from "./schema";

function withSkills(skills: string[]) {
  return { ...GENERIC_ASSIST_DEFINITION, skills };
}

describe("a page assistant's skills", () => {
  it("takes the ui-* page skills and arc-apps, the Apps page's skill", () => {
    expect(siteAssistDefinitionSchema.safeParse(withSkills(["ui-models", "arc-apps"])).success).toBe(true);
  });

  it("takes no other arc- skill, since arcs' skills are not page skills", () => {
    expect(siteAssistDefinitionSchema.safeParse(withSkills(["arc-router"])).success).toBe(false);
    expect(siteAssistDefinitionSchema.safeParse(withSkills(["arc-apps-extra"])).success).toBe(false);
  });
});
