import { describe, expect, it } from "vitest";

import { isEntityInProject } from "@/hooks/useProjectLinks";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

describe("isEntityInProject", () => {
  it("fails open while membership is loading", () => {
    expect(isEntityInProject(null, "agent-1", "project-1")).toBe(true);
  });

  it("treats missing legacy membership as Default only", () => {
    expect(isEntityInProject({}, "agent-1", DEFAULT_PROJECT_ID)).toBe(true);
    expect(isEntityInProject({}, "agent-1", "project-1")).toBe(false);
  });

  it("supports explicit multi-project membership without implicit Default", () => {
    const membership = { "agent-1": ["project-1", "project-2"] };
    expect(isEntityInProject(membership, "agent-1", "project-1")).toBe(true);
    expect(isEntityInProject(membership, "agent-1", "project-2")).toBe(true);
    expect(isEntityInProject(membership, "agent-1", DEFAULT_PROJECT_ID)).toBe(false);
  });
});
