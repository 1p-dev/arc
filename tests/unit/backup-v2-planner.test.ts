import { describe, expect, it } from "vitest";
import {
  buildImportPlan,
  proposeProjectMappings,
} from "../../plugin/src/backup/planner.js";
import type { MasterManifestV2 } from "../../plugin/src/backup/manifest.js";

const DEFAULT = "00000000-0000-0000-0000-000000000000";

function manifest(): MasterManifestV2 {
  return {
    schemaVersion: 2,
    exportId: "export-1",
    partNumber: 1,
    partCount: 1,
    platformVersion: "test",
    createdAt: "2026-07-12T00:00:00.000Z",
    createdBy: {},
    scope: { kind: "project", projectId: "source-project" },
    selection: { jobs: ["job-1"] },
    flags: {
      includeDependencies: true,
      includeWorkspaceFiles: false,
      includeSecrets: false,
    },
    projects: [{
      sourceId: "source-project",
      name: "Launch",
      description: null,
      isDefault: false,
    }],
    memberships: [
      { sourceProjectId: "source-project", entityType: "workspace", sourceEntityId: "ws-1" },
      { sourceProjectId: "source-project", entityType: "job", sourceEntityId: "job-1" },
    ],
    entities: [
      {
        type: "workspace",
        id: "ws-1",
        name: "Workspace",
        path: "workspaces/ws-1.json",
        sha256: "",
        bytes: 0,
        deps: [],
        partNumber: 1,
        addedBy: "dependency",
      },
      {
        type: "job",
        id: "job-1",
        name: "Job",
        path: "jobs/job-1.json",
        sha256: "",
        bytes: 0,
        deps: ["workspace:ws-1"],
        partNumber: 1,
        addedBy: "selection",
      },
    ],
    parts: [],
  };
}

describe("backup v2 project mapping", () => {
  it("maps Default Project and exact ids automatically, but only suggests same-name ids", () => {
    expect(proposeProjectMappings([
      { sourceId: "source-default", name: "Default Project", description: null, isDefault: true },
      { sourceId: "same-id", name: "Exact", description: null, isDefault: false },
      { sourceId: "different-id", name: " Launch ", description: null, isDefault: false },
      { sourceId: "new-id", name: "New", description: null, isDefault: false },
    ], [
      { id: DEFAULT, name: "Default Project" },
      { id: "same-id", name: "Renamed target" },
      { id: "target-launch", name: "launch" },
    ], DEFAULT)).toEqual([
      { sourceProjectId: "source-default", status: "automatic", targetProjectId: DEFAULT },
      { sourceProjectId: "same-id", status: "automatic", targetProjectId: "same-id" },
      { sourceProjectId: "different-id", status: "suggested", targetProjectId: "target-launch" },
      {
        sourceProjectId: "new-id",
        status: "create",
        targetProjectId: "new-id",
        suggestedName: "New",
      },
    ]);
  });

  it("reports ambiguous normalised-name matches", () => {
    expect(proposeProjectMappings([
      { sourceId: "source", name: "Launch", description: null, isDefault: false },
    ], [
      { id: "one", name: "launch" },
      { id: "two", name: "LAUNCH" },
    ], DEFAULT)).toEqual([{
      sourceProjectId: "source",
      status: "ambiguous",
      candidates: ["one", "two"],
    }]);
  });
});

describe("backup v2 immutable import planning", () => {
  it("adds archive dependencies and rewrites membership ids", () => {
    const plan = buildImportPlan({
      manifest: manifest(),
      selectedEntityKeys: ["job:job-1"],
      projectIdMap: { "source-project": "target-project" },
      resolutions: {
        "workspace:ws-1": { operation: "keep", targetId: "existing-ws", linkToProjects: true },
        "job:job-1": { operation: "create", targetId: "new-job" },
      },
    });

    expect(plan.entities).toEqual([
      expect.objectContaining({
        sourceKey: "workspace:ws-1",
        targetId: "existing-ws",
        addedBy: "dependency",
      }),
      expect.objectContaining({ sourceKey: "job:job-1", targetId: "new-job", addedBy: "selection" }),
    ]);
    expect(plan.entityIdMap).toMatchObject({
      "workspace:ws-1": "existing-ws",
      "job:job-1": "new-job",
    });
    expect(plan.memberships).toEqual([
      expect.objectContaining({
        entityType: "workspace",
        targetEntityId: "existing-ws",
        mode: "add",
      }),
      expect.objectContaining({ entityType: "job", targetEntityId: "new-job", mode: "set" }),
    ]);
  });

  it("does not silently link a kept existing entity", () => {
    const plan = buildImportPlan({
      manifest: manifest(),
      projectIdMap: { "source-project": "target-project" },
      existingEntityIdByKey: { "workspace:ws-1": "existing-ws" },
      resolutions: {
        "job:job-1": { operation: "skip" },
      },
    });
    expect(plan.memberships).toEqual([]);
  });

  it("blocks missing live or archive dependencies without creating stubs", () => {
    const value = manifest();
    value.entities = value.entities.filter((entity) => entity.type !== "workspace");
    const plan = buildImportPlan({
      manifest: value,
      selectedEntityKeys: ["job:job-1"],
      projectIdMap: { "source-project": "target-project" },
    });
    expect(plan.warnings).toContainEqual({
      code: "missing_dependency",
      entityKey: "job:job-1",
      dependencyKey: "workspace:ws-1",
      blocking: true,
    });
  });

  it("maps a compatible live dependency without importing a duplicate", () => {
    const value = manifest();
    value.entities = value.entities.filter((entity) => entity.type !== "workspace");
    const plan = buildImportPlan({
      manifest: value,
      selectedEntityKeys: ["job:job-1"],
      projectIdMap: { "source-project": "target-project" },
      liveDependencyIdByKey: { "workspace:ws-1": "live-workspace" },
    });

    expect(plan.warnings).toEqual([]);
    expect(plan.entityIdMap["workspace:ws-1"]).toBe("live-workspace");
    expect(plan.entities.map((entity) => entity.sourceKey)).toEqual(["job:job-1"]);
  });
});
