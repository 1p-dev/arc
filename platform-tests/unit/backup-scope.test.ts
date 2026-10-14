import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  addProjectFoldSource,
  createManualFoldSource,
} from "../../runtime/src/plugin-sdk/context-sources.js";
import { createProject } from "../../runtime/src/plugin-sdk/projects.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { listSources } from "../../runtime/src/context-sources/service.js";

import {
  captureExportProjectGraph,
  eligibleIdsByEntityType,
  filterGraphToExportedEntities,
  validateExportScope,
  validateSelectionAgainstProjectGraph,
  type ExportProjectGraph,
} from "../../runtime/src/backup/scope.js";

const graph: ExportProjectGraph = {
  projects: [
    {
      sourceId: "project-a",
      name: "A",
      description: null,
      defaultWorkspaceSourceId: null,
      isDefault: false,
    },
  ],
  memberships: [
    { sourceProjectId: "project-a", entityType: "agent", sourceEntityId: "agent-a", access: "use" },
    {
      sourceProjectId: "project-a",
      entityType: "workspace",
      sourceEntityId: "workspace-a",
      access: "manage",
    },
  ],
  globalLinks: [
    { entityType: "memory", sourceEntityId: "memory-global", access: "use" },
    { entityType: "workspace", sourceEntityId: "workspace-outside", access: "manage" },
  ],
  foldSourceConnections: [],
};

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-scope-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  listSources();
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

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
      workspace: new Set(["workspace-a", "workspace-outside"]),
      memorySystem: new Set(["memory-global"]),
    });
  });

  it("keeps policies while filtering project and global links to exported entities", () => {
    const filtered = filterGraphToExportedEntities(graph, [
      { type: "workspace", id: "workspace-a" },
      { type: "memorySystem", id: "memory-global" },
    ]);
    expect(filtered.memberships).toEqual([
      expect.objectContaining({ sourceEntityId: "workspace-a", access: "manage" }),
    ]);
    expect(filtered.globalLinks).toEqual([
      { entityType: "memory", sourceEntityId: "memory-global", access: "use" },
    ]);
  });

  it("captures direct Fold edges for selected projects without local connection details", () => {
    const selected = createProject({ name: "Selected" });
    const outside = createProject({ name: "Outside" });
    createManualFoldSource({
      id: "local-selected-source",
      name: "Selected knowledge",
      endpointUrl: "https://origin-fold.invalid",
      foldProjectId: "11111111-1111-4111-8111-111111111111",
      config: {
        slug: "selected-knowledge",
        url: "https://origin-fold.invalid",
        rootPath: "C:/private/source",
        tokenVar: "ORIGIN_FOLD_TOKEN",
      },
    });
    createManualFoldSource({
      id: "local-outside-source",
      name: "Outside knowledge",
      endpointUrl: "https://outside.invalid",
      foldProjectId: "22222222-2222-4222-8222-222222222222",
      config: {
        projectId: "22222222-2222-4222-8222-222222222222",
        slug: "outside-knowledge",
        url: "https://outside.invalid",
        tokenVar: "OUTSIDE_FOLD_TOKEN",
      },
    });
    createManualFoldSource({
      id: "stale-manual-workspace-source",
      name: "Workspace-owned knowledge",
      endpointUrl: "https://workspace.invalid",
      foldProjectId: "33333333-3333-4333-8333-333333333333",
      config: { slug: "workspace-owned-knowledge" },
    });
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO workspaces (
      id, slug, name, description, localPath, isDefault, createdAt, updatedAt,
      kind, foldProjectId
    ) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, 'workspace', ?)`)
      .run(
        "workspace-owned",
        "workspace-owned",
        "Workspace owned",
        join(directory, "workspace-owned"),
        now,
        now,
        "33333333-3333-4333-8333-333333333333",
      );
    addProjectFoldSource(selected.id, "local-selected-source", 7);
    addProjectFoldSource(selected.id, "stale-manual-workspace-source", 6);
    addProjectFoldSource(outside.id, "local-outside-source", 5);

    const captured = captureExportProjectGraph({ kind: "project", projectId: selected.id });

    expect(captured.foldSourceConnections).toEqual([{
      sourceProjectId: selected.id,
      foldProjectId: "11111111-1111-4111-8111-111111111111",
      foldProjectSlug: "selected-knowledge",
      sourceName: "Selected knowledge",
      priority: 7,
    }]);
    const serialized = JSON.stringify(captured.foldSourceConnections);
    expect(serialized).not.toContain("local-selected-source");
    expect(serialized).not.toContain("origin-fold");
    expect(serialized).not.toContain("private/source");
    expect(serialized).not.toContain("ORIGIN_FOLD_TOKEN");
    expect(serialized).not.toContain("Workspace-owned knowledge");
    expect(captureExportProjectGraph({ kind: "global" }).foldSourceConnections).toEqual([]);
  });
});
