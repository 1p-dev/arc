import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../easy-db/orchestration-store.js";
import { createProject } from "../projects/store.js";
import { captureEnv } from "../test-utils/env.js";
import { listAudit } from "./audit.js";
import { resolveSelection } from "./deps.js";
import { setArchiveEntryLimitForTests } from "./entry-limit.js";
import { estimateExport, PartSimulation, estimatedEntryBytes, isCompressible } from "./estimate.js";
import { startExport } from "./export.js";
import { startFullBackup } from "./full-backup.js";
import { BACKUP_SCHEMA_VERSION_V7, INSTANCE_ENTITY_ID, type MasterManifestV7 } from "./full-contracts.js";
import { registerBackupGatewayMethods } from "./gateway.js";
import { StagedArchive } from "./import-archive.js";
import { isMasterManifestV7, SELECTION_KEY_BY_TYPE, SUPPORTED_BACKUP_SCHEMA_VERSIONS } from "./manifest.js";
import { clearBackupSkillRootOverridesForTests, configureSkillRoots } from "./pack.js";
import { DEFAULT_PART_BYTES, exportsRootDir, preparedSetDir } from "./prepared-set.js";
import { getExport, listExports, type ExportRecord } from "./registry.js";
import { configureScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import {
  captureExportProjectGraph,
  INSTANCE_SCOPE_TYPES,
  instanceScopeSelection,
  scopeEligibleIds,
  scopeRequiredProjectIds,
  validateExportScope,
  validateSelectionExclusions,
} from "./scope.js";
import { ZipPartWriter } from "./zip-stream.js";

// The password re-check reads the user signed in on a browser device; these
// tests stand one in for the right password and keep the real refusals.
vi.mock("./reauth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./reauth.js")>();
  return {
    ...actual,
    verifyReauthProof: async (params: Parameters<typeof actual.verifyReauthProof>[0]) =>
      (params.proof as { password?: string } | undefined)?.password === "right" // secret-scan-ok: a test password
        ? { ok: true as const, userId: "tester" }
        : await actual.verifyReauthProof(params),
  };
});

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

/** Every entry of one part under `dir`, read in place the way the import reads it (`StagedArchive`). */
async function extractAllToDir(partPath: string, dir: string): Promise<void> {
  const partNumber = Number(/-part-(\d+)\.zip$/.exec(partPath)?.[1] ?? "1");
  const archive = await StagedArchive.open("test", [{ partNumber, path: partPath }], null);
  try {
    await archive.extractPrefix("", dir);
  } finally {
    archive.close();
  }
}

