import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../easyclaw/assets/skills/projects/SKILL.md"),
  "utf-8",
);

describe("projects skill", () => {
  it("reviews related work when moving a chat without blindly moving shared resources", () => {
    expect(skill).toContain("descendant subagent chats");
    expect(skill).toContain("associated jobs or runs");
    expect(skill).toContain("A reference alone does not prove ownership");
    expect(skill).toContain("does not discover or cascade related work automatically");
  });
});
