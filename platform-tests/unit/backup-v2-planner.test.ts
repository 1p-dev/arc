import { describe, expect, it } from "vitest";
import {
  buildImportPlan,
  proposeProjectMappings,
} from "../../runtime/src/backup/planner.js";
import type { MasterManifestV2 } from "../../runtime/src/backup/manifest.js";
import {
  parseProjectSkillEntityId,
  projectSkillEntityId,
} from "../../runtime/src/plugin-sdk/projects.js";

const DEFAULT = "00000000-0000-0000-0000-000000000000";
const FOLD_PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const SOURCE_PROJECT_ID = "10000000-0000-0000-0000-000000000001";
const TARGET_PROJECT_ID = "20000000-0000-0000-0000-000000000002";
const UNRELATED_PROJECT_ID = "30000000-0000-0000-0000-000000000003";
const UNRELATED_TARGET_ID = "40000000-0000-0000-0000-000000000004";
const SECOND_SOURCE_PROJECT_ID = "50000000-0000-0000-0000-000000000005";

function manifest(): MasterManifestV2 {
  return {
    schemaVersion: 2,
    exportId: "export-1",
    partNumber: 1,
    partCount: 1,
    platformVersion: "test",
    createdAt: "2026-07-12T00:00:00.000Z",
    createdBy: {},
    scope: { kind: "project", projectId: SOURCE_PROJECT_ID },
    selection: { jobs: ["job-1"] },
    flags: {
      includeDependencies: true,
      includeWorkspaceFiles: false,
      includeSecrets: false,
    },
    projects: [{
      sourceId: SOURCE_PROJECT_ID,
      name: "Launch",
      description: null,
      isDefault: false,
    }],
    memberships: [
      { sourceProjectId: SOURCE_PROJECT_ID, entityType: "workspace", sourceEntityId: "ws-1" },
      { sourceProjectId: SOURCE_PROJECT_ID, entityType: "job", sourceEntityId: "job-1" },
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
    const sourceDefaultId = "60000000-0000-0000-0000-000000000006";
    const sameId = "70000000-0000-0000-0000-000000000007";
    const differentId = "80000000-0000-0000-0000-000000000008";
    const newId = "90000000-0000-0000-0000-000000000009";
    const targetLaunchId = "a0000000-0000-0000-0000-00000000000a";
    expect(proposeProjectMappings([
      { sourceId: sourceDefaultId, name: "Default Project", description: null, isDefault: true },
      { sourceId: sameId, name: "Exact", description: null, isDefault: false },
      { sourceId: differentId, name: " Launch ", description: null, isDefault: false },
      { sourceId: newId, name: "New", description: null, isDefault: false },
    ], [
      { id: DEFAULT, name: "Default Project" },
      { id: sameId, name: "Renamed target" },
      { id: targetLaunchId, name: "launch" },
    ], DEFAULT)).toEqual([
      { sourceProjectId: sourceDefaultId, status: "automatic", targetProjectId: DEFAULT },
      { sourceProjectId: sameId, status: "automatic", targetProjectId: sameId },
      { sourceProjectId: differentId, status: "suggested", targetProjectId: targetLaunchId },
      {
        sourceProjectId: newId,
        status: "create",
        targetProjectId: newId,
        suggestedName: "New",
      },
    ]);
  });

  it("reports ambiguous normalised-name matches", () => {
    const sourceId = "b0000000-0000-0000-0000-00000000000b";
    const firstId = "c0000000-0000-0000-0000-00000000000c";
    const secondId = "d0000000-0000-0000-0000-00000000000d";
    expect(proposeProjectMappings([
      { sourceId, name: "Launch", description: null, isDefault: false },
    ], [
      { id: firstId, name: "launch" },
      { id: secondId, name: "LAUNCH" },
    ], DEFAULT)).toEqual([{
      sourceProjectId: sourceId,
      status: "ambiguous",
      candidates: [firstId, secondId],
    }]);
  });
});

