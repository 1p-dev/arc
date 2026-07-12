import { describe, expect, it } from "vitest";

import { filterEntitiesForProject, isEntityInProject } from "@/hooks/useProjectLinks";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

describe("isEntityInProject", () => {
  it("fails open while membership is loading", () => {
    expect(isEntityInProject(null, "agent-1", "project-1")).toBe(true);
  });

  it("treats missing legacy membership as Default Project only", () => {
    expect(isEntityInProject({}, "agent-1", DEFAULT_PROJECT_ID)).toBe(true);
    expect(isEntityInProject({}, "agent-1", "project-1")).toBe(false);
  });

  it("supports explicit multi-project membership without implicit Default Project", () => {
    const membership = { "agent-1": ["project-1", "project-2"] };
    expect(isEntityInProject(membership, "agent-1", "project-1")).toBe(true);
    expect(isEntityInProject(membership, "agent-1", "project-2")).toBe(true);
    expect(isEntityInProject(membership, "agent-1", DEFAULT_PROJECT_ID)).toBe(false);
  });
});

describe("filterEntitiesForProject", () => {
  const entities = [{ id: "system" }, { id: "alpha" }, { id: "beta" }];

  it("keeps only agents linked to the selected project", () => {
    const membership = {
      system: ["project-a", "project-b"],
      alpha: ["project-a"],
      beta: ["project-b"],
    };
    expect(filterEntitiesForProject(entities, membership, true, "project-a"))
      .toEqual([{ id: "system" }, { id: "alpha" }]);
  });

  it("fails open while membership loads and when projects are disabled", () => {
    expect(filterEntitiesForProject(entities, null, true, "project-a")).toEqual(entities);
    expect(filterEntitiesForProject(entities, {}, false, "project-a")).toEqual(entities);
  });
});
