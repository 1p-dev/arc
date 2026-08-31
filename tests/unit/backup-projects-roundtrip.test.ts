import { mkdtempSync, copyFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeOrchestrationDb as closeDb, orchestrationDataDir as dataDir, setOrchestrationDbPathForTests as setDbPathForTests } from "../../easyclaw/src/easy-db/orchestration-store.js";
import {
  DEFAULT_PROJECT_ID,
  bulkMembership,
  createProject,
  getSessionProjectId,
  linkEntity,
  listProjects,
  setEntityProjects,
  setSessionProjectId,
} from "easy/plugin-sdk/projects";
import { startExport } from "../../easyclaw/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../easyclaw/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
} from "../../easyclaw/src/backup/import.js";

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
      scope: { kind: "allProjects" },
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

describe("legacy Projects backup export", () => {
  it("refuses to create a raw Projects-table snapshot under schema v2", async () => {
    createProject({ name: "Portable" });
    await expect(runProjectsExport()).rejects.toThrow(/legacy Projects snapshots/i);
  });
});
