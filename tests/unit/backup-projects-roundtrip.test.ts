import { mkdtempSync, copyFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, dataDir, setDbPathForTests } from "../../plugin/src/db.js";
import {
  DEFAULT_PROJECT_ID,
  bulkMembership,
  createProject,
  getSessionProjectId,
  linkEntity,
  listProjects,
  setEntityProjects,
  setSessionProjectId,
} from "../../plugin/src/projects.js";
import { startExport, type ExportRecord } from "../../plugin/src/backup/export.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
} from "../../plugin/src/backup/import.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-projects-"));
  setDbPathForTests(join(directory, "data", "orchestration.db"));
  setEasyDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function runProjectsExport(): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection: { projects: "all" },
      flags: {
        includeDependencies: false,
        includeWorkspaceFiles: false,
        includeSecrets: false,
      },
      actor: "tester",
      platformVersion: "test",
      onPartFinalized: async ({ filename }) => ({ serveToken: `token-${filename}` }), // secret-scan-ok
      onComplete: (record) => {
        if (record.status === "ready") resolve(record);
        else reject(new Error(record.error ?? "Projects export failed"));
      },
    });
  });
}

async function stageExport(record: ExportRecord): Promise<string> {
  const exportDir = join(dataDir(), "backups", "exports", record.id);
  const parts = readdirSync(exportDir).filter((name) => name.startsWith("export-") && name.endsWith(".zip"));
  const importRecord = createImportRecord("tester");
  const staging = importStagingDir(importRecord.id);
  for (const part of parts) {
    const destination = join(staging, part);
    copyFileSync(join(exportDir, part), destination);
    await onPartUploaded(importRecord.id, destination, part);
  }
  return importRecord.id;
}

describe("Projects backup export/import", () => {
  it("restores projects, entity memberships, and session assignments through the normal archive flow", async () => {
    const project = createProject({ name: "Portable" });
    linkEntity("workspace", "workspace-a", project.id);
    linkEntity("job", "job-a", project.id);
    setSessionProjectId("agent:main:aa:portable", project.id);
    const record = await runProjectsExport();
    const importId = await stageExport(record);

    setEntityProjects("workspace", "workspace-a", [DEFAULT_PROJECT_ID]);
    setEntityProjects("job", "job-a", [DEFAULT_PROJECT_ID]);
    setSessionProjectId("agent:main:aa:portable", DEFAULT_PROJECT_ID);

    const diff = await previewImport(importId);
    expect(diff.entities).toEqual([
      expect.objectContaining({ type: "projects", id: "easy.db", action: "collision" }),
    ]);
    const result = await applyImport(importId, {
      perEntity: { "projects:easy.db": "overwrite" },
      missingDeps: "abort",
    });

    expect(result).toEqual({ applied: 1, skipped: 0 });
    expect(bulkMembership("workspace")["workspace-a"]).toEqual([project.id]);
    expect(bulkMembership("job")["job-a"]).toEqual([project.id]);
    expect(getSessionProjectId("agent:main:aa:portable")).toBe(project.id);
  });

  it("keeps the live Projects state when the import collision is left on the safe skip default", async () => {
    const project = createProject({ name: "Archive" });
    const record = await runProjectsExport();
    const importId = await stageExport(record);
    const live = createProject({ name: "Live Only" });
    await previewImport(importId);

    expect(await applyImport(importId, {
      perEntity: { "projects:easy.db": "skip" },
      missingDeps: "abort",
    })).toEqual({ applied: 0, skipped: 1 });
    expect(bulkMembership("workspace")).toEqual({});
    expect(listProjects().map((item) => item.id)).toEqual(expect.arrayContaining([project.id, live.id]));
  });
});
