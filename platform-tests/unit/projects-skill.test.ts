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

  it("teaches one parent, three levels, and moving sub-projects before a delete", () => {
    expect(skill).toContain("A project can have one parent, and a tree is at most three levels deep");
    expect(skill).toContain("Default Project as a parent or a child");
    expect(skill).toContain("a project with sub-projects cannot be deleted until they are moved");
    expect(skill).toContain("`parent` (a project id or exact name, or an empty string for top level)");
  });

  it("explains inherited knowledge without promising privacy", () => {
    expect(skill).toContain("Nothing passes up or sideways");
    expect(skill).toContain("never higher than the level above");
    expect(skill).toContain("inherited access works exactly like a direct connection");
    expect(skill).toContain(
      "never tell the operator that a parent, a switched-off item or a removed item keeps information private or separate",
    );
  });

  it("passes project skills down as searchable and loadable only, nearest level first", () => {
    expect(skill).toContain("A sub-project also gets the project skills of every level above it");
    expect(skill).toContain("the nearest level's wins");
    expect(skill).toContain("An inherited skill is never always-loaded or hinted");
    expect(skill).not.toContain("instructions, project skills and the Vault never pass down");
  });

  // Frank, 2026-11-13: projects keep domains apart, but too many get annoying.
  it("weighs a project for a separate domain against too many, and asks before making one", () => {
    expect(skill).toContain("## When a project is worth making");
    expect(skill).toContain("home, work, a hobby, one business, or a group of businesses");
    expect(skill).toContain("Too many projects get in the way");
    expect(skill).toContain("suggest a new project for a genuinely separate domain, and keep related work together in one");
    expect(skill).toContain("Ask the operator before creating one, and never create one unprompted");
  });

  it("prices the visibility marks so no agent spends the prompt by accident", () => {
    expect(skill).toContain("Visibility is prompt budget");
    expect(skill).toContain("15-30 tokens of every prompt");
    expect(skill).toContain("only the operator can set it");
  });
});
