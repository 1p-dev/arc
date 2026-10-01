import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import { estimateExport } from "./estimate.js";
import { startExport } from "./export.js";
import { startFullBackup } from "./full-backup.js";
import { BACKUP_SCHEMA_VERSION_V7, INSTANCE_ENTITY_ID, type MasterManifestV7 } from "./full-contracts.js";
import { registerBackupGatewayMethods } from "./gateway.js";
import { StagedArchive } from "./import-archive.js";
import { isMasterManifestV7, SELECTION_KEY_BY_TYPE, SUPPORTED_BACKUP_SCHEMA_VERSIONS } from "./manifest.js";
import { clearBackupSkillRootOverridesForTests, configureSkillRoots } from "./pack.js";
import { BackupPassphrase, passphrasePartEncryption } from "./part-encryption.js";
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
import { SizingPartWriter } from "./sizing-writer.js";
import { ZipPartWriter, type PartStreamEncryption } from "./zip-stream.js";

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
    includeAgentSkills?: boolean;
    skipOnError?: boolean;
    exclude?: Record<string, string[]>;
    partBytesThreshold?: number;
    encryption?: PartStreamEncryption;
  } = {},
): Promise<{ record: ExportRecord; parts: string[] }> {
  return new Promise((resolve, reject) => {
    startExport({
      ...(options.partBytesThreshold ? { partBytesThreshold: options.partBytesThreshold } : {}),
      ...(options.encryption ? { encryption: options.encryption } : {}),
      selection: instanceScopeSelection(),
      ...(options.exclude ? { exclude: options.exclude } : {}),
      scope: { kind: "instance" },
      flags: {
        includeDependencies: true,
        includeWorkspaceFiles: options.includeWorkspaceFiles ?? false,
        includeSecrets: false,
        ...(options.includeAgentSkills ? { includeAgentSkills: true } : {}),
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
            .filter((name) => /-part-\d+\.zip(\.age)?$/.test(name))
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

  it("carries a hosted site's bundle, an installed plugin and a hook that look like they hold a key, each listed as a warning", async () => {
    // The live round trip failed on a minified bundle an agent built: a site's
    // build is the customer's own content, so a key's shape there is flagged,
    // never a reason to refuse the backup.
    const bundle = path.join(state, "canvas", "assets", "index-0D45E3IL.js");
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    fs.writeFileSync(bundle, 'var a="sk-bundleA1b2C3d4E5f6G7h8",b=function(){return a};export{b};\n'); // secret-scan-ok: a test canary, not a credential
    // With EASY_STATE_DIR set, the config dir is the state dir: plugins and hooks live beside canvas.
    const plugin = path.join(state, "extensions", "acme", "dist", "index.js");
    fs.mkdirSync(path.dirname(plugin), { recursive: true });
    fs.writeFileSync(plugin, 'const example = "ghp_vendoredFixtureA1b2C3d4E5f6G7h8";\n'); // secret-scan-ok: a test canary, not a credential
    const hook = path.join(state, "hooks", "greeter", "handler.js");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, 'export const token = "xoxb-hookFixture-A1b2C3d4E5";\n'); // secret-scan-ok: a test canary, not a credential

    const { record, parts } = await runInstanceExport();
    expect(record.status).toBe("ready");
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount).toBe(3);
    const warnings = (ready?.details?.warnings ?? []) as Array<{ archivePath: string }>;
    expect(warnings.map((w) => w.archivePath).toSorted()).toEqual([
      "instance/files/cfg/extensions/acme/dist/index.js",
      "instance/files/cfg/hooks/greeter/handler.js",
      "instance/files/state/canvas/assets/index-0D45E3IL.js",
    ]);
    // Carried as they are: the operator's own files, flagged.
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    expect(
      fs.readFileSync(path.join(dir, "instance", "files", "state", "canvas", "assets", "index-0D45E3IL.js"), "utf8"),
    ).toContain(
      "sk-bundleA1b2C3d4E5f6G7h8", // secret-scan-ok: a test canary, not a credential
    );
  });

  it("never lets a link inside a hosted site carry a system store's credential out as the customer's own", async () => {
    // A link from canvas into the credentials folder, and a canvas that is
    // itself a link: neither is followed, so nothing secret travels and
    // nothing is downgraded to a warning.
    fs.mkdirSync(path.join(state, "credentials"), { recursive: true });
    fs.writeFileSync(path.join(state, "credentials", "token.json"), '{"access": "sk-linkedA1b2C3d4E5f6G7h8"}\n'); // secret-scan-ok: a test canary, not a credential
    fs.mkdirSync(path.join(state, "canvas", "site"), { recursive: true });
    fs.writeFileSync(path.join(state, "canvas", "site", "index.html"), "<p>hello</p>\n");
    fs.symlinkSync(path.join(state, "credentials", "token.json"), path.join(state, "canvas", "site", "token.json"));
    fs.symlinkSync(path.join(state, "credentials"), path.join(state, "canvas", "creds"));

    const { record, parts } = await runInstanceExport();
    expect(record.status).toBe("ready");
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    // The site itself travels (the walk sees the folder), its links do not.
    expect(fs.existsSync(path.join(dir, "instance", "files", "state", "canvas", "site", "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "instance", "files", "state", "canvas", "site", "token.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "instance", "files", "state", "canvas", "creds"))).toBe(false);
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount ?? 0).toBe(0);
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

  it("cuts the parts a real writer cuts, and sizes each at least as large, encrypted or not", async () => {
    const partBytes = 1024 * 1024;
    // Files around the part size, small entries from memory, text and noise.
    const sizes = [700_000, 700_000, 100_000, 2_500_000, 700_000, 10_000, 0, 1];
    const entries = sizes.map((size, index) => {
      const file = path.join(root, `entry-${index}.bin`);
      fs.writeFileSync(file, index % 2 === 0 ? randomBytes(size) : Buffer.from("text ".repeat(size).slice(0, size)));
      return { file, name: `files/entry-${index}.bin`, size };
    });
    const write = async (writer: ZipPartWriter) => {
      for (const [index, entry] of entries.entries()) {
        if (index % 3 === 2) {
          await writer.append(`memory/${entry.name}`, fs.readFileSync(entry.file));
        } else {
          await writer.appendFile(entry.file, entry.name);
        }
      }
      await writer.ensureOpen();
      await writer.append("manifest.json", JSON.stringify({ entries: sizes }));
      return await writer.close();
    };
    const sized = new SizingPartWriter({ partBytesThreshold: partBytes });
    const sizedParts = await write(sized);
    for (const encryption of [
      undefined,
      passphrasePartEncryption(BackupPassphrase.from("sizing test passphrase"), { logN: 10 }),
    ]) {
      const dir = path.join(root, encryption ? "real-encrypted" : "real-plain");
      fs.mkdirSync(dir, { recursive: true });
      const real = await write(
        new ZipPartWriter({
          outDir: dir,
          exportId: "sim",
          partBytesThreshold: partBytes,
          ...(encryption ? { encryption } : {}),
        }),
      );
      // 700k | 700k + 100k | 2.5M alone | 700k + the rest and the manifest.
      expect(real.length).toBe(4);
      expect(sizedParts.length).toBe(real.length);
      for (const [index, part] of real.entries()) {
        expect(sizedParts[index].bytes, `part ${part.partNumber}`).toBeGreaterThanOrEqual(part.bytes);
      }
    }
    expect(sized.appendedBytes).toBe(
      sizes.reduce((sum, size) => sum + size, 0) + Buffer.byteLength(JSON.stringify({ entries: sizes })),
    );
  });

  it("is never below the backup on a mix of text, databases and media, an agent's workspace packed twice included", async () => {
    // Two estimates erred small on a live instance (9.59 GB in 22 parts said,
    // 12.26 GB in 32 written): one assumed compression, and both walked each
    // folder once while the packers carry an agent's workspace through the
    // agent and through its Workspace, and a Memory Space inside it again.
    const workspace = path.join(home, "workspaces", "alice");
    fs.mkdirSync(path.join(workspace, "memory"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "skills", "greet"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "notes.md"), "# Notes\n".repeat(20_000));
    // Text that deflates poorly: base64 noise, as in a bundle with inlined assets.
    fs.writeFileSync(
      path.join(workspace, "data.json"),
      JSON.stringify({ blob: randomBytes(300_000).toString("base64") }),
    );
    fs.writeFileSync(path.join(workspace, "photo.jpg"), randomBytes(400_000));
    fs.writeFileSync(path.join(workspace, "clip.mp4"), randomBytes(900_000));
    fs.writeFileSync(path.join(workspace, "memory", "facts.md"), "fact\n".repeat(30_000));
    fs.writeFileSync(
      path.join(workspace, "skills", "greet", "SKILL.md"),
      "---\nname: greet\ndescription: Greets.\n---\n",
    );
    const configPath = path.join(root, "easy.json");
    process.env.EASY_CONFIG_PATH = configPath;
    fs.writeFileSync(configPath, JSON.stringify({ agents: { list: [{ id: "alice", name: "Alice", workspace }] } }));
    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt, agentId, kind)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'agent')`,
      )
      .run("ws-alice", "alice", "Alice", null, workspace, now, now, "alice");
    getOrchestrationDb()
      .prepare(
        "INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("alice-memory", workspace, path.join(workspace, "memory"), now, now);
    // A database carried whole, and a site bundle in the instance part.
    const usage = new DatabaseSync(path.join(state, "usage.db"));
    usage.exec("CREATE TABLE usage (id INTEGER PRIMARY KEY, note TEXT)");
    const insert = usage.prepare("INSERT INTO usage (note) VALUES (?)");
    for (let n = 0; n < 2_000; n++) {
      insert.run(randomBytes(48).toString("hex"));
    }
    usage.close();
    fs.mkdirSync(path.join(state, "canvas", "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(state, "canvas", "assets", "index.js"),
      `var x="${randomBytes(200_000).toString("base64")}";\n`,
    );

    const partBytes = 512 * 1024;
    const flags = {
      includeDependencies: true,
      includeWorkspaceFiles: true,
      includeAgentSkills: true,
      includeSecrets: false,
    };
    const estimate = await estimateExport({ scope: { kind: "instance" }, flags }, { plan, partBytes });
    const { record, parts } = await runInstanceExport({
      includeWorkspaceFiles: true,
      includeAgentSkills: true,
      partBytesThreshold: partBytes,
    });
    expect(record.status).toBe("ready");
    // The fixture really is packed more than once: more parts than the files on disk fill.
    expect(parts.length).toBeGreaterThanOrEqual(6);
    expect(estimate.response.partCount).toBeGreaterThanOrEqual(parts.length);
    expect(estimate.response.archiveBytes).toBeGreaterThanOrEqual(record.totalBytes!);
    const master = await (async () => {
      const dir = path.join(root, "extracted");
      for (const part of parts) {
        await extractAllToDir(part, dir);
      }
      return JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as MasterManifestV7;
    })();
    expect(estimate.response.bytes).toBeGreaterThanOrEqual(master.summary.restoredBytes);

    // And encrypted, as every part of a backup with secrets is.
    const passphrase = BackupPassphrase.from("never below test passphrase");
    const encrypted = await runInstanceExport({
      includeWorkspaceFiles: true,
      includeAgentSkills: true,
      partBytesThreshold: partBytes,
      encryption: passphrasePartEncryption(passphrase, { logN: 10 }),
    });
    expect(estimate.response.partCount).toBeGreaterThanOrEqual(encrypted.parts.length);
    expect(estimate.response.archiveBytes).toBeGreaterThanOrEqual(encrypted.record.totalBytes!);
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
    // Registered Workspaces: the backup packs what a Workspace row names, and counts what it packs.
    const now = new Date().toISOString();
    for (const slug of ["app", "web"]) {
      getOrchestrationDb()
        .prepare(
          `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(`ws-${slug}`, slug, slug, null, path.join(home, "workspaces", slug), now, now);
    }
    setArchiveEntryLimitForTests(50);
    try {
      const refused = await startFullBackup({ actor: "tester", includeSecrets: false }).catch(
        (error: unknown) => error,
      );
      expect(refused).toMatchObject({ code: "too_many_files" });
      // Everything was counted, dependency folders included, and nothing was left out to make it fit.
      expect((refused as Error).message).toMatch(
        /^This backup would hold about [\d,]+ files, more than the 50 a restore reads\. The folders with the most files: workspaces\/app\/node_modules: 60 files; workspaces\/web\/node_modules: 30 files; /,
      );
      expect((refused as Error).message).toContain("workspaces/app/src: 8 files");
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
