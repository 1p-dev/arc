import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../easyclaw/assets/skills/delete-project/SKILL.md"),
  "utf-8",
);

describe("delete-project skill", () => {
  it("requires an itemised plan and explicit confirmation before writes", () => {
    expect(skill).toContain("numbered, itemised proposal");
    expect(skill).toContain("explicit confirmation");
    expect(skill).toContain("before any write");
  });

  it("uses the supported project tools and deletes the container last", () => {
    expect(skill).toContain("`project_get`");
    expect(skill).toContain("`project_membership`");
    expect(skill).toContain("`project_sessions`");
    expect(skill).toContain("`project_admin`");
    expect(skill).toContain("Delete the empty Project container with `project_admin` only after");
  });

  it("forbids direct database and filesystem deletion workarounds", () => {
    expect(skill).toContain("Never substitute raw SQLite or filesystem edits");
  });
});
