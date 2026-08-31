import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../easyclaw/assets/skill-data/heal-projects/SKILL.md"),
  "utf-8",
);
const healRouter = readFileSync(
  join(__dirname, "../../easyclaw/assets/skills/heal/SKILL.md"),
  "utf-8",
);

describe("heal-projects skill", () => {
  it("repairs required main and System membership through the supported action", () => {
    expect(skill).toContain('project_admin({ action: "repair_defaults" })');
    expect(skill).toContain("idempotent");
    expect(skill).toContain("only required tags, membership and owner-resource setup");
    expect(skill).toContain("checks core primary Memory setup");
    expect(skill).toContain("without separate project links");
  });

  it("diagnoses linked Memory recall through effective context and durable binding", () => {
    expect(skill).toContain("`context_connections`");
    expect(skill).toContain("bounded preview");
    expect(skill).toContain("missing or stale Fold");
    expect(skill).toContain("narrow `context_search`");
  });

  it("repairs a wrongly assigned job as a one-project reassignment", () => {
    expect(skill).toContain("Jobs and scheduled tasks have one project");
    expect(skill).toContain("`project_membership`");
    expect(skill).toContain("reassigns");
  });

  it("is routed from heal and forbids raw state edits", () => {
    expect(healRouter).toContain("`heal-projects`");
    expect(skill).toContain("Never repair project state with raw SQLite or filesystem edits");
  });

  it("checks project skill scope after a chat move", () => {
    expect(skill).toContain("inspect `project_skills`");
    expect(skill).toContain("re-load the destination project");
    expect(skill).toContain("skills before judging behaviour");
    expect(skill).toContain("`project_skills_admin`");
  });
});
