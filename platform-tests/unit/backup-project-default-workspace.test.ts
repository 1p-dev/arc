import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, orchestrationDataDir as dataDir, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests, sqlParams } from "../../runtime/src/player-one-db/orchestration-store.js";
import { startExport } from "../../runtime/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  planImport,
  previewImport,
} from "../../runtime/src/backup/import.js";
import type { MasterManifestV6 } from "../../runtime/src/backup/manifest.js";
import { settledBackgroundWork, startPreview } from "../../runtime/src/backup/import-background.js";
import { getExport, getImport } from "../../runtime/src/backup/registry.js";
import { indexZipEntries, openStagedPartZip } from "../../runtime/src/backup/import-archive.js";
import type {
  ExportScope,
  Selection,
} from "../../runtime/src/backup/manifest.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  deleteProject,
  getProject,
  getProjectLink,
  setProjectDefaultWorkspace,
  setProjectLink,
} from "player-one/plugin-sdk/projects";

let directory = "";
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-project-default-workspace-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspace-base");
  setDbPathForTests(join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

function insertStandaloneWorkspace(id: string, name: string): void {
  const now = new Date().toISOString();
  const localPath = join(directory, "workspaces", id);
  mkdirSync(localPath, { recursive: true });
  getDb().prepare(
    `INSERT INTO workspaces
       (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
     VALUES (?, ?, ?, NULL, ?, 0, NULL, 'workspace', ?, ?)`,
  ).run(...sqlParams(id, id, name, localPath, now, now));
}

function insertAgentWorkspace(id: string, name: string, agentId: string): void {
  const now = new Date().toISOString();
  const localPath = join(directory, "workspaces", id);
  mkdirSync(localPath, { recursive: true });
  getDb().prepare(
    `INSERT INTO workspaces
       (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
     VALUES (?, ?, ?, NULL, ?, 0, ?, 'agent', ?, ?)`,
  ).run(...sqlParams(id, id, name, localPath, agentId, now, now));
}

function bindWorkspaceToMemorySpace(workspaceId: string): void {
  const workspace = getDb().prepare(
    "SELECT localPath FROM workspaces WHERE id = ?",
  ).get(workspaceId) as { localPath: string };
  const now = new Date().toISOString();
  getDb().prepare(
    `INSERT INTO memory_systems
       (slug, workspace_path, system_root, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(...sqlParams(
    "owned-memory",
    workspace.localPath,
    join(workspace.localPath, "memories", "owned-memory"),
    now,
    now,
  ));
}

function runScopedExport(
  scope: ExportScope,
  selection: Selection,
  includeWorkspaceFiles = false,
  includeDependencies = true,
): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection,
      scope,
      flags: {
        includeDependencies,
        includeWorkspaceFiles,
        includeSecrets: false,
      },
      actor: "tester",
      platformVersion: "test",
      onComplete: (record) => {
        if (record.status === "ready") resolve(record);
        else reject(new Error(record.error ?? "Project export failed"));
      },
    });
  });
}

function runExport(projectId: string, workspaceId: string): Promise<ExportRecord> {
  return runScopedExport(
    { kind: "project", projectId },
    { workspaces: [workspaceId] },
  );
}

function readExportManifest(record: ExportRecord): MasterManifestV6 {
  const exportDirectory = join(dataDir(), "backups", "exports", record.id);
  const sidecar = readdirSync(exportDirectory).find((name) =>
    name.endsWith(".master-manifest.json")
  );
  return JSON.parse(
    readFileSync(join(exportDirectory, sidecar!), "utf-8"),
  ) as MasterManifestV6;
}

/** Every entry name in an export's parts. */
async function exportEntryNames(record: ExportRecord): Promise<string[]> {
  const exportDirectory = join(dataDir(), "backups", "exports", record.id);
  const names: string[] = [];
  for (const part of readdirSync(exportDirectory).filter((name) => name.startsWith("export-") && name.endsWith(".zip"))) {
    const zipfile = await openStagedPartZip(join(exportDirectory, part), "listing");
    try {
      names.push(...(await indexZipEntries(zipfile)).keys());
    } finally {
      zipfile.close();
    }
  }
  return names.toSorted();
}

async function stageExport(record: ExportRecord): Promise<string> {
  const exportDirectory = join(dataDir(), "backups", "exports", record.id);
  const importRecord = createImportRecord("tester");
  const staging = importStagingDir(importRecord.id);
  for (const part of readdirSync(exportDirectory).filter(
    (name) => name.startsWith("export-") && name.endsWith(".zip"),
  )) {
    const destination = join(staging, part);
    copyFileSync(join(exportDirectory, part), destination);
    await onPartUploaded(importRecord.id, destination, part);
  }
  return importRecord.id;
}

function installLegacyV5Manifest(record: ExportRecord, importId: string): void {
  const exportDirectory = join(dataDir(), "backups", "exports", record.id);
  const sidecar = readdirSync(exportDirectory).find((name) =>
    name.endsWith(".master-manifest.json")
  );
  if (!sidecar) throw new Error("export master manifest not found");
  // Omit, not intersect: `6 & number` is `6`, so an intersection cannot widen
  // the literal this fixture has to downgrade.
  const manifest = readExportManifest(record) as Omit<MasterManifestV6, "schemaVersion"> & {
    schemaVersion: number;
    projects: MasterManifestV6["projects"];
  };
  manifest.schemaVersion = 5;
  for (const project of manifest.projects) delete (project as { defaultWorkspaceSourceId?: string | null }).defaultWorkspaceSourceId;
  writeFileSync(
    join(importStagingDir(importId), sidecar),
    JSON.stringify(manifest, null, 2),
  );
}

describe("Project default Workspace backup", () => {
  it("restores a default through the reviewed Workspace mapping", async () => {
    const project = createProject({ name: "Portable Project" });
    insertStandaloneWorkspace("source-workspace", "Source Workspace");
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "source-workspace",
      access: "manage",
    });
    setProjectDefaultWorkspace(project.id, "source-workspace");

    const exported = await runExport(project.id, "source-workspace");
    const manifest = readExportManifest(exported);
    expect(manifest.schemaVersion).toBe(7);
    expect(manifest.projects[0]?.defaultWorkspaceSourceId).toBe("source-workspace");

    const importId = await stageExport(exported);
    deleteProject(project.id);
    getDb().prepare("DELETE FROM workspaces WHERE id = ?").run("source-workspace");
    insertStandaloneWorkspace("target-workspace", "Target Workspace");

    await previewImport(importId);
    const resolution = {
      perEntity: {},
      missingDeps: "abort" as const,
      entityIdMap: { "workspace:source-workspace": "target-workspace" },
      linkExistingToProjects: ["workspace:source-workspace"],
    };
    const plan = planImport(importId, resolution);
    expect(plan?.projectDefaultWorkspaces).toEqual([{
      sourceProjectId: project.id,
      targetProjectId: project.id,
      sourceWorkspaceId: "source-workspace",
      targetWorkspaceId: "target-workspace",
    }]);

    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    expect(getProject(project.id)?.defaultWorkspaceId).toBe("target-workspace");
    expect(getProjectLink(project.id, "workspace", "target-workspace")?.access).toBe("manage");
  });

  it("creates a project whose items are all here already and kept, with its default Workspace, adding none of the rest", async () => {
    // Live on the test instance, 2026-10-01: with the members already here and
    // "add to project" left unticked, the review said the project "Will be
    // created", the import finished, and no project existed.
    const project = createProject({ name: "Launch" });
    insertStandaloneWorkspace("launch-home", "Launch Home");
    insertStandaloneWorkspace("launch-notes", "Launch Notes");
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "launch-home", access: "manage" });
    setProjectDefaultWorkspace(project.id, "launch-home");
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "launch-notes", access: "use" });
    const exported = await runScopedExport(
      { kind: "project", projectId: project.id },
      { workspaces: ["launch-home", "launch-notes"] },
    );
    const importId = await stageExport(exported);
    // The project goes; its Workspaces stay here, re-homed into Default Project.
    deleteProject(project.id);
    expect(getProject(project.id)).toBeNull();
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "launch-notes")).not.toBeNull();

    await previewImport(importId);
    // The merge review's defaults: keep what is here, add nothing to the project.
    const resolution = { perEntity: {}, missingDeps: "abort" as const };
    const plan = planImport(importId, resolution);
    expect(plan?.entities.map((entity) => [entity.sourceKey, entity.operation]).toSorted()).toEqual([
      ["workspace:launch-home", "keep"],
      ["workspace:launch-notes", "keep"],
    ]);

    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    expect(getProject(project.id)).toMatchObject({ name: "Launch", defaultWorkspaceId: "launch-home" });
    // What the review is told: the plan creates it.
    expect(plan?.projects).toEqual([{ sourceProjectId: project.id, targetProjectId: project.id, create: true }]);
    expect(getProjectLink(project.id, "workspace", "launch-home")?.access).toBe("manage");
    // Kept and not added: only its home is part of the project itself.
    expect(getProjectLink(project.id, "workspace", "launch-notes")).toBeNull();
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "launch-notes")).not.toBeNull();
  });

  it("creates a project with no home Workspace whose items are all here already and kept", async () => {
    const project = createProject({ name: "Homeless" });
    insertStandaloneWorkspace("homeless-notes", "Homeless Notes");
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "homeless-notes", access: "use" });
    const exported = await runScopedExport({ kind: "project", projectId: project.id }, { workspaces: ["homeless-notes"] });
    expect(readExportManifest(exported).projects[0]?.defaultWorkspaceSourceId ?? null).toBeNull();
    const importId = await stageExport(exported);
    deleteProject(project.id);
    expect(getProject(project.id)).toBeNull();

    await previewImport(importId);
    const resolution = { perEntity: {}, missingDeps: "abort" as const };
    const plan = planImport(importId, resolution);
    expect(plan?.memberships).toEqual([]);
    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    expect(getProject(project.id)).toMatchObject({ name: "Homeless" });
    expect(getProjectLink(project.id, "workspace", "homeless-notes")).toBeNull();
    expect(plan?.projects).toEqual([{ sourceProjectId: project.id, targetProjectId: project.id, create: true }]);
  });

  it("stops the check on a damaged home Workspace, naming the project and why", async () => {
    const project = createProject({ name: "Damaged Home" });
    insertStandaloneWorkspace("damaged-home", "Damaged Home Workspace");
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "damaged-home", access: "manage" });
    setProjectDefaultWorkspace(project.id, "damaged-home");
    const exported = await runScopedExport({ kind: "project", projectId: project.id }, { workspaces: ["damaged-home"] });
    const importId = await stageExport(exported);
    // The manifest beside the parts sends the home's file somewhere the backup does not hold.
    const manifest = readExportManifest(exported);
    const home = manifest.entities.find((entity) => entity.type === "workspace" && entity.id === "damaged-home");
    expect(home?.path).toEqual(expect.any(String));
    manifest.entities = manifest.entities.map((entity) =>
      entity === home ? { ...entity, path: "workspaces/damaged-home/gone.json" } : entity,
    );
    // The name is the archive's to say: shown on one line, whatever it holds.
    manifest.projects[0].name = "Damaged\n\t Home";
    writeFileSync(
      join(importStagingDir(importId), `export-${exported.id}.master-manifest.json`),
      JSON.stringify(manifest),
    );

    startPreview(importId);
    await settledBackgroundWork(importId);
    // Handed back as staged with its reason: what the Restore tab's stopped check shows.
    expect(getImport(importId)).toMatchObject({
      status: "staged",
      error:
        "The project ‘Damaged Home’ can't be restored: its home Workspace's file is missing or damaged in the backup. Make a new backup on the old instance and restore that.",
    });
  });

  it("creates no project when nothing chosen belongs to it", async () => {
    const project = createProject({ name: "Untouched" });
    insertStandaloneWorkspace("untouched-home", "Untouched Home");
    setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "untouched-home", access: "manage" });
    setProjectDefaultWorkspace(project.id, "untouched-home");
    const exported = await runScopedExport({ kind: "project", projectId: project.id }, { workspaces: ["untouched-home"] });
    const importId = await stageExport(exported);
    expect(getProject(project.id)).not.toBeNull();
    deleteProject(project.id);
    expect(getProject(project.id)).toBeNull();

    await previewImport(importId);
    const resolution = { perEntity: {}, missingDeps: "abort" as const, selectedEntityKeys: [] };
    const plan = planImport(importId, resolution);
    expect(plan?.projects).toEqual([]);
    await applyImport(importId, { ...resolution, expectedPlan: plan! });
    expect(getProject(project.id)).toBeNull();
  });

  it("keeps the target installation's existing Home Workspace for Default Project", async () => {
    insertStandaloneWorkspace("source-home", "Source Home");
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "workspace",
      entityId: "source-home",
      access: "manage",
    });
    setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "source-home");
    const exported = await runExport(DEFAULT_PROJECT_ID, "source-home");
    const importId = await stageExport(exported);

    insertStandaloneWorkspace("target-home", "Target Home");
    getDb().prepare(
      `UPDATE workspaces
          SET slug = ?, name = ?, description = ?, isDefault = 1, isManual = 1
        WHERE id = ?`,
    ).run("destination-home", "Destination Home", "Installation-local Home", "target-home");
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "workspace",
      entityId: "target-home",
      access: "manage",
    });
    setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "target-home");
    getDb().prepare("DELETE FROM workspaces WHERE id = ?").run("source-home");
    insertStandaloneWorkspace("override-home", "Explicit override");
    const targetHomeBefore = getDb().prepare(
      `SELECT slug, name, description, localPath, isDefault, isManual, agentId, kind
         FROM workspaces WHERE id = ?`,
    ).get("target-home");
    const overrideHomeBefore = getDb().prepare(
      `SELECT slug, name, description, localPath, isDefault, isManual, agentId, kind
         FROM workspaces WHERE id = ?`,
    ).get("override-home");

    await previewImport(importId);
    const resolution = {
      perEntity: { "workspace:source-home": "overwrite" as const },
      missingDeps: "abort" as const,
      entityIdMap: { "workspace:source-home": "override-home" },
      linkExistingToProjects: ["workspace:source-home"],
    };
    const plan = planImport(importId, resolution);
    expect(plan?.entityIdMap["workspace:source-home"]).toBe("target-home");
    expect(plan?.entities).toContainEqual(expect.objectContaining({
      sourceKey: "workspace:source-home",
      targetId: "target-home",
      operation: "keep",
    }));

    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    expect(getProject(DEFAULT_PROJECT_ID)?.defaultWorkspaceId).toBe("target-home");
    expect(getProjectLink(DEFAULT_PROJECT_ID, "workspace", "target-home")?.access).toBe("manage");
    expect(getDb().prepare(
      `SELECT slug, name, description, localPath, isDefault, isManual, agentId, kind
         FROM workspaces WHERE id = ?`,
    ).get("target-home")).toEqual(targetHomeBefore);
    expect(getDb().prepare(
      `SELECT slug, name, description, localPath, isDefault, isManual, agentId, kind
         FROM workspaces WHERE id = ?`,
    ).get("override-home")).toEqual(overrideHomeBefore);
    expect(
      getDb().prepare("SELECT 1 FROM workspaces WHERE id = ?").get("source-home"),
    ).toBeUndefined();
  });

  // tenant-1a2b3c4e, 2026-10-02 (v0.3.282 shakedown): one Workspace ticked in the
  // Workspaces section brought the project's home Workspace and its 1,151
  // files; the row said "1 Workspace" and info.txt said 2. Operator ruling,
  // same day: a home nobody ticked travels as its record only (it restores as
  // an empty folder, so the project the restore creates has its home), and its
  // files travel only when it is ticked. Full backups and Move are unchanged.
  describe("a home Workspace nobody ticked", () => {
    function seedTesting(): { projectId: string } {
      const project = createProject({ name: "Testing" });
      insertStandaloneWorkspace("testing-home", "Testing Workspace");
      insertStandaloneWorkspace("testing-probe", "Probe");
      writeFileSync(join(directory, "workspaces", "testing-home", "home-notes.md"), "the home's own notes\n");
      writeFileSync(join(directory, "workspaces", "testing-probe", "probe.md"), "the ticked workspace's file\n");
      setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "testing-home", access: "manage" });
      setProjectDefaultWorkspace(project.id, "testing-home");
      setProjectLink({ projectId: project.id, entityType: "workspace", entityId: "testing-probe", access: "manage" });
      return { projectId: project.id };
    }

    // The Workspaces section's flags: no dependencies asked for, files ticked.
    const exportWorkspaces = (projectId: string, workspaces: string[]) =>
      runScopedExport({ kind: "project", projectId }, { workspaces }, true, false);

    function readInfo(record: ExportRecord): string {
      const exportDirectory = join(dataDir(), "backups", "exports", record.id);
      const infoName = readdirSync(exportDirectory).find((name) => name.endsWith("info.txt"));
      return readFileSync(join(exportDirectory, infoName!), "utf-8");
    }

    function workspaceDir(workspaceId: string): string {
      return (getDb().prepare("SELECT localPath FROM workspaces WHERE id = ?").get(workspaceId) as { localPath: string })
        .localPath;
    }

    /** Empties the instance of the project and both Workspaces, folders included: a fresh target. */
    function forgetTesting(projectId: string): void {
      deleteProject(projectId);
      for (const id of ["testing-home", "testing-probe"]) {
        getDb().prepare("DELETE FROM workspaces WHERE id = ?").run(id);
        rmSync(join(directory, "workspaces", id), { recursive: true, force: true });
      }
    }

    async function restoreAll(importId: string): Promise<void> {
      await previewImport(importId);
      const resolution = { perEntity: {}, missingDeps: "abort" as const };
      const plan = planImport(importId, resolution);
      await applyImport(importId, { ...resolution, expectedPlan: plan! });
    }

    it("travels as its record only, with none of its files, and every place says so", async () => {
      const { projectId } = seedTesting();
      const exported = await exportWorkspaces(projectId, ["testing-probe"]);

      const manifest = readExportManifest(exported);
      expect(
        manifest.entities
          .filter((entity) => entity.type === "workspace")
          .map((entity) => [entity.id, entity.addedBy])
          .toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
      ).toEqual([
        ["testing-home", "dependency"],
        ["testing-probe", "selection"],
      ]);
      const entries = await exportEntryNames(exported);
      expect(entries).toContain("workspaces/testing-home/metadata.json");
      expect(entries.filter((name) => name.startsWith("workspaces/testing-home/files/"))).toEqual([]);
      expect(entries).toContain("workspaces/testing-probe/files/probe.md");

      expect(getExport(exported.id)?.added).toEqual([
        { type: "workspace", name: "Testing Workspace", why: "projectHome", projectName: "Testing" },
      ]);
      const info = readInfo(exported);
      expect(info).toContain("Holds: 1 project, 2 workspaces\n");
      expect(info).toContain(
        "Of these, not chosen: 1 project's home Workspace, empty (a project the restore creates needs its home; its files travel only when it is chosen)\n",
      );
    });

    it("restores into a fresh instance as the project's empty home", async () => {
      const { projectId } = seedTesting();
      const exported = await exportWorkspaces(projectId, ["testing-probe"]);
      const importId = await stageExport(exported);
      forgetTesting(projectId);

      await restoreAll(importId);

      const restored = getProject(projectId);
      expect(restored?.name).toBe("Testing");
      const homeId = restored!.defaultWorkspaceId!;
      expect(homeId).toBeTruthy();
      expect(getProjectLink(projectId, "workspace", homeId)?.access).toBe("manage");
      expect(readdirSync(workspaceDir(homeId))).toEqual([]);
      expect(readFileSync(join(workspaceDir("testing-probe"), "probe.md"), "utf-8")).toBe(
        "the ticked workspace's file\n",
      );
    });

    it("carries its files when it is ticked, and adds nothing to the row or the note", async () => {
      const { projectId } = seedTesting();
      const exported = await exportWorkspaces(projectId, ["testing-home"]);
      expect(await exportEntryNames(exported)).toContain("workspaces/testing-home/files/home-notes.md");
      expect(getExport(exported.id)?.added).toBeUndefined();
      expect(readInfo(exported)).not.toContain("Of these");
    });

    it("still restores an older export that carried the unticked home's files", async () => {
      // Before the ruling the home travelled with its files whenever the
      // export included workspace files. Such an archive is the home carried as
      // a dependency WITH its files: built here from a ticked export, its
      // manifest rewritten to say the home was added, not chosen.
      const { projectId } = seedTesting();
      const exported = await exportWorkspaces(projectId, ["testing-home", "testing-probe"]);
      expect(await exportEntryNames(exported)).toContain("workspaces/testing-home/files/home-notes.md");
      const importId = await stageExport(exported);
      const exportDirectory = join(dataDir(), "backups", "exports", exported.id);
      const sidecar = readdirSync(exportDirectory).find((name) => name.endsWith(".master-manifest.json"))!;
      const manifest = readExportManifest(exported);
      for (const entity of manifest.entities) {
        if (entity.id === "testing-home") {
          entity.addedBy = "dependency";
          entity.dependencyReason = `Project default Workspace for ${projectId}`;
        }
      }
      manifest.selection = { workspaces: ["testing-probe"] };
      writeFileSync(join(importStagingDir(importId), sidecar), JSON.stringify(manifest, null, 2));
      forgetTesting(projectId);

      await restoreAll(importId);

      const homeId = getProject(projectId)!.defaultWorkspaceId!;
      expect(readFileSync(join(workspaceDir(homeId), "home-notes.md"), "utf-8")).toBe("the home's own notes\n");
    });

    it("names the home by its project in the restore list, never by the project's id, older backups included", async () => {
      const { projectId } = seedTesting();
      const reasonOf = async (importId: string): Promise<string | undefined> => {
        await previewImport(importId);
        const diff = JSON.parse(getImport(importId)!.diffJson!) as Array<{ id: string; dependencyReason?: string }>;
        return diff.find((entity) => entity.id === "testing-home")?.dependencyReason;
      };
      const exported = await exportWorkspaces(projectId, ["testing-probe"]);
      expect(readExportManifest(exported).entities.find((entity) => entity.id === "testing-home")?.dependencyReason).toBe(
        "The home Workspace of Testing",
      );
      expect(await reasonOf(await stageExport(exported))).toBe("The home Workspace of Testing");

      // A backup written before the reason named the project: its own list of projects names it.
      const older = await exportWorkspaces(projectId, ["testing-probe"]);
      const importId = await stageExport(older);
      const exportDirectory = join(dataDir(), "backups", "exports", older.id);
      const sidecar = readdirSync(exportDirectory).find((name) => name.endsWith(".master-manifest.json"))!;
      const manifest = readExportManifest(older);
      for (const entity of manifest.entities) {
        if (entity.id === "testing-home") {
          entity.dependencyReason = `Project default Workspace for ${projectId}`;
        }
      }
      writeFileSync(join(importStagingDir(importId), sidecar), JSON.stringify(manifest, null, 2));
      expect(await reasonOf(importId)).toBe("The home Workspace of Testing");
    });

    it("leaves a full backup's homes as they were, files and all", async () => {
      const { projectId } = seedTesting();
      const exported = await runScopedExport({ kind: "project", projectId }, { workspaces: "all" }, true, true);
      const entries = await exportEntryNames(exported);
      expect(entries).toContain("workspaces/testing-home/files/home-notes.md");
      expect(entries).toContain("workspaces/testing-probe/files/probe.md");
      expect(getExport(exported.id)?.added).toBeUndefined();
    });
  });

  it("does not export untouched Project defaults from a narrow all-Projects selection", async () => {
    const selectedProject = createProject({ name: "Selected Project" });
    const untouchedProject = createProject({ name: "Untouched Project" });
    insertStandaloneWorkspace("selected-default", "Selected Default");
    insertStandaloneWorkspace("untouched-default", "Untouched Default");
    for (const [projectId, workspaceId] of [
      [selectedProject.id, "selected-default"],
      [untouchedProject.id, "untouched-default"],
    ] as const) {
      setProjectLink({
        projectId,
        entityType: "workspace",
        entityId: workspaceId,
        access: "manage",
      });
      setProjectDefaultWorkspace(projectId, workspaceId);
    }

    const exported = await runScopedExport(
      { kind: "allProjects" },
      { workspaces: ["selected-default"] },
      true,
    );
    const manifest = readExportManifest(exported);

    expect(manifest.projects.map((project) => project.sourceId)).toEqual([selectedProject.id]);
    expect(manifest.entities.filter((entity) => entity.type === "workspace").map((entity) => entity.id))
      .toEqual(["selected-default"]);
    expect(manifest.memberships).toEqual([
      expect.objectContaining({
        sourceProjectId: selectedProject.id,
        sourceEntityId: "selected-default",
        access: "manage",
      }),
    ]);
    expect(JSON.stringify(manifest)).not.toContain(untouchedProject.id);
    expect(JSON.stringify(manifest)).not.toContain("untouched-default");
  });

  it("rejects an owner-bound existing Workspace before overwrite can clear its owner", async () => {
    const project = createProject({ name: "Owner guard" });
    insertStandaloneWorkspace("portable-default", "Portable Default");
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "portable-default",
      access: "manage",
    });
    setProjectDefaultWorkspace(project.id, "portable-default");
    const exported = await runExport(project.id, "portable-default");
    const importId = await stageExport(exported);

    deleteProject(project.id);
    getDb().prepare("DELETE FROM workspaces WHERE id = ?").run("portable-default");
    insertAgentWorkspace("agent-workspace", "Agent Workspace", "agent-one");

    await previewImport(importId);
    const resolution = {
      perEntity: { "workspace:portable-default": "overwrite" as const },
      missingDeps: "abort" as const,
      entityIdMap: { "workspace:portable-default": "agent-workspace" },
      linkExistingToProjects: ["workspace:portable-default"],
    };
    const plan = planImport(importId, resolution);
    expect(plan?.projectDefaultWorkspaces[0]?.targetWorkspaceId).toBe("agent-workspace");

    await expect(applyImport(importId, { ...resolution, expectedPlan: plan! })).rejects.toThrow(
      "invalid existing Project default Workspace target: agent-workspace",
    );

    expect(getProject(project.id)).toBeNull();
    expect(
      getDb().prepare("SELECT agentId, kind FROM workspaces WHERE id = ?")
        .get("agent-workspace"),
    ).toMatchObject({ agentId: "agent-one", kind: "agent" });
  });

  it.each(["agent", "memory"] as const)(
    "refuses to export a raw-corrupt %s-owned Project default Workspace",
    async (ownerKind) => {
      const project = createProject({ name: `Corrupt ${ownerKind} default` });
      insertStandaloneWorkspace("corrupt-default", "Corrupt Default");
      setProjectLink({
        projectId: project.id,
        entityType: "workspace",
        entityId: "corrupt-default",
        access: "manage",
      });
      setProjectDefaultWorkspace(project.id, "corrupt-default");

      if (ownerKind === "agent") {
        getDb().prepare(
          "UPDATE workspaces SET agentId = ?, kind = 'agent' WHERE id = ?",
        ).run("owner-agent", "corrupt-default");
      } else {
        bindWorkspaceToMemorySpace("corrupt-default");
      }

      await expect(runExport(project.id, "corrupt-default")).rejects.toThrow(
        `backup: Project '${project.id}' default Workspace is not standalone`,
      );
    },
  );

  it("rejects a hostile Project id from a staged archive before preview planning", async () => {
    const project = createProject({ name: "Hostile archive source" });
    insertStandaloneWorkspace("hostile-default", "Hostile Default");
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "hostile-default",
      access: "manage",
    });
    setProjectDefaultWorkspace(project.id, "hostile-default");
    const exported = await runExport(project.id, "hostile-default");
    const importId = await stageExport(exported);
    const manifest = readExportManifest(exported);
    manifest.projects[0]!.sourceId = "../../outside";
    writeFileSync(
      join(importStagingDir(importId), "hostile.master-manifest.json"),
      JSON.stringify(manifest, null, 2),
    );

    await expect(previewImport(importId)).rejects.toThrow("invalid_project_id");
  });

  it("blocks a new V6 Project when its default is kept without a direct manage link", async () => {
    const project = createProject({ name: "Missing default mapping" });
    insertStandaloneWorkspace("source-default", "Source Default");
    insertStandaloneWorkspace("source-resource", "Source Resource");
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "source-default",
      access: "manage",
    });
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "source-resource",
      access: "use",
    });
    setProjectDefaultWorkspace(project.id, "source-default");
    const exported = await runScopedExport(
      { kind: "project", projectId: project.id },
      { workspaces: ["source-resource"] },
    );
    const importId = await stageExport(exported);

    deleteProject(project.id);
    getDb().prepare("DELETE FROM workspaces WHERE id IN (?, ?)")
      .run("source-default", "source-resource");
    insertStandaloneWorkspace("kept-default", "Kept Default");

    await previewImport(importId);
    const resolution = {
      perEntity: {},
      missingDeps: "abort" as const,
      entityIdMap: { "workspace:source-default": "kept-default" },
    };
    const plan = planImport(importId, resolution);
    expect(plan?.projectDefaultWorkspaces).toEqual([]);
    // The review says so before anything runs: a blocking item naming the
    // project and its home, never an implicit manage link to kept-default.
    expect(plan?.warnings).toContainEqual({
      code: "project_home_unlinked",
      sourceProjectId: project.id,
      entityKey: "workspace:source-default",
      targetId: "kept-default",
      blocking: true,
    });
    expect(plan?.memberships.some((membership) => membership.targetEntityId === "kept-default")).toBe(false);

    // Apply stops on the plan's blocker, before the refusal further in could be reached.
    const refused = applyImport(importId, { ...resolution, expectedPlan: plan! });
    await expect(refused).rejects.toThrow("import plan has blockers: project_home_unlinked");
    await expect(refused).rejects.not.toThrow(/requires a direct-manage default Workspace mapping/);
    expect(getProject(project.id)).toBeNull();
    expect(getDb().prepare("SELECT 1 FROM workspaces WHERE id = ?").get("source-resource"))
      .toBeUndefined();

    // The way out the review names: add the mapped home to the project.
    const linked = { ...resolution, linkExistingToProjects: ["workspace:source-default"] };
    const linkedPlan = planImport(importId, linked);
    expect(linkedPlan?.warnings.filter((warning) => warning.code === "project_home_unlinked")).toEqual([]);
    await applyImport(importId, { ...linked, expectedPlan: linkedPlan! });
    expect(getProject(project.id)?.defaultWorkspaceId).toBe("kept-default");
  });

  it("synchronously provisions a default for a Project created from a V5 archive", async () => {
    const project = createProject({ name: "Legacy Project" });
    insertStandaloneWorkspace("legacy-resource", "Legacy Resource");
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "legacy-resource",
      access: "use",
    });
    const exported = await runScopedExport(
      { kind: "project", projectId: project.id },
      { workspaces: ["legacy-resource"] },
    );
    const importId = await stageExport(exported);
    installLegacyV5Manifest(exported, importId);

    deleteProject(project.id);
    getDb().prepare("DELETE FROM workspaces WHERE id = ?").run("legacy-resource");
    await previewImport(importId);
    const resolution = { perEntity: {}, missingDeps: "abort" as const };
    const plan = planImport(importId, resolution);
    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    const restored = getProject(project.id);
    expect(restored?.defaultWorkspaceId).toEqual(expect.any(String));
    expect(getProjectLink(project.id, "workspace", restored!.defaultWorkspaceId!)?.access)
      .toBe("manage");
    expect(getDb().prepare(
      "SELECT localPath, agentId, kind FROM workspaces WHERE id = ?",
    ).get(restored!.defaultWorkspaceId!)).toMatchObject({
      localPath: join(directory, "workspace-base", "projects", project.id),
      agentId: null,
      kind: "workspace",
    });
  });

  it("rolls back a legacy import when synchronous default provisioning fails", async () => {
    const project = createProject({ name: "Legacy rollback" });
    insertStandaloneWorkspace("rollback-resource", "Rollback Resource");
    setProjectLink({
      projectId: project.id,
      entityType: "workspace",
      entityId: "rollback-resource",
      access: "use",
    });
    const exported = await runScopedExport(
      { kind: "project", projectId: project.id },
      { workspaces: ["rollback-resource"] },
    );
    const importId = await stageExport(exported);
    installLegacyV5Manifest(exported, importId);

    deleteProject(project.id);
    getDb().prepare("DELETE FROM workspaces WHERE id = ?").run("rollback-resource");
    const blockedBase = join(directory, "blocked-workspace-base");
    writeFileSync(blockedBase, "blocked");
    process.env.WORKSPACE_BASE_PATH = blockedBase;

    await previewImport(importId);
    const resolution = { perEntity: {}, missingDeps: "abort" as const };
    const plan = planImport(importId, resolution);
    await expect(applyImport(importId, { ...resolution, expectedPlan: plan! })).rejects.toThrow();

    expect(getProject(project.id)).toBeNull();
    expect(getDb().prepare("SELECT 1 FROM workspaces WHERE id = ?").get("rollback-resource"))
      .toBeUndefined();
  });
});
