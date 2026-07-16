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
  planImport,
  applyImport,
} from "../../plugin/src/backup/import.js";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { DEFAULT_PROJECT_ID, bulkMembership, linkEntity } from "../../plugin/src/projects.js";

let tmpDir: string;
let wsDir: string;
let flowDir: string;
let flowPath: string;
const prevWorkspaceBaseEnv = process.env.WORKSPACE_BASE_PATH;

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
  setEasyDbPathForTests(nodePath.join(tmpDir, "easy.db"));
  process.env.WORKSPACE_BASE_PATH = nodePath.join(tmpDir, "target-workspaces");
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
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  if (prevWorkspaceBaseEnv === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = prevWorkspaceBaseEnv;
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
  linkEntity("workspace", "ws_1", DEFAULT_PROJECT_ID);
  linkEntity("flow", "ws_1::urgent-request-routing", DEFAULT_PROJECT_ID);
}

function runExport(): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    try {
      startExport({
        selection: { flows: "all", workspaces: "all" },
        scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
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
    const exportedWorkspace = JSON.parse(
      nodeFs.readFileSync(
        nodePath.join(staging, "workspaces", "ws_1", "metadata.json"),
        "utf-8",
      ),
    ) as Record<string, unknown>;
    expect(exportedWorkspace).not.toHaveProperty("localPath");
    expect(JSON.stringify(exportedWorkspace)).not.toContain(wsDir);

    // --- Apply ---
    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(2);
    expect(bulkMembership("workspace")["ws_1"]).toEqual([DEFAULT_PROJECT_ID]);
    expect(bulkMembership("flow")["ws_1::urgent-request-routing"]).toEqual([DEFAULT_PROJECT_ID]);

    // workspace row restored
    const wsRow = db
      .prepare(`SELECT id, localPath FROM workspaces WHERE id = ?`)
      .get("ws_1") as { id: string; localPath: string } | undefined;
    expect(wsRow?.id).toBe("ws_1");
    expect(wsRow?.localPath).not.toBe(wsDir);
    const restoredFlowDir = nodePath.join(wsRow!.localPath, "flows", "myflow");
    const restoredFlowPath = nodePath.join(restoredFlowDir, "FLOW.md");

    // flow source restored byte-exact; sourceHash preserved (so triggers survive)
    expect(nodeFs.existsSync(restoredFlowPath)).toBe(true);
    expect(nodeFs.readFileSync(restoredFlowPath, "utf-8")).toBe(FLOW_MD);
    expect(nodeFs.readFileSync(nodePath.join(restoredFlowDir, "notes.txt"), "utf-8")).toBe("side file");
    expect(computeFlowSourceHash(restoredFlowPath)).toBe(originalSourceHash);

    // flow build row restored, re-pathed to this host
    const restoredBuild = getLatestSuccessfulFlowBuild({
      workspaceId: "ws_1",
      flowName: "urgent-request-routing",
    });
    expect(restoredBuild).not.toBeNull();
    expect(restoredBuild?.sourceHash).toBe(originalSourceHash);
    expect(restoredBuild?.flowPath).toBe(restoredFlowPath);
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

    const reviewed = planImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(reviewed).not.toBeNull();
    getDb().prepare("DELETE FROM workspaces WHERE id = ?").run("ws_1");
    await expect(applyImport(imp.id, {
      perEntity: {},
      missingDeps: "abort",
      expectedPlan: reviewed!,
    })).rejects.toThrow(/changed after review/i);
    seedWorkspace();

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
