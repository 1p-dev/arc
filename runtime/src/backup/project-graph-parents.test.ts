import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  orchestrationDataDir,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  deleteProject,
  getProject,
  setProjectLink,
  setProjectParent,
} from "../projects/store.js";
import { startExport } from "./export.js";
import { mapImportedProjectParents, PARENT_NOT_IN_ARCHIVE } from "./import-project-parents.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  planImport,
  previewImport,
} from "./import.js";
import type { ExportScope, MasterManifestV6, Selection } from "./manifest.js";
import type { ExportRecord } from "./registry.js";

// Project parents across a portable backup (private-repo/1p/plans/projects/sections/07-project-parents.md
// R1): the export names each project's parent by source id, and the import
// keeps it only for a project it creates and a parent the archive carries.

let directory = "";
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-project-parents-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspace-base");
  setOrchestrationDbPathForTests(join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

function insertStandaloneWorkspace(id: string): void {
  const now = new Date().toISOString();
  const localPath = join(directory, "workspaces", id);
  mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces
         (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, NULL, 'workspace', ?, ?)`,
    )
    .run(...sqlParams(id, id, id, localPath, now, now));
}

/** A project holding one standalone Workspace, so a restore has something to bring it back for. */
function projectWithWorkspace(name: string, parentId?: string) {
  const project = createProject({ name, ...(parentId ? { parentId } : {}) });
  const workspaceId = `${name.toLowerCase().replace(/[^a-z]+/g, "-")}-files`;
  insertStandaloneWorkspace(workspaceId);
  setProjectLink({ projectId: project.id, entityType: "workspace", entityId: workspaceId, access: "use" });
  return { project, workspaceId };
}

function runExport(scope: ExportScope, selection: Selection): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection,
      scope,
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      actor: "tester",
      platformVersion: "test",
      onComplete: (record) => {
        if (record.status === "ready") {
          resolve(record);
        } else {
          reject(new Error(record.error ?? "export failed"));
        }
      },
    });
  });
}

function exportDir(record: ExportRecord): string {
  return join(orchestrationDataDir(), "backups", "exports", record.id);
}

function manifestName(record: ExportRecord): string {
  const name = readdirSync(exportDir(record)).find((entry) => entry.endsWith(".master-manifest.json"));
  if (!name) {
    throw new Error("export master manifest not found");
  }
  return name;
}

function readManifest(record: ExportRecord): MasterManifestV6 {
  return JSON.parse(readFileSync(join(exportDir(record), manifestName(record)), "utf-8")) as MasterManifestV6;
}

async function stage(record: ExportRecord): Promise<string> {
  const importRecord = createImportRecord("tester");
  const staging = importStagingDir(importRecord.id);
  for (const part of readdirSync(exportDir(record)).filter(
    (name) => name.startsWith("export-") && name.endsWith(".zip"),
  )) {
    const destination = join(staging, part);
    copyFileSync(join(exportDir(record), part), destination);
    await onPartUploaded(importRecord.id, destination, part);
  }
  return importRecord.id;
}

/** Replace the staged manifest with a crafted one, as a hostile archive would carry. */
function craft(record: ExportRecord, importId: string, change: (manifest: MasterManifestV6) => void): void {
  const manifest = readManifest(record);
  change(manifest);
  writeFileSync(join(importStagingDir(importId), manifestName(record)), JSON.stringify(manifest));
}

async function importAll(importId: string): Promise<void> {
  await previewImport(importId);
  const resolution = { perEntity: {}, missingDeps: "abort" as const };
  const plan = planImport(importId, resolution);
  await applyImport(importId, { ...resolution, expectedPlan: plan! });
}

/** Northwind Holding > Europe, each holding a Workspace, exported whole and then deleted here. */
async function exportedHolding() {
  const g1 = projectWithWorkspace("Northwind Holding");
  const europe = projectWithWorkspace("Europe", g1.project.id);
  const record = await runExport({ kind: "allProjects" }, { workspaces: [g1.workspaceId, europe.workspaceId] });
  const importId = await stage(record);
  deleteProject(europe.project.id);
  deleteProject(g1.project.id);
  return { g1: g1.project.id, europe: europe.project.id, record, importId };
}

describe("project parents in a portable backup", () => {
  it("a portable export carries parentSourceId and the import maps it through the archive", async () => {
    const { g1, europe, record, importId } = await exportedHolding();
    const manifest = readManifest(record);
    expect(manifest.projects.find((project) => project.sourceId === europe)?.parentSourceId).toBe(g1);
    expect(manifest.projects.find((project) => project.sourceId === g1)?.parentSourceId).toBeNull();

    await importAll(importId);

    expect(getProject(g1)?.parentId).toBeNull();
    expect(getProject(europe)?.parentId).toBe(g1);
  });

  it("a parent outside the archive leaves the project top level and reports it", async () => {
    const g1 = createProject({ name: "Northwind Holding" });
    const europe = projectWithWorkspace("Europe", g1.id);
    const record = await runExport(
      { kind: "project", projectId: europe.project.id },
      { workspaces: [europe.workspaceId] },
    );
    expect(readManifest(record).projects.map((project) => project.parentSourceId)).toEqual([g1.id]);
    const importId = await stage(record);
    deleteProject(europe.project.id);

    await importAll(importId);

    // G1 is still here, but the archive did not carry it, so it is not Europe's parent.
    expect(getProject(g1.id)).not.toBeNull();
    expect(getProject(europe.project.id)?.parentId).toBeNull();
    expect(
      mapImportedProjectParents(
        [{ sourceId: europe.project.id, parentSourceId: g1.id }],
        [{ sourceId: europe.project.id, targetId: europe.project.id, create: true }],
        { [europe.project.id]: europe.project.id },
      ),
    ).toEqual({
      parentTargets: new Map(),
      dropped: [{ projectId: europe.project.id, parentId: g1.id, reason: PARENT_NOT_IN_ARCHIVE }],
    });
  });

  it("an existing target project keeps its own parent", () => {
    const g1 = "aaaaaaaa-0000-4000-8000-000000000001";
    const europe = "aaaaaaaa-0000-4000-8000-000000000002";
    expect(
      mapImportedProjectParents(
        [
          { sourceId: g1, parentSourceId: null },
          { sourceId: europe, parentSourceId: g1 },
        ],
        [
          { sourceId: g1, targetId: g1, create: true },
          { sourceId: europe, targetId: europe, create: false },
        ],
        { [g1]: g1, [europe]: europe },
      ),
    ).toEqual({ parentTargets: new Map(), dropped: [] });
  });

  it("a crafted path-like parentSourceId is refused at the archive boundary", async () => {
    const { record, importId, europe } = await exportedHolding();
    craft(record, importId, (manifest) => {
      const project = manifest.projects.find((candidate) => candidate.sourceId === europe);
      if (project) {
        project.parentSourceId = "../../projects/escape";
      }
    });
    await expect(previewImport(importId)).rejects.toThrow("invalid_project_id");
    expect(getProject(europe)).toBeNull();
  });

  it("a crafted cyclic parentSourceId is dropped, leaving a valid tree", async () => {
    const { g1, europe, record, importId } = await exportedHolding();
    craft(record, importId, (manifest) => {
      for (const project of manifest.projects) {
        project.parentSourceId = project.sourceId === g1 ? europe : project.sourceId === europe ? g1 : null;
      }
    });

    await importAll(importId);

    const parents = [getProject(g1)?.parentId ?? null, getProject(europe)?.parentId ?? null];
    // Exactly one of the two links survives; the other would have closed the loop.
    expect(parents.filter((parentId) => parentId !== null)).toHaveLength(1);
  });

  it("a crafted Default Project parent is dropped and the project lands top level", async () => {
    const { europe, record, importId } = await exportedHolding();
    craft(record, importId, (manifest) => {
      const project = manifest.projects.find((candidate) => candidate.sourceId === europe);
      if (project) {
        project.parentSourceId = DEFAULT_PROJECT_ID;
      }
    });

    await importAll(importId);

    expect(getProject(europe)).not.toBeNull();
    expect(getProject(europe)?.parentId).toBeNull();
  });

  it("a restored project keeps the tree's depth limit", async () => {
    // Exported as a three-level chain, imported where the top already sits under another project.
    const g1 = projectWithWorkspace("Northwind Holding");
    const europe = projectWithWorkspace("Europe", g1.project.id);
    const acme = projectWithWorkspace("Acme Ltd", europe.project.id);
    const record = await runExport(
      { kind: "allProjects" },
      { workspaces: [g1.workspaceId, europe.workspaceId, acme.workspaceId] },
    );
    const importId = await stage(record);
    deleteProject(acme.project.id);
    const above = createProject({ name: "Above" });
    setProjectParent(g1.project.id, above.id);

    await importAll(importId);

    // Europe already sits at level 3, so Acme cannot come back under it.
    expect(getProject(acme.project.id)).not.toBeNull();
    expect(getProject(acme.project.id)?.parentId).toBeNull();
    expect(getProject(europe.project.id)?.parentId).toBe(g1.project.id);
  });
});