describe("backup v2 immutable import planning", () => {
  it("rejects a non-canonical target Project mapping before planning", () => {
    expect(() => buildImportPlan({
      manifest: manifest(),
      projectIdMap: { [SOURCE_PROJECT_ID]: "../../outside" },
    })).toThrow("invalid_project_id");
  });

  it("maps v4 Fold connection intent to exactly one local source by UUID", () => {
    const value = manifest();
    value.schemaVersion = 4;
    value.foldSourceConnections = [{
      sourceProjectId: SOURCE_PROJECT_ID,
      foldProjectId: FOLD_PROJECT_ID,
      foldProjectSlug: "launch-knowledge",
      sourceName: "Launch knowledge",
      priority: 7,
    }];

    const plan = buildImportPlan({
      manifest: value,
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
      targetFoldSources: [{ sourceId: "local-fold-source", foldProjectId: FOLD_PROJECT_ID }],
    });

    expect(plan.foldSourceConnections).toEqual([{
      ...value.foldSourceConnections[0],
      targetProjectId: TARGET_PROJECT_ID,
      targetSourceId: "local-fold-source",
    }]);
    expect(plan.warnings).toEqual([]);
  });

  it("does not restore Fold connections for Projects outside a selected archive subset", () => {
    const value = manifest();
    value.schemaVersion = 4;
    value.projects.push({
      sourceId: UNRELATED_PROJECT_ID,
      name: "Unrelated",
      description: null,
      isDefault: false,
    });
    value.memberships.push({
      sourceProjectId: UNRELATED_PROJECT_ID,
      entityType: "workspace",
      sourceEntityId: "ws-unrelated",
    });
    value.entities.push({
      type: "workspace",
      id: "ws-unrelated",
      name: "Unrelated Workspace",
      path: "workspaces/ws-unrelated.json",
      sha256: "",
      bytes: 0,
      deps: [],
      partNumber: 1,
      addedBy: "selection",
    });
    value.foldSourceConnections = [
      {
        sourceProjectId: SOURCE_PROJECT_ID,
        foldProjectId: FOLD_PROJECT_ID,
        foldProjectSlug: "launch-knowledge",
        sourceName: "Launch knowledge",
        priority: 7,
      },
      {
        sourceProjectId: UNRELATED_PROJECT_ID,
        foldProjectId: "22222222-2222-4222-8222-222222222222",
        foldProjectSlug: "unrelated-knowledge",
        sourceName: "Unrelated knowledge",
        priority: 5,
      },
    ];

    const plan = buildImportPlan({
      manifest: value,
      selectedEntityKeys: ["workspace:ws-1"],
      projectIdMap: {
        [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID,
        [UNRELATED_PROJECT_ID]: UNRELATED_TARGET_ID,
      },
      targetFoldSources: [
        { sourceId: "local-launch", foldProjectId: FOLD_PROJECT_ID },
        {
          sourceId: "local-unrelated",
          foldProjectId: "22222222-2222-4222-8222-222222222222",
        },
      ],
    });

    expect(plan.foldSourceConnections).toEqual([
      expect.objectContaining({
        sourceProjectId: SOURCE_PROJECT_ID,
        targetProjectId: TARGET_PROJECT_ID,
        targetSourceId: "local-launch",
      }),
    ]);
    expect(plan.foldSourceConnections).not.toContainEqual(
      expect.objectContaining({ sourceProjectId: UNRELATED_PROJECT_ID }),
    );
  });

  it("warns and skips v4 Fold intent when the local UUID is missing or ambiguous", () => {
    const value = manifest();
    value.schemaVersion = 4;
    value.foldSourceConnections = [{
      sourceProjectId: SOURCE_PROJECT_ID,
      foldProjectId: FOLD_PROJECT_ID,
      foldProjectSlug: "launch-knowledge",
      sourceName: "Launch knowledge",
      priority: 7,
    }];
    const base = {
      manifest: value,
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
    };

    const missing = buildImportPlan(base);
    expect(missing.foldSourceConnections).toEqual([]);
    expect(missing.warnings).toContainEqual(expect.objectContaining({
      code: "fold_source_missing",
      sourceProjectId: SOURCE_PROJECT_ID,
      foldProjectId: FOLD_PROJECT_ID,
      blocking: false,
    }));

    const ambiguous = buildImportPlan({
      ...base,
      targetFoldSources: [
        { sourceId: "local-one", foldProjectId: FOLD_PROJECT_ID },
        { sourceId: "local-two", foldProjectId: FOLD_PROJECT_ID.toUpperCase() },
      ],
    });
    expect(ambiguous.foldSourceConnections).toEqual([]);
    expect(ambiguous.warnings).toContainEqual(expect.objectContaining({
      code: "fold_source_ambiguous",
      sourceProjectId: SOURCE_PROJECT_ID,
      candidateSourceIds: ["local-one", "local-two"],
      blocking: false,
    }));
  });

  it("blocks v4 Fold intent until its Player One project is mapped", () => {
    const value = manifest();
    value.schemaVersion = 4;
    value.foldSourceConnections = [{
      sourceProjectId: SOURCE_PROJECT_ID,
      foldProjectId: FOLD_PROJECT_ID,
      foldProjectSlug: "launch-knowledge",
      sourceName: "Launch knowledge",
      priority: 7,
    }];

    const plan = buildImportPlan({
      manifest: value,
      projectIdMap: {},
      targetFoldSources: [{ sourceId: "local-fold-source", foldProjectId: FOLD_PROJECT_ID }],
    });

    expect(plan.foldSourceConnections).toEqual([]);
    expect(plan.warnings).toContainEqual(expect.objectContaining({
      code: "unmapped_project",
      sourceProjectId: SOURCE_PROJECT_ID,
      foldProjectId: FOLD_PROJECT_ID,
      blocking: true,
    }));
  });

  it("maps a project skill through its owning project without a membership row", () => {
    const value = manifest();
    const sourceId = projectSkillEntityId({
      projectId: SOURCE_PROJECT_ID,
      library: "skills",
      name: "launch-process",
    });
    value.schemaVersion = 3;
    value.selection = { projectSkills: [sourceId] };
    value.memberships = [];
    value.entities = [{
      type: "projectSkill",
      id: sourceId,
      name: "launch-process",
      path: `projectSkills/${SOURCE_PROJECT_ID}/skills/launch-process/SKILL.md`,
      sha256: "",
      bytes: 0,
      deps: [],
      partNumber: 1,
      addedBy: "selection",
      projectSkill: {
        sourceProjectId: SOURCE_PROJECT_ID,
        library: "skills",
        visibility: "search",
      },
    }];

    const plan = buildImportPlan({
      manifest: value,
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
    });

    expect(plan.entityIdMap[`projectSkill:${sourceId}`]).toBe(projectSkillEntityId({
      projectId: TARGET_PROJECT_ID,
      library: "skills",
      name: "launch-process",
    }));
    expect(plan.memberships).toEqual([]);
    expect(plan.foldSourceConnections).toEqual([]);
    expect(plan.warnings).toEqual([]);
  });

  it("blocks same-named project skills when source projects converge on one target", () => {
    const value = manifest();
    const firstId = projectSkillEntityId({
      projectId: SOURCE_PROJECT_ID,
      library: "skills",
      name: "launch-process",
    });
    const secondId = projectSkillEntityId({
      projectId: SECOND_SOURCE_PROJECT_ID,
      library: "skills",
      name: "launch-process",
    });
    value.schemaVersion = 3;
    value.scope = { kind: "allProjects" };
    value.projects.push({
      sourceId: SECOND_SOURCE_PROJECT_ID,
      name: "Second launch",
      description: null,
      isDefault: false,
    });
    value.selection = { projectSkills: [firstId, secondId] };
    value.memberships = [];
    value.entities = [firstId, secondId].map((id) => ({
      type: "projectSkill" as const,
      id,
      name: "launch-process",
      path: `projectSkills/${id}/SKILL.md`,
      sha256: id,
      bytes: 1,
      deps: [],
      partNumber: 1,
      addedBy: "selection" as const,
      projectSkill: {
        sourceProjectId: parseProjectSkillEntityId(id).projectId,
        library: "skills" as const,
        visibility: "search" as const,
      },
    }));

    const plan = buildImportPlan({
      manifest: value,
      projectIdMap: {
        [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID,
        [SECOND_SOURCE_PROJECT_ID]: TARGET_PROJECT_ID,
      },
    });

    expect(plan.warnings).toContainEqual(expect.objectContaining({
      code: "duplicate_target",
      entityKey: `projectSkill:${secondId}`,
      dependencyKey: `projectSkill:${firstId}`,
      targetId: projectSkillEntityId({
        projectId: TARGET_PROJECT_ID,
        library: "skills",
        name: "launch-process",
      }),
      blocking: true,
    }));
  });

  it("adds archive dependencies and rewrites membership ids", () => {
    const plan = buildImportPlan({
      manifest: manifest(),
      selectedEntityKeys: ["job:job-1"],
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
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
    expect(plan.globalLinks).toEqual([]);
  });

  it("maps v5 membership policy and only plans global links for included entities", () => {
    const value = manifest();
    value.schemaVersion = 5;
    value.foldSourceConnections = [];
    value.memberships[0]!.access = "manage";
    value.memberships[1]!.access = "use";
    value.globalLinks = [
      { entityType: "workspace", sourceEntityId: "ws-1", access: "manage" },
      // Simulate a malformed archive reaching the pure planner without the
      // staged-import validation gate.
      { entityType: "job" as never, sourceEntityId: "job-1", access: "use" },
      { entityType: "memory", sourceEntityId: "not-selected", access: "manage" },
    ];

    const plan = buildImportPlan({
      manifest: value,
      selectedEntityKeys: ["job:job-1"],
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
      resolutions: {
        "workspace:ws-1": { operation: "keep", targetId: "existing-ws", linkToProjects: true },
        "job:job-1": { operation: "create", targetId: "new-job" },
      },
    });

    expect(plan.memberships).toEqual([
      expect.objectContaining({ targetEntityId: "existing-ws", access: "manage" }),
      expect.objectContaining({ targetEntityId: "new-job", access: "use" }),
    ]);
    expect(plan.globalLinks).toEqual([
      {
        entityType: "workspace",
        sourceEntityId: "ws-1",
        targetEntityId: "existing-ws",
        access: "manage",
      },
    ]);
  });

  it("does not silently link a kept existing entity", () => {
    const plan = buildImportPlan({
      manifest: manifest(),
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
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
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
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
      projectIdMap: { [SOURCE_PROJECT_ID]: TARGET_PROJECT_ID },
      liveDependencyIdByKey: { "workspace:ws-1": "live-workspace" },
    });

    expect(plan.warnings).toEqual([]);
    expect(plan.entityIdMap["workspace:ws-1"]).toBe("live-workspace");
    expect(plan.entities.map((entity) => entity.sourceKey)).toEqual(["job:job-1"]);
  });
});
