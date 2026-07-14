import { describe, expect, it } from "vitest";

import {
  eligibleIdsByEntityType,
  validateExportScope,
  validateSelectionAgainstProjectGraph,
  type ExportProjectGraph,
} from "../../plugin/src/backup/scope.js";

const graph: ExportProjectGraph = {
  projects: [
    { sourceId: "project-a", name: "A", description: null, isDefault: false },
  ],
  memberships: [
    { sourceProjectId: "project-a", entityType: "agent", sourceEntityId: "agent-a" },
    { sourceProjectId: "project-a", entityType: "workspace", sourceEntityId: "workspace-a" },
  ],
};

describe("backup V2 export scope", () => {
  it("rejects global/project selection mixing and legacy snapshots", () => {
    expect(() => validateExportScope(
      { kind: "global" },
      { agents: ["agent-a"], skills: ["shared"] },
    )).toThrow(/requires a project scope/i);
    expect(() => validateExportScope(
      { kind: "project", projectId: "project-a" },
      { skills: ["shared"] },
    )).toThrow(/requires global scope/i);
    expect(() => validateExportScope(
      { kind: "global" },
      { projectSkills: "all" },
    )).toThrow(/requires a project scope/i);
    expect(() => validateExportScope(
      { kind: "allProjects" },
      { projects: "all" },
    )).toThrow(/legacy Projects snapshots/i);
  });

  it("rejects crafted out-of-scope ids server-side", () => {
    expect(() => validateSelectionAgainstProjectGraph(
      { agents: ["agent-outside"] },
      graph,
    )).toThrow(/outside the selected project scope/i);
    expect(validateSelectionAgainstProjectGraph(
      { agents: ["agent-a"], workspaces: "all" },
      graph,
    ).agent).toEqual(new Set(["agent-a"]));
  });

  it("maps only stored project memberships to backup entity ids", () => {
    expect(eligibleIdsByEntityType(graph)).toMatchObject({
      agent: new Set(["agent-a"]),
      workspace: new Set(["workspace-a"]),
    });
  });
});
