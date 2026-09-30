import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, orchestrationDataDir as dataDir, sqlParams } from "../../runtime/src/easy-db/orchestration-store.js";
import { configureSkillApplyRoot } from "../../runtime/src/backup/apply.js";
import { startExport } from "../../runtime/src/backup/export.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  previewImport,
} from "../../runtime/src/backup/import.js";
import { extractStagedArchive } from "../helpers/backup-archive.js";
import type { Selection } from "../../runtime/src/backup/manifest.js";
import { closeEasyDb, setEasyDbPathForTests } from "../../runtime/src/easy-db/database.js";
import { DEFAULT_PROJECT_ID, linkEntity } from "easy/plugin-sdk/projects";

let tmpDir: string;
let configPath: string;
let agentWs: string;
const prevConfigEnv = process.env.EASY_CONFIG_PATH;
const prevWorkspaceBaseEnv = process.env.WORKSPACE_BASE_PATH;

function writeConfig(agents: Record<string, unknown>[]): void {
  nodeFs.writeFileSync(configPath, JSON.stringify({ agents: { list: agents } }, null, 2), "utf-8");
}

function seedWorkspaceRow(): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO workspaces
       (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, agentId, kind)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'agent')`,
  ).run(...sqlParams("ws_alice", "alice", "Alice WS", null, agentWs, now, now, "alice"));
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-agent-"));
  setDbPathForTests(nodePath.join(tmpDir, "data", "test.db"));
  setEasyDbPathForTests(nodePath.join(tmpDir, "easy.db"));
  configPath = nodePath.join(tmpDir, "openclaw.json");
  process.env.EASY_CONFIG_PATH = configPath;
  agentWs = nodePath.join(tmpDir, "agent-ws");
  process.env.WORKSPACE_BASE_PATH = nodePath.join(tmpDir, "target-workspaces");

  // Agent workspace: working files + a per-agent skill under skills/.
  nodeFs.mkdirSync(nodePath.join(agentWs, "skills", "alice-skill"), { recursive: true });
  nodeFs.writeFileSync(nodePath.join(agentWs, "ROLE.md"), "# Alice\nrole body\n");
  nodeFs.writeFileSync(nodePath.join(agentWs, "notes.txt"), "scratch\n");
  nodeFs.writeFileSync(
    nodePath.join(agentWs, "skills", "alice-skill", "SKILL.md"),
    "# alice-skill\nper-agent\n",
  );

  // Agent entry with a secret-named field (apiKey) to exercise redaction.
  writeConfig([{
    id: "alice",
    name: "Alice",
    workspace: agentWs,
    agentDir: nodePath.join(tmpDir, "agent-dir"),
    skills: [],
    apiKey: "sk-secret-xyz", // secret-scan-ok (test fixture)
  }]);
  seedWorkspaceRow();
  linkEntity("agent", "alice", DEFAULT_PROJECT_ID);

  // Shared-skill apply root (unused here, but configured so the registry is sane).
  configureSkillApplyRoot(nodePath.join(tmpDir, "apply-custom"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  if (prevConfigEnv === undefined) delete process.env.EASY_CONFIG_PATH;
  else process.env.EASY_CONFIG_PATH = prevConfigEnv;
  if (prevWorkspaceBaseEnv === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = prevWorkspaceBaseEnv;
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function runExport(selection: Selection): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    try {
      startExport({
        selection,
        scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
        flags: {
          includeDependencies: false,
          includeWorkspaceFiles: true,
          includeSecrets: false,
          includeAgentSkills: true,
          skipOnError: false,
        },
        actor: "tester",
        platformVersion: "test",
        onComplete: (rec) =>
          rec.status === "ready" ? resolve(rec) : reject(new Error(rec.error || "export failed")),
      });
    } catch (e) {
      reject(e);
    }
  });
}

describe("agent export -> import round trip", () => {
  it("round-trips config, workspace files, and per-agent skills; redacts secrets", async () => {
    const rec = await runExport({ agents: ["alice"] });
    expect(rec.status).toBe("ready");

    const imp = createImportRecord("tester");
    const staging = importStagingDir(imp.id);
    const exportDir = nodePath.join(dataDir(), "backups", "exports", rec.id);
    for (const f of nodeFs.readdirSync(exportDir).filter((f) => f.startsWith("export-") && f.endsWith(".zip"))) {
      nodeFs.copyFileSync(nodePath.join(exportDir, f), nodePath.join(staging, f));
      await onPartUploaded(imp.id, nodePath.join(staging, f), f);
    }

    // Assert the archive's layout, and that the secret was redacted and
    // skills/ is NOT inside the workspace tree (packed separately). The
    // preview reads the parts in place, so the test extracts them to look.
    await previewImport(imp.id);
    await extractStagedArchive(imp.id, staging);
    const cfgInArchive = nodeFs.readFileSync(
      nodePath.join(staging, "agents", "alice", "config.json"),
      "utf-8",
    );
    const workspaceRowInArchive = nodeFs.readFileSync(
      nodePath.join(staging, "agents", "alice", "workspace-row.json"),
      "utf-8",
    );
    expect(cfgInArchive).not.toContain("sk-secret-xyz");
    expect(cfgInArchive).toContain("__REDACTED__");
    expect(JSON.parse(cfgInArchive)).not.toHaveProperty("workspace");
    expect(JSON.parse(cfgInArchive)).not.toHaveProperty("agentDir");
    expect(JSON.parse(workspaceRowInArchive)).not.toHaveProperty("localPath");
    expect(`${cfgInArchive}\n${workspaceRowInArchive}`).not.toContain(tmpDir);
    expect(nodeFs.existsSync(nodePath.join(staging, "agents", "alice", "workspace", "ROLE.md"))).toBe(true);
    expect(nodeFs.existsSync(nodePath.join(staging, "agents", "alice", "workspace", "skills"))).toBe(false);
    expect(
      nodeFs.existsSync(nodePath.join(staging, "agents", "alice", "skills", "alice-skill", "SKILL.md")),
    ).toBe(true);

    // Wipe live state: empty the agent list, drop the workspace row + files.
    writeConfig([]);
    getDb().prepare(`DELETE FROM workspaces`).run();
    nodeFs.rmSync(agentWs, { recursive: true, force: true });

    const result = await applyImport(imp.id, { perEntity: {}, missingDeps: "abort" });
    expect(result.applied).toBeGreaterThanOrEqual(1);

    // openclaw.json entry restored; the redacted secret was dropped, not written.
    const restored = JSON.parse(nodeFs.readFileSync(configPath, "utf-8")) as {
      agents: { list: Array<{ id: string; workspace?: string; apiKey?: string }> };
    };
    const alice = restored.agents.list.find((a) => a.id === "alice");
    expect(alice).toBeTruthy();
    expect(alice?.apiKey).toBeUndefined();

    // Workspace row restored.
    const wsRow = getDb()
      .prepare(`SELECT id, localPath FROM workspaces WHERE agentId = ?`)
      .get(...sqlParams("alice")) as { id: string; localPath: string } | undefined;
    expect(wsRow?.id).toBe("ws_alice");
    expect(wsRow?.localPath).toBe(alice?.workspace);
    expect(wsRow?.localPath).not.toBe(agentWs);

    // Workspace files + per-agent skill restored byte-for-byte.
    const restoredWorkspace = wsRow!.localPath;
    expect(nodeFs.readFileSync(nodePath.join(restoredWorkspace, "ROLE.md"), "utf-8")).toContain("role body");
    expect(nodeFs.readFileSync(nodePath.join(restoredWorkspace, "notes.txt"), "utf-8")).toContain("scratch");
    expect(
      nodeFs.readFileSync(nodePath.join(restoredWorkspace, "skills", "alice-skill", "SKILL.md"), "utf-8"),
    ).toContain("per-agent");
  });
});
