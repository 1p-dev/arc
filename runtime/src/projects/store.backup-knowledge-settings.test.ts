import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mapImportedKnowledgeSettings } from "../backup/import-knowledge-settings.js";
import { validateManifestProjectIds, type MasterManifest } from "../backup/manifest.js";
import type { ImportPlan } from "../backup/planner.js";
import { captureExportProjectGraph } from "../backup/scope.js";
import { addProjectSources, listSources } from "../context-sources/service.js";
import { createManualFoldSource } from "../context-sources/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { readPassOnOffItemIds } from "./knowledge-inheritance.js";
import { exportKnowledgeSettings, setKnowledgeSetting } from "./knowledge-settings.js";
import {
  applyProjectGraph,
  createProject,
  exportProjectsBackupState,
  restoreProjectsBackupState,
  setProjectDefaultWorkspace,
  setProjectLink,
  setSystemAgentIds,
} from "./store.js";

/**
 * Knowledge-inheritance settings travel with both backup formats
 * (private-repo/1p/plans/projects/sections/07-project-parents.md C4): the logical snapshot every import
 * rolls back to, and the portable project graph in an archive and Move by code.
 */

let directory = "";
const FOLD_PROJECT = "00000000-0000-4000-8000-0000000000b1";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-knowledge-settings-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("WORKSPACE_BASE_PATH", join(directory, "workspaces"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function tree() {
  const g1 = createProject({ name: "Northwind Holding" });
  const europe = createProject({ name: "Europe", parentId: g1.id });
  setProjectLink({ projectId: g1.id, entityType: "memory", entityId: "policies", access: "manage" });
  listSources();
  createManualFoldSource({
    id: "fold:market",
    name: "Market data",
    endpointUrl: "https://fold.example.test",
    foldProjectId: FOLD_PROJECT,
    config: { slug: "market" },
  });
  addProjectSources(g1.id, ["fold:market"]);
  setKnowledgeSetting({ projectId: g1.id, itemType: "memory", itemId: "policies", passOn: false });
  setKnowledgeSetting({ projectId: europe.id, itemType: "source", itemId: "fold:market", inheritedAccess: "none" });
  return { g1, europe };
}

describe("knowledge settings in backups", () => {
  it("the logical snapshot round-trips knowledge settings", () => {
    tree();
    const snapshot = exportProjectsBackupState();
    expect(snapshot.knowledgeSettings).toHaveLength(2);
    restoreProjectsBackupState(snapshot);
    expect(exportProjectsBackupState()).toEqual(snapshot);

    // An older snapshot without the section restores every project at the defaults.
    const { knowledgeSettings: _dropped, ...older } = snapshot;
    restoreProjectsBackupState(older);
    expect(exportKnowledgeSettings()).toEqual([]);
  });

  it("a default Workspace switched on survives a restore, and a portable import that sets the default afterwards", () => {
    const { g1 } = tree();
    setProjectLink({ projectId: g1.id, entityType: "workspace", entityId: "g1-files", access: "manage" });
    setProjectDefaultWorkspace(g1.id, "g1-files");
    setKnowledgeSetting({ projectId: g1.id, itemType: "workspace", itemId: "g1-files", passOn: true });
    const snapshot = exportProjectsBackupState();
    expect(snapshot.knowledgeSettings).toContainEqual(
      expect.objectContaining({ projectId: g1.id, itemId: "g1-files", passOn: true, inheritedAccess: null }),
    );
    restoreProjectsBackupState(snapshot);
    expect(exportProjectsBackupState()).toEqual(snapshot);
    expect(readPassOnOffItemIds(g1.id, "workspace").has("g1-files")).toBe(false);

    // import-run.ts applies the graph, settings included, before it records a
    // created project's default Workspace: the switched-on row must not be
    // judged against a default that is not there yet.
    const lisbon = createProject({ name: "Lisbon" });
    applyProjectGraph({
      projects: [],
      memberships: [],
      knowledgeSettings: [
        {
          targetProjectId: lisbon.id,
          itemType: "workspace",
          targetItemId: "lisbon-files",
          passOn: true,
          inheritedAccess: null,
        },
      ],
    });
    setProjectLink({ projectId: lisbon.id, entityType: "workspace", entityId: "lisbon-files", access: "manage" });
    setProjectDefaultWorkspace(lisbon.id, "lisbon-files");
    expect(readPassOnOffItemIds(lisbon.id, "workspace").has("lisbon-files")).toBe(false);
  });

  it("a crafted snapshot's settings are refused before any write", () => {
    tree();
    const snapshot = exportProjectsBackupState();
    const row = snapshot.knowledgeSettings![0];
    const crafted = [
      { ...row, projectId: "../../etc" },
      { ...row, projectId: "11111111-1111-4111-8111-111111111111" },
      { ...row, inheritedAccess: "manage" },
      { ...row, itemType: "agent" },
      { ...row, itemId: "x".repeat(513) },
      { ...row, itemId: "policies\u0000" },
      { ...row, passOn: "yes" },
    ];
    for (const setting of crafted) {
      expect(() => restoreProjectsBackupState({ ...snapshot, knowledgeSettings: [setting as never] })).toThrow();
    }
    expect(exportProjectsBackupState()).toEqual(snapshot);
  });

  it("a portable export carries settings in source ids, a Fold source by its durable project id", () => {
    const { g1, europe } = tree();
    const graph = captureExportProjectGraph({ kind: "allProjects" });
    expect(graph.knowledgeSettings).toEqual(
      expect.arrayContaining([
        { sourceProjectId: g1.id, itemType: "memory", sourceItemId: "policies", passOn: false, inheritedAccess: null },
        {
          sourceProjectId: europe.id,
          itemType: "source",
          sourceItemId: FOLD_PROJECT,
          passOn: true,
          inheritedAccess: "none",
        },
      ]),
    );
  });

  it("a portable import maps settings through the entity map and drops those whose item did not arrive", () => {
    const { g1, europe } = tree();
    const sourceG1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sourceEurope = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const plan = {
      projectIdMap: { [sourceG1]: g1.id, [sourceEurope]: europe.id, "cccccccc-cccc-4ccc-8ccc-cccccccccccc": "nowhere" },
      entities: [
        { sourceKey: "memorySystem:old-policies", targetId: "policies", operation: "create" },
        { sourceKey: "workspace:skipped", targetId: "skipped", operation: "skip" },
      ],
      foldSourceConnections: [{ foldProjectId: FOLD_PROJECT.toUpperCase(), targetSourceId: "fold:market" }],
    } as unknown as Pick<ImportPlan, "projectIdMap" | "entities" | "foldSourceConnections">;
    const mapped = mapImportedKnowledgeSettings(
      [
        {
          sourceProjectId: sourceG1,
          itemType: "memory",
          sourceItemId: "old-policies",
          passOn: false,
          inheritedAccess: null,
        },
        {
          sourceProjectId: sourceEurope,
          itemType: "source",
          sourceItemId: FOLD_PROJECT,
          passOn: true,
          inheritedAccess: "none",
        },
        {
          sourceProjectId: sourceEurope,
          itemType: "workspace",
          sourceItemId: "skipped",
          passOn: false,
          inheritedAccess: null,
        },
        {
          sourceProjectId: sourceEurope,
          itemType: "memory",
          sourceItemId: "never-sent",
          passOn: false,
          inheritedAccess: null,
        },
        {
          sourceProjectId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          itemType: "memory",
          sourceItemId: "old-policies",
          passOn: false,
          inheritedAccess: null,
        },
        {
          sourceProjectId: "__proto__",
          itemType: "memory",
          sourceItemId: "old-policies",
          passOn: false,
          inheritedAccess: null,
        },
      ],
      plan,
      [
        { targetId: g1.id, create: true },
        { targetId: europe.id, create: true },
      ],
    );
    expect(mapped.settings).toEqual([
      { targetProjectId: g1.id, itemType: "memory", targetItemId: "policies", passOn: false, inheritedAccess: null },
      {
        targetProjectId: europe.id,
        itemType: "source",
        targetItemId: "fold:market",
        passOn: true,
        inheritedAccess: "none",
      },
    ]);
    expect(mapped.dropped.map((setting) => setting.itemId)).toEqual([
      "skipped",
      "never-sent",
      "old-policies",
      "old-policies",
    ]);

    const applied = applyProjectGraph({
      projects: [],
      memberships: [],
      knowledgeSettings: [
        ...mapped.settings,
        {
          targetProjectId: europe.id,
          itemType: "source",
          targetItemId: "fold:never-arrived",
          passOn: false,
          inheritedAccess: null,
        },
      ],
    });
    expect(applied.droppedKnowledgeSettings).toEqual([
      { projectId: europe.id, itemType: "source", itemId: "fold:never-arrived" },
    ]);
    expect(
      exportKnowledgeSettings()
        .map((row) => `${row.projectId}:${row.itemId}`)
        .toSorted(),
    ).toEqual([`${g1.id}:policies`, `${europe.id}:fold:market`].toSorted());
  });

  it("an import never loosens the settings of a project that already exists here", () => {
    const { g1, europe } = tree();
    // Europe removed the source it got from Northwind Holding, and Northwind Holding does
    // not pass Policies on. The archive says the opposite for both.
    const before = exportKnowledgeSettings();
    const sourceG1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sourceEurope = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const plan = {
      projectIdMap: { [sourceG1]: g1.id, [sourceEurope]: europe.id },
      entities: [{ sourceKey: "memorySystem:policies", targetId: "policies", operation: "create" }],
      foldSourceConnections: [{ foldProjectId: FOLD_PROJECT, targetSourceId: "fold:market" }],
    } as unknown as Pick<ImportPlan, "projectIdMap" | "entities" | "foldSourceConnections">;
    const mapped = mapImportedKnowledgeSettings(
      [
        {
          sourceProjectId: sourceG1,
          itemType: "memory",
          sourceItemId: "policies",
          passOn: true,
          inheritedAccess: "use",
        },
        {
          sourceProjectId: sourceEurope,
          itemType: "source",
          sourceItemId: FOLD_PROJECT,
          passOn: true,
          inheritedAccess: null,
        },
      ],
      plan,
      [
        { targetId: g1.id, create: false },
        { targetId: europe.id, create: false },
      ],
    );
    // Kept as they are here: neither applied nor reported as dropped.
    expect(mapped).toEqual({ settings: [], dropped: [] });
    applyProjectGraph({ projects: [], memberships: [], knowledgeSettings: mapped.settings });
    expect(exportKnowledgeSettings()).toEqual(before);
  });

  it("the archive boundary refuses a path-like project or a control-character item in the settings section", () => {
    const base = {
      schemaVersion: 7,
      scope: { kind: "allProjects" },
      projects: [],
      memberships: [],
      entities: [],
    } as unknown as MasterManifest;
    const valid = {
      sourceProjectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      itemType: "memory",
      sourceItemId: "policies",
      passOn: false,
      inheritedAccess: null,
    };
    expect(() => validateManifestProjectIds({ ...base, knowledgeSettings: [valid] } as MasterManifest)).not.toThrow();
    for (const setting of [
      { ...valid, sourceProjectId: "../../projects/x" },
      { ...valid, itemType: "job" },
      { ...valid, sourceItemId: "policies\n" },
      { ...valid, inheritedAccess: "manage" },
    ]) {
      expect(() => validateManifestProjectIds({ ...base, knowledgeSettings: [setting] } as never)).toThrow();
    }
    expect(() => validateManifestProjectIds({ ...base, knowledgeSettings: "all" } as never)).toThrow();
  });
});
