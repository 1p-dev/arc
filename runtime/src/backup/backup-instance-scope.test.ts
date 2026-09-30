import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../easy-db/orchestration-store.js";
import { createProject } from "../projects/store.js";
import { captureEnv } from "../test-utils/env.js";
import { listAudit } from "./audit.js";
import { startExport } from "./export.js";
import { BACKUP_SCHEMA_VERSION_V7, INSTANCE_ENTITY_ID, type MasterManifestV7 } from "./full-contracts.js";
import { extractAllToDir } from "./import-archive.js";
import { isMasterManifestV7, SELECTION_KEY_BY_TYPE, SUPPORTED_BACKUP_SCHEMA_VERSIONS } from "./manifest.js";
import { clearBackupSkillRootOverridesForTests, configureSkillRoots } from "./pack.js";
import type { ExportRecord } from "./registry.js";
import { configureScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import {
  captureExportProjectGraph,
  INSTANCE_SCOPE_TYPES,
  instanceScopeSelection,
  scopeEligibleIds,
  scopeRequiredProjectIds,
  validateExportScope,
} from "./scope.js";

// The `instance` scope is "everything": every type, project member or not,
// global types included, plus the `instance` singleton, in one archive. The
// project scopes reach only project members and refuse global types, which is
// why a full backup needs a scope of its own.

const ENV_KEYS = ["HOME", "EASY_HOME", "OPENCLAW_HOME", "EASY_STATE_DIR", "OPENCLAW_STATE_DIR", "EASY_CONFIG_PATH"];

let root = "";
let state = "";
let home = "";
let env: ReturnType<typeof captureEnv>;

beforeEach(() => {
  env = captureEnv(ENV_KEYS);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "instance-scope-"));
  state = path.join(root, "state");
  const nodeHome = path.join(root, "node");
  home = path.join(nodeHome, ".openclaw");
  fs.mkdirSync(path.join(state, "jobs"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  process.env.HOME = nodeHome;
  process.env.EASY_STATE_DIR = state;
  setOrchestrationDbPathForTests(path.join(state, "jobs", "orchestration.db"));
  setEasyDbPathForTests(path.join(state, "easy.db"));
  getOrchestrationDb();
  getEasyDb();
  configureSkillRoots([path.join(home, "custom-skills")]);
  configureScheduledTaskAdapter({
    list: async () => [],
    getJob: () => undefined,
    restorePortable: async (job) => job,
    remove: async () => ({ removed: false }),
  });
});

afterEach(() => {
  configureScheduledTaskAdapter(null);
  clearBackupSkillRootOverridesForTests();
  closeOrchestrationDb();
  closeEasyDb();
  setOrchestrationDbPathForTests(null);
  setEasyDbPathForTests(null);
  env.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A workspace no project links: invisible to every project scope. */
function seedUnlinkedWorkspace(): string {
  const id = "ws-unlinked";
  const localPath = path.join(root, "unlinked-workspace");
  fs.mkdirSync(localPath, { recursive: true });
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(id, "unlinked", "Unlinked", null, localPath, now, now);
  return id;
}

/** A shared custom skill: a global type, which no project scope may carry. */
function seedSharedSkill(): string {
  const dir = path.join(home, "custom-skills", "greeter");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: greeter\ndescription: Says hello.\n---\n\n# Greeter\n");
  return "greeter";
}

function runInstanceExport(
  options: { includeWorkspaceFiles?: boolean; skipOnError?: boolean } = {},
): Promise<{ record: ExportRecord; parts: string[] }> {
  const parts: string[] = [];
  return new Promise((resolve, reject) => {
    startExport({
      selection: instanceScopeSelection(),
      scope: { kind: "instance" },
      flags: {
        includeDependencies: true,
        includeWorkspaceFiles: options.includeWorkspaceFiles ?? false,
        includeSecrets: false,
        ...(options.skipOnError ? { skipOnError: true } : {}),
      },
      actor: "tester",
      platformVersion: "test",
      onPartFinalized: async ({ path: partPath, filename }) => {
        parts.push(partPath);
        return { serveToken: `tok-${filename}` }; // secret-scan-ok: a test serve token, not a credential
      },
      onComplete: (record) => {
        if (record.status === "ready") {
          resolve({ record, parts });
        } else {
          reject(new Error(record.error ?? "export failed"));
        }
      },
    });
  });
}

describe("the instance scope", () => {
  it("selects every type a packer carries, global types and the instance singleton included", () => {
    const selection = instanceScopeSelection();
    expect(selection.instance).toBe("all");
    expect(selection.skills).toBe("all");
    expect(selection.systemNotes).toBe("all");
    expect(selection.flowProviders).toBe("all");
    expect(selection.projects).toBeUndefined();
    expect(INSTANCE_SCOPE_TYPES.map((type) => SELECTION_KEY_BY_TYPE[type]).toSorted()).toEqual(
      Object.keys(selection).toSorted(),
    );
    expect(() => validateExportScope({ kind: "instance" }, selection)).not.toThrow();
  });

  it("refuses the instance entity in any other scope, and the legacy snapshot in its own", () => {
    expect(() => validateExportScope({ kind: "allProjects" }, { instance: "all" })).toThrow(/instance scope/);
    expect(() => validateExportScope({ kind: "global" }, { instance: "all" })).toThrow(/instance scope/);
    expect(() => validateExportScope({ kind: "instance" }, { projects: "all" })).toThrow(/legacy Projects/);
    expect(() => validateExportScope({ kind: "instance" }, {})).toThrow(/selection is empty/);
  });

  it("sets no project limit and keeps every project, empty ones too", () => {
    const empty = createProject({ name: "Empty" });
    const graph = captureExportProjectGraph({ kind: "instance" });
    expect(graph.projects.map((project) => project.sourceId)).toContain(empty.id);
    expect(scopeEligibleIds({ kind: "instance" }, instanceScopeSelection(), graph)).toBeUndefined();
    expect(scopeRequiredProjectIds({ kind: "instance" }, graph)).toEqual(graph.projects.map((p) => p.sourceId));
  });

  it("reaches unlinked entities and global types in one schema-7 archive with the instance entity", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const skill = seedSharedSkill();
    const empty = createProject({ name: "Nobody's project" });
    // The same selection in the all-projects scope cannot see the workspace:
    // nothing links it to a project.
    const allProjects = captureExportProjectGraph({ kind: "allProjects" });
    expect(
      scopeEligibleIds({ kind: "allProjects" }, { workspaces: "all" }, allProjects)?.workspace?.has(workspaceId),
    ).not.toBe(true);

    const { record, parts } = await runInstanceExport();
    expect(record.status).toBe("ready");
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    const master = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as MasterManifestV7;
    expect(master.schemaVersion).toBe(BACKUP_SCHEMA_VERSION_V7);
    expect(SUPPORTED_BACKUP_SCHEMA_VERSIONS).toContain(master.schemaVersion);
    expect(isMasterManifestV7(master as never)).toBe(true);
    expect(master.scope).toEqual({ kind: "instance" });

    const keys = master.entities.map((entity) => `${entity.type}:${entity.id}`);
    expect(keys).toContain(`workspace:${workspaceId}`);
    expect(keys).toContain(`skill:${skill}`);
    expect(keys.at(-1)).toBe(`instance:${INSTANCE_ENTITY_ID}`);
    expect(master.projects.map((project) => project.sourceId)).toContain(empty.id);

    expect(master.summary.hasInstanceEntity).toBe(true);
    expect(master.summary.includesSecrets).toBe(false);
    expect(master.summary.counts.instance).toBe(1);
    expect(master.summary.counts.workspace).toBeGreaterThanOrEqual(1);
    expect(master.summary.restoredBytes).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dir, "instance", "instance.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "instance", "config.json"))).toBe(true);
  });

  it("carries a credential-shaped string in the customer's own file with a warning, never a failure", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const localPath = path.join(root, "unlinked-workspace");
    fs.writeFileSync(path.join(localPath, "notes.md"), "deploy key: sk-customerA1b2C3d4E5f6G7h8\n"); // secret-scan-ok: a test canary, not a credential
    const { record } = await runInstanceExport({ includeWorkspaceFiles: true });
    expect(record.status).toBe("ready");
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount).toBe(1);
    expect(ready?.details?.warnings).toEqual([
      { kind: "tokenShape", archivePath: expect.stringContaining(`workspaces/${workspaceId}/`) },
    ]);
  });

  it("fails, even when failures may be skipped, when a system store holds a credential", async () => {
    fs.mkdirSync(path.join(state, "telegram"), { recursive: true });
    fs.writeFileSync(path.join(state, "telegram", "notes.txt"), "sk-systemstoreA1b2C3d4E5f6G7h8\n"); // secret-scan-ok: a test canary, not a credential
    await expect(runInstanceExport({ skipOnError: true })).rejects.toThrow("instance/files/state/telegram/notes.txt");
  });
});