/** A workspace no project links: invisible to every project scope. */
function seedUnlinkedWorkspace(id = "ws-unlinked"): string {
  const localPath = path.join(root, id === "ws-unlinked" ? "unlinked-workspace" : id);
  fs.mkdirSync(localPath, { recursive: true });
  const now = new Date().toISOString();
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(id, id, id, null, localPath, now, now);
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
  options: {
    includeWorkspaceFiles?: boolean;
    skipOnError?: boolean;
    exclude?: Record<string, string[]>;
    partBytesThreshold?: number;
  } = {},
): Promise<{ record: ExportRecord; parts: string[] }> {
  return new Promise((resolve, reject) => {
    startExport({
      ...(options.partBytesThreshold ? { partBytesThreshold: options.partBytesThreshold } : {}),
      selection: instanceScopeSelection(),
      ...(options.exclude ? { exclude: options.exclude } : {}),
      scope: { kind: "instance" },
      flags: {
        includeDependencies: true,
        includeWorkspaceFiles: options.includeWorkspaceFiles ?? false,
        includeSecrets: false,
        ...(options.skipOnError ? { skipOnError: true } : {}),
      },
      actor: "tester",
      platformVersion: "test",
      onComplete: (record) => {
        if (record.status === "ready") {
          // A whole set keeps every part in the prepared set's directory.
          const dir = preparedSetDir(record.id);
          const parts = fs
            .readdirSync(dir)
            .filter((name) => /-part-\d+\.zip$/.test(name))
            .toSorted()
            .map((name) => path.join(dir, name));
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

  it("leaves out and lists a Memory Space whose folder is no registered Workspace, and backs up the rest", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    // The default agent's Space, provisioned in a folder no Workspace row names
    // (an instance whose config does not list its default agent).
    const folder = path.join(root, "node", ".easy", "workspace");
    fs.mkdirSync(path.join(folder, "memory", "system"), { recursive: true });
    fs.writeFileSync(path.join(folder, "memory", "README.md"), "# Main\n");
    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        "INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("main-mem", folder, path.join(folder, "memory"), now, now);

    const { record, parts } = await runInstanceExport();
    expect(record.status).toBe("ready");
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    const master = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as MasterManifestV7 & {
      skipped?: Array<{ type: string; id: string; reason: string }>;
    };
    const keys = master.entities.map((entity) => `${entity.type}:${entity.id}`);
    expect(keys).toContain(`workspace:${workspaceId}`);
    expect(keys).not.toContain("memorySystem:main-mem");
    expect(master.skipped).toEqual([
      { type: "memorySystem", id: "main-mem", reason: `memory space workspace is not registered: ${folder}` },
    ]);
  });

  it("fails, even when failures may be skipped, when a system store holds a credential", async () => {
    fs.mkdirSync(path.join(state, "telegram"), { recursive: true });
    fs.writeFileSync(path.join(state, "telegram", "notes.txt"), "sk-systemstoreA1b2C3d4E5f6G7h8\n"); // secret-scan-ok: a test canary, not a credential
    await expect(runInstanceExport({ skipOnError: true })).rejects.toThrow("instance/files/state/telegram/notes.txt");
  });
});

describe("sizing a full backup before it starts", () => {
  const plan = async () => ({ mode: "wholeSet" as const, fits: true, freeBytes: 10 * 1024 * 1024 * 1024 });

  it("counts every type and sizes the stores the census gives the instance entity, secrets only when ticked", async () => {
    seedUnlinkedWorkspace();
    seedSharedSkill();
    fs.writeFileSync(path.join(state, ".env"), `EXTRA=${"x".repeat(4000)}\n`);
    fs.mkdirSync(path.join(state, "branding"), { recursive: true });
    fs.writeFileSync(path.join(state, "branding", "logo.svg"), "<svg/>".repeat(100));
    const flags = { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false };
    const off = await estimateExport({ scope: { kind: "instance" }, flags }, { plan, partBytes: 1024 * 1024 });
    const on = await estimateExport(
      { scope: { kind: "instance" }, flags: { ...flags, includeSecrets: true } },
      { plan, partBytes: 1024 * 1024 },
    );
    expect(off.response.counts).toMatchObject({ instance: 1, workspace: 1, skill: 1 });
    expect(off.response.bytes).toBeGreaterThan(600);
    expect(on.response.bytes - off.response.bytes).toBeGreaterThanOrEqual(4000);
    expect(off.response.archiveBytes).toBeGreaterThan(0);
    expect(off.response).toMatchObject({ mode: "wholeSet", fits: true, partCount: 1 });
    expect(off.summary).toMatchObject({
      hasInstanceEntity: true,
      includesSecrets: false,
      restoredBytes: off.response.bytes,
    });
    expect(on.summary.includesSecrets).toBe(true);
  });

  it("counts content deflate cannot shrink at its whole size, so the estimate is never below the backup", async () => {
    // A fixed ratio of 0.6 over everything said 8.94 GB for a backup of 15.09 GB:
    // photos, models and archives do not shrink.
    fs.mkdirSync(path.join(state, "branding"), { recursive: true });
    fs.writeFileSync(path.join(state, "branding", "photo.png"), randomBytes(3 * 1024 * 1024));
    fs.writeFileSync(path.join(state, "branding", "notes.json"), JSON.stringify({ note: "x".repeat(200_000) }));
    const flags = { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false };
    const estimate = await estimateExport(
      { scope: { kind: "instance" }, flags },
      { plan, partBytes: DEFAULT_PART_BYTES },
    );
    expect(estimate.response.archiveBytes).toBeGreaterThanOrEqual(3 * 1024 * 1024);

    const { record } = await runInstanceExport();
    expect(record.totalBytes).toBeGreaterThan(3 * 1024 * 1024);
    expect(estimate.response.archiveBytes).toBeGreaterThanOrEqual(record.totalBytes!);
  });

  it("judges a file's kind by its extension: text and databases shrink, media, models and the unnamed do not", () => {
    for (const shrinks of ["memory/notes.md", "a/b.JSONL", "state/usage.db", "x/y.sqlite3", "site/index.html"]) {
      expect(isCompressible(shrinks), shrinks).toBe(true);
    }
    for (const whole of ["photo.png", "clip.mp4", "weights.bin", "archive.zip", "Default/Cookies", ".env", "noext"]) {
      expect(isCompressible(whole), whole).toBe(false);
    }
    expect(estimatedEntryBytes("weights.bin", 1000)).toBeGreaterThan(1000);
    expect(estimatedEntryBytes("notes.md", 1000)).toBeLessThan(1000);
  });

  it("counts parts the way the writer cuts them, a file larger than a part filling one of its own", async () => {
    const partBytes = 1024 * 1024;
    const sizes = [700_000, 700_000, 100_000, 2_500_000, 700_000, 10_000];
    const dir = path.join(root, "simulated-parts");
    fs.mkdirSync(dir, { recursive: true });
    const writer = new ZipPartWriter({ outDir: dir, exportId: "sim", partBytesThreshold: partBytes });
    const simulation = new PartSimulation(partBytes);
    for (const [index, size] of sizes.entries()) {
      const file = path.join(root, `entry-${index}.bin`);
      fs.writeFileSync(file, randomBytes(size));
      await writer.appendFile(file, `files/entry-${index}.bin`);
      simulation.add(size, estimatedEntryBytes(`files/entry-${index}.bin`, size));
    }
    await writer.ensureOpen();
    await writer.append("manifest.json", "{}");
    simulation.finish(2);
    const written = await writer.close();
    // 700k | 700k + 100k | 2.5M alone | 700k + 10k + the manifest.
    expect(written.length).toBe(4);
    expect(simulation.partCount).toBe(written.length);
    expect(simulation.largestPartBytes).toBeGreaterThanOrEqual(Math.max(...written.map((part) => part.bytes)));
  });

  it("counts at least the parts a real backup writes, and hands the plan its largest part", async () => {
    // The writer cuts parts on bytes appended, before compression: archive bytes
    // over the part size (17 parts said, 35 written) undercounts whatever deflate
    // cannot shrink.
    const partBytes = 1024 * 1024;
    fs.mkdirSync(path.join(state, "branding", "photos"), { recursive: true });
    for (let n = 0; n < 64; n++) {
      fs.writeFileSync(path.join(state, "branding", "photos", `photo-${n}.jpg`), randomBytes(128 * 1024));
    }
    fs.writeFileSync(path.join(state, "branding", "poster.png"), randomBytes(2_500_000));
    const seen: Array<{ archiveBytes: number; largestPartBytes?: number }> = [];
    const spy = async (archiveBytes: number, options?: { largestPartBytes?: number }) => {
      seen.push({ archiveBytes, ...options });
      return await plan();
    };
    const flags = { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false };
    const estimate = await estimateExport({ scope: { kind: "instance" }, flags }, { plan: spy, partBytes });

    const { parts } = await runInstanceExport({ partBytesThreshold: partBytes });
    expect(parts.length).toBeGreaterThanOrEqual(9);
    expect(estimate.response.partCount).toBeGreaterThanOrEqual(parts.length);
    expect(seen).toHaveLength(1);
    expect(seen[0].largestPartBytes).toBeGreaterThanOrEqual(2_500_000);
  });

  it("answers over the gateway, and lists every item of a type in the instance scope", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const call = async (method: string, params: Record<string, unknown>) =>
      await new Promise<{ ok: boolean; payload?: unknown; error?: { code: string } }>((resolve) => {
        void handlers.get(method)!({
          params,
          respond: (ok: boolean, payload?: unknown, error?: { code: string }) => resolve({ ok, payload, error }),
        });
      });

    const estimate = await call("backup.export.estimate", {
      scope: { kind: "instance" },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    });
    expect(estimate.ok).toBe(true);
    expect(estimate.payload).toMatchObject({ counts: { instance: 1, workspace: 1 } });
    expect(Object.keys(estimate.payload as object).toSorted()).toEqual(
      ["archiveBytes", "bytes", "counts", "fits", "freeBytes", "mode", "partCount"].toSorted(),
    );
    expect((await call("backup.export.estimate", {})).error?.code).toBe("scope_required");

    const candidates = await call("backup.export.candidates", { type: "workspace", scope: { kind: "instance" } });
    expect(candidates.ok).toBe(true);
    expect((candidates.payload as { items: Array<{ id: string }> }).items.map((item) => item.id)).toContain(
      workspaceId,
    );
  });
});

describe("a project scope, an exclusion and the full backup", () => {
  it("exports none of a type the project has no members of", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const project = createProject({ name: "No workspaces" });
    const scope = { kind: "project", projectId: project.id } as const;
    const eligible = scopeEligibleIds(scope, { workspaces: "all" }, captureExportProjectGraph(scope));
    // No membership means none, not every workspace on the instance.
    expect(eligible?.workspace).toEqual(new Set());
    const resolved = await resolveSelection({ workspaces: "all" }, true, {
      eligibleIds: eligible,
      projectIds: [project.id],
    });
    expect(resolved.map((entity) => entity.id)).not.toContain(workspaceId);
    expect(resolved).toEqual([]);
  });

  it('keeps "all" with its exclusions in the record and the manifest, and leaves the ids out of the archive', async () => {
    const kept = seedUnlinkedWorkspace("ws-kept");
    const left = seedUnlinkedWorkspace("ws-left");
    const exclude = { workspaces: [left] };
    const { record, parts } = await runInstanceExport({ exclude });
    expect(record.selection.workspaces).toBe("all");
    expect(getExport(record.id)).toMatchObject({ selection: { workspaces: "all" }, exclude });
    const dir = path.join(root, "extracted-exclude");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    const master = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as MasterManifestV7;
    expect(master.selection.workspaces).toBe("all");
    expect(master.exclude).toEqual(exclude);
    const ids = master.entities.filter((entity) => entity.type === "workspace").map((entity) => entity.id);
    expect(ids).toContain(kept);
    expect(ids).not.toContain(left);
  });

  it('refuses an exclusion that is not against "all", or of the instance itself', () => {
    expect(() => validateSelectionExclusions({ workspaces: ["a"] }, { workspaces: ["a"] })).toThrow(
      /needs that selection/,
    );
    expect(() => validateSelectionExclusions({ instance: "all" }, { instance: ["instance"] })).toThrow(
      /cannot be excluded/,
    );
    expect(() => validateSelectionExclusions({ agents: "all" }, { nonsense: ["x"] } as never)).toThrow(
      /unknown selection key/,
    );
    expect(() => validateSelectionExclusions({ agents: "all" }, { agents: ["main"] })).not.toThrow();
  });

  it("prepares a full backup through startFullBackup: the instance scope, workspace files and agent skills", async () => {
    seedUnlinkedWorkspace();
    const started = await startFullBackup({ actor: "tester", includeSecrets: false });
    expect(started).toMatchObject({ exportId: expect.any(String), mode: "wholeSet" });
    await vi.waitFor(() => expect(getExport(started.exportId)?.status).toBe("ready"), { timeout: 30_000 });
    const record = getExport(started.exportId)!;
    expect(record.scope).toEqual({ kind: "instance" });
    expect(record.flags).toMatchObject({ includeWorkspaceFiles: true, includeSecrets: false });
    const start = listAudit(1, 0, { action: "export.start", targetId: started.exportId })[0];
    expect(start?.details?.flags).toMatchObject({ includeAgentSkills: true, includeWorkspaceFiles: true });
  });

  it("refuses, before a part is written, a full backup with more files than a restore reads, naming the busiest folders", async () => {
    const files = (folder: string, count: number) => {
      fs.mkdirSync(path.join(home, folder), { recursive: true });
      for (let n = 0; n < count; n++) {
        fs.writeFileSync(path.join(home, folder, `file-${n}.js`), "x");
      }
    };
    for (let p = 0; p < 6; p++) {
      files(`workspaces/app/node_modules/package-${p}`, 10);
      files(`workspaces/web/node_modules/package-${p}`, 5);
    }
    files("workspaces/app/src", 8);
    setArchiveEntryLimitForTests(50);
    try {
      const refused = await startFullBackup({ actor: "tester", includeSecrets: false }).catch(
        (error: unknown) => error,
      );
      expect(refused).toMatchObject({ code: "too_many_files" });
      // Everything was counted, dependency folders included, and nothing was left out to make it fit.
      expect((refused as Error).message).toMatch(
        /^This backup would hold about [\d,]+ files, more than the 50 a restore reads\. The folders with the most files: workspaces\/app\/node_modules: 60 files; workspaces\/web\/node_modules: 30 files; workspaces\/app\/src: 8 files/,
      );
      expect((refused as Error).message).toMatch(/Clean them up or leave them out, then try again\.$/);
      expect(listExports()).toEqual([]);
      expect(fs.readdirSync(exportsRootDir())).toEqual([]);
    } finally {
      setArchiveEntryLimitForTests(null);
    }
  });

  it("encrypts a backup with a passphrase, and refuses secrets without one", async () => {
    seedUnlinkedWorkspace();
    await expect(startFullBackup({ actor: "tester", includeSecrets: true })).rejects.toMatchObject({
      code: "passphrase_required",
    });
    await expect(
      startFullBackup({ actor: "tester", includeSecrets: false, passphrase: "short" }),
    ).rejects.toMatchObject({ code: "weak_passphrase" });
    const passphrase = "correct horse battery staple"; // secret-scan-ok: a test passphrase
    const started = await startFullBackup({ actor: "tester", includeSecrets: false, passphrase });
    await vi.waitFor(() => expect(getExport(started.exportId)?.status).toBe("ready"), { timeout: 30_000 });
    const names = fs.readdirSync(preparedSetDir(started.exportId));
    expect(names.some((name) => name.endsWith("-part-001.zip.age"))).toBe(true);
    expect(names.some((name) => /-part-\d+\.zip$/.test(name))).toBe(false);
  });

  it("answers backup.export.start with the export and its mode, and refuses a bad scope by code", async () => {
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const call = async (params: Record<string, unknown>) =>
      await new Promise<{ ok: boolean; payload?: unknown; error?: { code: string } }>((resolve) => {
        void handlers.get("backup.export.start")!({
          params,
          respond: (ok: boolean, payload?: unknown, error?: { code: string }) => resolve({ ok, payload, error }),
        });
      });
    const flags = { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false };
    // A full backup asks for the password again.
    expect(await call({ scope: { kind: "instance" }, flags })).toMatchObject({
      ok: false,
      error: { code: "reauth_required" },
    });
    const started = await call({ scope: { kind: "instance" }, flags, reauth: { password: "right" } }); // secret-scan-ok: a test password
    expect(started.ok).toBe(true);
    expect(started.payload).toMatchObject({ exportId: expect.any(String), mode: "wholeSet" });
    await vi.waitFor(
      () => expect(getExport((started.payload as { exportId: string }).exportId)?.status).toBe("ready"),
      { timeout: 30_000 },
    );
    const refused = await call({ scope: { kind: "global" }, selection: { agents: "all" }, flags });
    expect(refused).toMatchObject({ ok: false, error: { code: "invalid_scope" } });
    const badExclude = await call({
      scope: { kind: "instance" },
      exclude: { instance: ["instance"] },
      flags,
      reauth: { password: "right" }, // secret-scan-ok: a test password
    });
    expect(badExclude).toMatchObject({ ok: false, error: { code: "invalid_scope" } });
  });
});
