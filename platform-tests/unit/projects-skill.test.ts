import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../runtime/assets/skills/projects/SKILL.md"),
  "utf-8",
);

describe("projects skill", () => {
  it("reviews related work when moving a chat without blindly moving shared resources", () => {
    expect(skill).toContain("descendant subagent chats");
    expect(skill).toContain("associated jobs or runs");
    expect(skill).toContain("A reference alone does not prove ownership");
    expect(skill).toContain("does not discover or cascade related work automatically");
  });

  it("says a chat's team moves with it", () => {
    expect(skill).toContain("A chat's team moves with it");
    expect(skill).toContain("every helper chat under the same root");
  });

  it("prices the visibility marks so no agent spends the prompt by accident", () => {
    expect(skill).toContain("Visibility is prompt budget");
    expect(skill).toContain("15-30 tokens of every prompt");
    expect(skill).toContain("only the operator can set it");
  });
});
