import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startExport } from "../../runtime/src/backup/export.js";
import {
  applyImport,
  createImportRecord,
  importStagingDir,
  onPartUploaded,
  planImport,
  previewImport,
} from "../../runtime/src/backup/import.js";
import type { Selection } from "../../runtime/src/backup/manifest.js";
// The record type is the registry's; export.js imports it without re-exporting.
import type { ExportRecord } from "../../runtime/src/backup/registry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  orchestrationDataDir as dataDir,
  setOrchestrationDbPathForTests as setDbPathForTests,
  sqlParams,
} from "../../runtime/src/player-one-db/orchestration-store.js";

// Every instance boots with the same built-in Workspaces (each built-in
// agent's own, Engram's among them) under ids of its own. A backup carries the
// source's; an import maps each onto the target's own by what it is (the
// census's boot-default rule, which the fresh check reads too) instead of
// writing a second one beside it, and never writes Engram's, whose applier
// refuses. Before this, a full restore into a fresh instance failed on
// Engram's Workspace (`protected_system_agent`) and gave every other built-in
// agent a second Workspace row.

let directory = "";
let previousConfigPath: string | undefined;
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "backup-boot-default-workspaces-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspace-base");
  process.env.PLAYER_ONE_CONFIG_PATH = join(directory, "1p.json");
  // Both built-in agents on both instances: the agents themselves are kept by id.
  writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    JSON.stringify({
      agents: {
        list: [
          { id: "engram", name: "Engram" },
          { id: "general", name: "General" },
        ],
      },
    }),
  );
  setDbPathForTests(join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  if (previousWorkspaceBase === undefined) delete process.env.WORKSPACE_BASE_PATH;
  else process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  rmSync(directory, { recursive: true, force: true });
});

function workspacePath(id: string): string {
  return join(directory, "workspaces", id);
}

function insertWorkspace(params: {
  id: string;
  slug: string;
  agentId: string | null;
  files?: Record<string, string>;
}): void {
  const localPath = workspacePath(params.id);
  mkdirSync(localPath, { recursive: true });
  for (const [name, content] of Object.entries(params.files ?? {})) {
    mkdirSync(dirname(join(localPath, name)), { recursive: true });
    writeFileSync(join(localPath, name), content);
  }
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO workspaces
         (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(
        params.id,
        params.slug,
        params.slug,
        localPath,
        params.agentId,
        params.agentId ? "agent" : "workspace",
        now,
        now,
      ),
    );
}

function runExport(selection: Selection): Promise<ExportRecord> {
  return new Promise((resolve, reject) => {
    startExport({
      selection,
      scope: { kind: "instance" },
      flags: { includeDependencies: false, includeWorkspaceFiles: true, includeSecrets: false },
      actor: "tester",
      platformVersion: "test",
      onComplete: (record) =>
        record.status === "ready" ? resolve(record) : reject(new Error(record.error ?? "export failed")),
    });
  });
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

/** The source backs up both built-in agents' own Workspaces and one of the operator's; the target has only its own built-ins. */
async function backUpSourceAndBecomeTarget(): Promise<string> {
  insertWorkspace({ id: "src-engram", slug: "engram", agentId: "engram" });
  insertWorkspace({ id: "src-general", slug: "general", agentId: "general", files: { "NOTES.md": "from the source", "work/plan.md": "from the source" } });
  insertWorkspace({ id: "src-notes", slug: "notes", agentId: null, files: { "a.txt": "the operator's file" } });
  const exported = await runExport({
    agents: ["engram", "general"],
    workspaces: ["src-engram", "src-general", "src-notes"],
  });
  const importId = await stageExport(exported);

  getDb().prepare("DELETE FROM workspaces").run();
  insertWorkspace({ id: "tgt-engram", slug: "engram", agentId: "engram" });
  insertWorkspace({
    id: "tgt-general",
    slug: "general",
    agentId: "general",
    files: { "NOTES.md": "the target's own", "work/plan.md": "the target's own" },
  });
  await previewImport(importId);
  return importId;
}

function workspaceRows(): Array<{ id: string; agentId: string | null }> {
  return getDb().prepare("SELECT id, agentId FROM workspaces ORDER BY id").all() as Array<{
    id: string;
    agentId: string | null;
  }>;
}

describe("the built-in Workspaces a backup carries", () => {
  it("are the target's own on import: nothing is refused, and no agent gets a second Workspace", async () => {
    const importId = await backUpSourceAndBecomeTarget();
    const resolution = { perEntity: {}, missingDeps: "abort" as const };
    const plan = planImport(importId, resolution);
    expect(plan?.entities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceKey: "workspace:src-engram", targetId: "tgt-engram", operation: "keep" }),
        expect.objectContaining({ sourceKey: "workspace:src-general", targetId: "tgt-general", operation: "keep" }),
        expect.objectContaining({ sourceKey: "workspace:src-notes", targetId: "src-notes", operation: "create" }),
      ]),
    );

    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    expect(workspaceRows()).toEqual([
      { id: "src-notes", agentId: null },
      { id: "tgt-engram", agentId: "engram" },
      { id: "tgt-general", agentId: "general" },
    ]);
    expect(readFileSync(join(workspacePath("tgt-general"), "NOTES.md"), "utf-8")).toBe("the target's own");
  });

  it("overwrite writes a built-in agent's Workspace in place, and never Engram's or Engram", async () => {
    const importId = await backUpSourceAndBecomeTarget();
    const resolution = {
      perEntity: {
        "agent:engram": "overwrite" as const,
        "workspace:src-engram": "overwrite" as const,
        "workspace:src-general": "overwrite" as const,
      },
      missingDeps: "abort" as const,
    };
    const plan = planImport(importId, resolution);
    expect(plan?.entities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceKey: "agent:engram", targetId: "engram", operation: "keep" }),
        expect.objectContaining({ sourceKey: "workspace:src-engram", targetId: "tgt-engram", operation: "keep" }),
        expect.objectContaining({
          sourceKey: "workspace:src-general",
          targetId: "tgt-general",
          operation: "overwrite",
        }),
      ]),
    );

    await applyImport(importId, { ...resolution, expectedPlan: plan! });

    expect(workspaceRows()).toEqual([
      { id: "src-notes", agentId: null },
      { id: "tgt-engram", agentId: "engram" },
      { id: "tgt-general", agentId: "general" },
    ]);
    // In the target's own folder, not a new one beside it.
    expect(readFileSync(join(workspacePath("tgt-general"), "work", "plan.md"), "utf-8")).toBe("from the source");
    // General itself is kept, so its own files at the top of its Workspace are too.
    expect(readFileSync(join(workspacePath("tgt-general"), "NOTES.md"), "utf-8")).toBe("the target's own");
  });
});
