import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setDbPathForTests, closeDb, getDb, dataDir } from "../../plugin/src/db.js";
import {
  createFlowBuild,
  computeFlowSourceHash,
  getLatestSuccessfulFlowBuild,
} from "../../plugin/src/flowBuildRegistry.js";
import { startExport, type ExportRecord } from "../../plugin/src/backup/export.js";
import {
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
  applyImport,
} from "../../plugin/src/backup/import.js";

let tmpDir: string;
let wsDir: string;
let flowDir: string;
let flowPath: string;

const FLOW_MD = `# Flow: urgent-request-routing

> Triage an urgent inbound request.

## Trigger
When a message arrives tagged urgent.

## Steps

### Classify
Read the message and decide urgency tier.
`;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-rt-"));
  // Keep the DB under a nested dir so dataDir() (its parent) is a clean root for
  // backups/exports + backups/imports.
  setDbPathForTests(nodePath.join(tmpDir, "data", "test.db"));
  wsDir = nodePath.join(tmpDir, "ws-local");
  flowDir = nodePath.join(wsDir, "flows", "myflow");
  flowPath = nodePath.join(flowDir, "FLOW.md");
  nodeFs.mkdirSync(flowDir, { recursive: true });
  nodeFs.writeFileSync(flowPath, FLOW_MD, "utf-8");
  // A sibling file proves the whole flow source dir travels (vendored runtime).
  nodeFs.writeFileSync(nodePath.join(flowDir, "notes.txt"), "side file", "utf-8");
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function seedWorkspace(): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run("ws_1", "ws1", "WS One", null, wsDir, now, now);
}

function runExport(): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    try {
      startExport({
        selection: { flows: "all", workspaces: "all" },
        flags: {
          includeDependencies: true,
          includeWorkspaceFiles: false,
          includeSecrets: false,
        },
        actor: "tester",
        platformVersion: "test",
        onPartFinalized: async ({ filename }) => ({ serveToken: `tok-${filename}` }), // secret-scan-ok (test fixture)
        onComplete: (rec) => {
          if (rec.status === "ready") resolve(rec);
          else reject(new Error(rec.error || "export failed"));
        },
      });
    } catch (e) {
      reject(e);
    }
  });
}

describe("backup export -> import round trip (workspace + flow)", () => {
  it("exports flows + workspace then restores them into a wiped state", async () => {
    seedWorkspace();
    const build = createFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath,
      artifact: { command: process.execPath, args: ["flowdown.mjs"], cwd: flowDir },
    });
    const originalSourceHash = computeFlowSourceHash(flowPath);
    expect(build.sourceHash).toBe(originalSourceHash);

    // --- Export ---
    const rec = await runExport();
    expect(rec.status).toBe("ready");
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    const partFiles = nodeFs
      .readdirSync(exportDir)
      .filter((f) => f.startsWith("export-") && f.endsWith(".zip"));
    expect(partFiles.length).toBeGreaterThanOrEqual(1);

    // --- Stage an import (mirrors the HTTP upload moving parts into staging) ---
    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    for (const f of partFiles) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }

    // --- Wipe live state (simulate a clean target instance) ---
    const db = getDb();
    db.prepare(`DELETE FROM flow_builds`).run();
    db.prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(wsDir, { recursive: true, force: true });
    expect(nodeFs.existsSync(flowPath)).toBe(false);
    expect(
      getLatestSuccessfulFlowBuild({ workspaceId: "ws_1", flowName: "urgent-request-routing" }),
    ).toBeNull();

    // --- Preview: everything reads as "new" against the wiped state ---
    const diff = await previewImport(imp.id);
    expect(diff.entities.find((e) => e.type === "flow")?.action).toBe("new");
    expect(diff.entities.find((e) => e.type === "workspace")?.action).toBe("new");
    expect(diff.entities.some((e) => e.action === "missing_dep")).toBe(false);

    // --- Apply ---
    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(2);

    // workspace row restored
    const wsRow = db
      .prepare(`SELECT id, localPath FROM workspaces WHERE id = ?`)
      .get("ws_1") as { id: string; localPath: string } | undefined;
    expect(wsRow?.id).toBe("ws_1");

    // flow source restored byte-exact; sourceHash preserved (so triggers survive)
    expect(nodeFs.existsSync(flowPath)).toBe(true);
    expect(nodeFs.readFileSync(flowPath, "utf-8")).toBe(FLOW_MD);
    expect(nodeFs.readFileSync(nodePath.join(flowDir, "notes.txt"), "utf-8")).toBe("side file");
    expect(computeFlowSourceHash(flowPath)).toBe(originalSourceHash);

    // flow build row restored, re-pathed to this host
    const restoredBuild = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    });
    expect(restoredBuild).not.toBeNull();
    expect(restoredBuild?.sourceHash).toBe(originalSourceHash);
    expect(restoredBuild?.flowPath).toBe(flowPath);
  });

  it("rejects clone resolution and re-validates integrity at apply time", async () => {
    seedWorkspace();
    createFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
      flowPath,
      artifact: { command: process.execPath, args: ["flowdown.mjs"], cwd: flowDir },
    });
    const rec = await runExport();
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    const partFiles = nodeFs
      .readdirSync(exportDir)
      .filter((f) => f.startsWith("export-") && f.endsWith(".zip"));

    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    for (const f of partFiles) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }

    await previewImport(imp.id); // extracts + validates OK, status -> previewed

    // clone is rejected up-front, before any write.
    await expect(
      applyImport(imp.id, { perEntity: { "workspace:ws_1": "clone" }, missingDeps: "abort" }),
    ).rejects.toThrow(/clone/i);

    // Apply re-validates integrity (it does not re-extract): delete an extracted
    // primary entity file and apply must refuse rather than half-apply.
    nodeFs.rmSync(nodePath.join(staging, "workspaces", "ws_1", "metadata.json"), { force: true });
    await expect(
      applyImport(imp.id, { perEntity: {}, missingDeps: "abort" }),
    ).rejects.toThrow(/missing entity|checksum/i);
  });
});
