import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../runtime/assets/skills/delete-project/SKILL.md"),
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

  it("gives every sub-project an outcome before the container is deleted", () => {
    expect(skill).toContain("`project_has_children`");
    expect(skill).toContain("Give each sub-project its own outcome in the proposal");
    expect(skill).toContain("stops getting the Knowledge this project passed on");
  });

  it("forbids direct database and filesystem deletion workarounds", () => {
    expect(skill).toContain("Never substitute raw SQLite or filesystem edits");
  });

  it("clears many projects one call each, found with a compact filtered list and confirmed once", () => {
    expect(skill).toContain("takes one project per call");
    expect(skill).toContain("`name_prefix` or `name_contains`");
    expect(skill).toContain("one confirmation for it");
  });
});
