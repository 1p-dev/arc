import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { createProject } from "../projects/store.js";
import { captureEnv } from "../test-utils/env.js";
import { listAudit } from "./audit.js";
import { resolveSelection } from "./deps.js";
import { setArchiveEntryLimitForTests } from "./entry-limit.js";
import {
  clearEstimateCacheForTests,
  estimateExport,
  estimateRunsStarted,
  lookAtBackupSizing,
  measureBackup,
  SIZING_TIME_LIMIT_MS,
  setSizingLimitsForTests,
  SizingBusyError,
} from "./estimate.js";
import { startExport } from "./export.js";
import { startFullBackup, startRefusal } from "./full-backup.js";
import { BACKUP_SCHEMA_VERSION_V7, INSTANCE_ENTITY_ID, type MasterManifestV7 } from "./full-contracts.js";
import { registerBackupGatewayMethods } from "./gateway.js";
import { StagedArchive } from "./import-archive.js";
import { isMasterManifestV7, SELECTION_KEY_BY_TYPE, SUPPORTED_BACKUP_SCHEMA_VERSIONS } from "./manifest.js";
import { workspacePacker } from "./pack-entities.js";
import { OMITTED_VAULT_LIST_ALLOWANCE_BYTES, instancePacker } from "./pack-instance.js";
import { clearBackupSkillRootOverridesForTests, configureSkillRoots } from "./pack.js";
import { BackupPassphrase, passphrasePartEncryption } from "./part-encryption.js";
import {
  DEFAULT_PART_BYTES,
  exportNotesPage,
  exportsRootDir,
  preparedSetDir,
  preparedSetStatus,
} from "./prepared-set.js";
import { deleteExport, getExport, listExports, setExportNotesKeptForTests, type ExportRecord } from "./registry.js";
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
import { setMountInfoForTests } from "./sizing-mounts.js";
import { SizingPartWriter } from "./sizing-writer.js";
import { ObservedZipPartWriter } from "./token-scan.js";
import { setFolderListedHookForTests } from "./verified-walk.js";
import { ZipPartWriter, type PartStreamEncryption } from "./zip-stream.js";

// Counts every opening of the vault service, passing each through: an
// estimate must never open it (it would make its key ring and audit a read).
const vaultServiceCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../vault/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vault/runtime.js")>();
  return {
    ...actual,
    getVaultService: async () => {
      vaultServiceCalls.count += 1;
      return await actual.getVaultService();
    },
  };
});

// The bundle as the export wrote it, so a refused export can say which field held a credential's shape. This test
// failed once in a whole-tree run with "instance/instance.json holds text shaped like a credential" (25 Nov 2026,
// c856315ec2) and never alone; the failure message now names the field and the first characters of the value.
const writtenBundle = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock("./token-scan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./token-scan.js")>();
  class CapturingZipPartWriter extends actual.ObservedZipPartWriter {
    override async append(
      name: string,
      data: Buffer | string,
      options?: Parameters<InstanceType<typeof actual.ObservedZipPartWriter>["append"]>[2],
    ): Promise<void> {
      if (name === "instance/instance.json") {
        writtenBundle.text = typeof data === "string" ? data : data.toString("utf8");
      }
      return await super.append(name, data, options);
    }
  }
  return { ...actual, ObservedZipPartWriter: CapturingZipPartWriter };
});

/** Which string of the written bundle has a credential's shape, its value cut to its first characters. */
async function bundleTokenNote(): Promise<string> {
  const { hasTokenShape } = await import("./token-scan.js");
  if (!writtenBundle.text) {
    return "no instance/instance.json was written";
  }
  const hits: string[] = [];
  const walk = (value: unknown, at: string): void => {
    if (typeof value === "string") {
      if (hasTokenShape(value)) {
        hits.push(`${at}: ${JSON.stringify(value.slice(0, 6))}… (${value.length} chars)`);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${at}[${index}]`));
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (hasTokenShape(key)) {
          hits.push(`a key of ${at}: ${JSON.stringify(key.slice(0, 6))}… (${key.length} chars)`);
        }
        walk(item, `${at}.${key}`);
      }
    }
  };
  try {
    walk(JSON.parse(writtenBundle.text), "bundle");
  } catch {
    return "instance/instance.json is not JSON";
  }
  return hits.length > 0
    ? `credential-shaped in instance/instance.json: ${hits.join("; ")}`
    : "no single string of instance/instance.json has a credential's shape";
}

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

const ENV_KEYS = ["HOME", "PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"];

let root = "";
let state = "";
let home = "";
let env: ReturnType<typeof captureEnv>;

beforeEach(() => {
  writtenBundle.text = undefined;
  clearEstimateCacheForTests();
  env = captureEnv(ENV_KEYS);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "instance-scope-"));
  state = path.join(root, "state");
  const nodeHome = path.join(root, "node");
  home = path.join(nodeHome, ".1p");
  fs.mkdirSync(path.join(state, "jobs"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  process.env.HOME = nodeHome;
  process.env.PLAYER_ONE_STATE_DIR = state;
  setOrchestrationDbPathForTests(path.join(state, "jobs", "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(state, "1p.db"));
  getOrchestrationDb();
  getPlayerOneDb();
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
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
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

/** A gate a test opens: `promise` settles once `resolve` is called. */
function released(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
    expect(record.status, await bundleTokenNote()).toBe("ready");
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

  it("completes a secrets-off full backup when instance.json carries an acca... SHA-256 digest", async () => {
    // Real SHA-256 of '{"siteName":"Canary 71015"}' is accab698bdd98841bfe0cc317f19c0f396f0d76c14e6c59f9ff8a87622dd96c6.
    // Under case-insensitive AWS IAM matching (`ACCA[A-Z0-9]{12,}`), instance/instance.json failed with TokenShapeError.
    const siteSettings = JSON.stringify({ siteName: "Canary 71015" });
    fs.writeFileSync(path.join(state, "site-settings.json"), siteSettings);

    const { record } = await runInstanceExport();
    expect(record.status, await bundleTokenNote()).toBe("ready");
    expect(writtenBundle.text).toContain("accab698bdd98841bfe0cc317f19c0f396f0d76c14e6c59f9ff8a87622dd96c6");
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount ?? 0).toBe(0);
  });

  it("carries a credential-shaped string in the customer's own file with a warning, never a failure", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const localPath = path.join(root, "unlinked-workspace");
    fs.writeFileSync(path.join(localPath, "notes.md"), "deploy key: sk-customerA1b2C3d4E5f6G7h8\n"); // secret-scan-ok: a test canary, not a credential
    const { record } = await runInstanceExport({ includeWorkspaceFiles: true });
    expect(record.status, await bundleTokenNote()).toBe("ready");
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount).toBe(1);
    expect(ready?.details?.warnings).toEqual([
      {
        kind: "tokenShape",
        archivePath: expect.stringContaining(`workspaces/${workspaceId}/`),
        group: `workspaces/${workspaceId}`,
      },
    ]);
  });

  it("leaves out and lists a Memory Space whose folder is no registered Workspace, and backs up the rest", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    // The default agent's Space, provisioned in a folder no Workspace row names
    // (an instance whose config does not list its default agent).
    const folder = path.join(root, "node", ".1p", "workspace");
    fs.mkdirSync(path.join(folder, "memory", "system"), { recursive: true });
    fs.writeFileSync(path.join(folder, "memory", "README.md"), "# Main\n");
    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        "INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("main-mem", folder, path.join(folder, "memory"), now, now);

    const { record, parts } = await runInstanceExport();
    expect(record.status, await bundleTokenNote()).toBe("ready");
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

  it("carries a hosted site's bundle and a plugin's vendored packages that look like they hold a key, listed as warnings", async () => {
    // The live round trip failed on a minified bundle an agent built: a site's
    // build is the customer's own content, so a key's shape there is flagged,
    // never a reason to refuse the backup. So is a plugin's vendored package,
    // once per package however many of its files match.
    const bundle = path.join(state, "canvas", "assets", "index-0D45E3IL.js");
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    fs.writeFileSync(bundle, 'var a="sk-bundleA1b2C3d4E5f6G7h8",b=function(){return a};export{b};\n'); // secret-scan-ok: a test canary, not a credential
    // With PLAYER_ONE_STATE_DIR set, the config dir is the state dir: plugins live beside canvas.
    const vendored = path.join(state, "extensions", "acme", "node_modules", "fixtures-lib");
    fs.mkdirSync(path.join(vendored, "test"), { recursive: true });
    fs.writeFileSync(path.join(vendored, "index.js"), 'const example = "ghp_vendoredFixtureA1b2C3d4E5f6G7h8";\n'); // secret-scan-ok: a test canary, not a credential
    fs.writeFileSync(path.join(vendored, "test", "keys.js"), 'const other = "ghp_vendoredFixtureZ9y8X7w6V5u4T3s2";\n'); // secret-scan-ok: a test canary, not a credential
    fs.writeFileSync(path.join(vendored, "package.json"), '{"name": "fixtures-lib"}\n');
    fs.writeFileSync(path.join(state, "extensions", "acme", "index.js"), "export default {};\n");

    const { record, parts } = await runInstanceExport();
    expect(record.status, await bundleTokenNote()).toBe("ready");
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount).toBe(2);
    const warnings = (ready?.details?.warnings ?? []) as Array<{ archivePath: string }>;
    expect(warnings.map((w) => w.archivePath).toSorted()).toEqual([
      "instance/files/cfg/extensions/acme/node_modules/fixtures-lib/",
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

  it("R4: fails a backup without secrets on a key in a hook's own handler, and in a plugin's own code", async () => {
    const hook = path.join(state, "hooks", "greeter", "handler.ts");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, 'export const token = "xoxb-hookFixture-A1b2C3d4E5";\n'); // secret-scan-ok: a test canary, not a credential
    await expect(runInstanceExport()).rejects.toThrow("instance/files/cfg/hooks/greeter/handler.ts");
    fs.rmSync(path.join(state, "hooks"), { recursive: true, force: true });

    const plugin = path.join(state, "extensions", "acme", "dist", "index.js");
    fs.mkdirSync(path.dirname(plugin), { recursive: true });
    fs.writeFileSync(plugin, 'const key = "ghp_pluginOwnA1b2C3d4E5f6G7h8i9";\n'); // secret-scan-ok: a test canary, not a credential
    await expect(runInstanceExport()).rejects.toThrow("instance/files/cfg/extensions/acme/dist/index.js");
  });

  it("R1, R2: a system store's file hard-linked into a hosted site or a vendored package is scanned as the system store it is", async () => {
    // A second name for a secret store's file gives it no new owner: the
    // packer downgrades only a file with one name.
    fs.writeFileSync(path.join(state, ".env"), "OPENAI_API_KEY=sk-envFileA1b2C3d4E5f6G7h8\n"); // secret-scan-ok: a test canary, not a credential
    fs.mkdirSync(path.join(state, "canvas", "site"), { recursive: true });
    fs.linkSync(path.join(state, ".env"), path.join(state, "canvas", "site", "notes.txt"));
    await expect(runInstanceExport()).rejects.toThrow("instance/files/state/canvas/site/notes.txt");
    fs.rmSync(path.join(state, "canvas"), { recursive: true, force: true });

    fs.writeFileSync(
      path.join(state, "tool-secrets.json"),
      '{"github": {"token": "ghp_toolSecretA1b2C3d4E5f6G7h8i9"}}\n',
    ); // secret-scan-ok: a test canary, not a credential
    const pkg = path.join(state, "extensions", "acme", "node_modules", "cache-pkg");
    fs.mkdirSync(pkg, { recursive: true });
    fs.linkSync(path.join(state, "tool-secrets.json"), path.join(pkg, "cache.dat"));
    await expect(runInstanceExport()).rejects.toThrow(
      "instance/files/cfg/extensions/acme/node_modules/cache-pkg/cache.dat",
    );
    // The control: the same bytes with one name, in the same package, are the customer's own and only warned about.
    fs.rmSync(path.join(pkg, "cache.dat"));
    fs.copyFileSync(path.join(state, "tool-secrets.json"), path.join(pkg, "cache.dat"));
    const { record } = await runInstanceExport();
    expect(record.status, await bundleTokenNote()).toBe("ready");
    expect(listAudit(1, 0, { action: "export.ready", targetId: record.id })[0]?.details?.warningCount).toBe(1);
  });

  it("warns on a hard-linked file whose every name is inside the same hosted site or package, and fails on one reaching outside it", async () => {
    // pnpm builds a site by hard-linking its files to each other: every name inside the site's own store.
    const site = path.join(state, "canvas", "site");
    fs.mkdirSync(path.join(site, "assets"), { recursive: true });
    fs.writeFileSync(path.join(site, "assets", "index.js"), 'var k="sk-pnpmSiteA1b2C3d4E5f6G7h8";\n'); // secret-scan-ok: a test canary, not a credential
    fs.linkSync(path.join(site, "assets", "index.js"), path.join(site, "index.js"));
    const pkg = path.join(state, "extensions", "acme", "node_modules");
    fs.mkdirSync(path.join(pkg, "left-pad"), { recursive: true });
    fs.mkdirSync(path.join(pkg, ".pnpm", "left-pad@1.0.0"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, ".pnpm", "left-pad@1.0.0", "index.js"),
      'var t="ghp_vendoredA1b2C3d4E5f6G7h8i9";\n',
    ); // secret-scan-ok: a test canary, not a credential
    fs.linkSync(path.join(pkg, ".pnpm", "left-pad@1.0.0", "index.js"), path.join(pkg, "left-pad", "index.js"));
    const { record } = await runInstanceExport();
    expect(record.status, await bundleTokenNote()).toBe("ready");
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    const warned = ((ready?.details?.warnings ?? []) as Array<{ archivePath: string }>).map(
      (warning) => warning.archivePath,
    );
    expect(warned).toEqual(
      expect.arrayContaining([
        "instance/files/state/canvas/site/index.js",
        "instance/files/state/canvas/site/assets/index.js",
      ]),
    );
    expect(warned.some((file) => file.includes("extensions/acme/node_modules/"))).toBe(true);

    // A name outside the site, even in another customer's store, is not the site's: the backup fails on it.
    const other = path.join(state, "extensions", "other", "node_modules", "dep");
    fs.mkdirSync(other, { recursive: true });
    fs.linkSync(path.join(site, "index.js"), path.join(other, "copy.js"));
    await expect(runInstanceExport()).rejects.toThrow(
      /(canvas\/site|other\/node_modules\/dep)\/\S+ \(in \S+\) holds text shaped like a credential/,
    );
    fs.rmSync(path.join(other, "copy.js"));
    // And one outside the instance altogether.
    fs.linkSync(path.join(site, "index.js"), path.join(root, "outside.js"));
    await expect(runInstanceExport()).rejects.toThrow("instance/files/state/canvas/site/");
    // Each failed backup knows its kind, for the row's short reason.
    expect(
      listExports()
        .filter((record) => record.status === "failed")
        .map((record) => record.errorCode),
    ).toEqual(["credentialShaped", "credentialShaped"]);
  });

  it("R3, R5: a hosted site's folder swapped for a link after it is listed is never followed, into credentials or live databases", async () => {
    fs.mkdirSync(path.join(state, "credentials"), { recursive: true });
    fs.writeFileSync(path.join(state, "credentials", "token.json"), '{"access": "sk-swappedA1b2C3d4E5f6G7h8"}\n'); // secret-scan-ok: a test canary, not a credential
    const site = path.join(state, "canvas", "site");
    // `creds` becomes a link to the credentials folder; `data` to the
    // orchestration store's folder: live databases, binary, which the scan never reads.
    const targets: Record<string, string> = { creds: path.join(state, "credentials"), data: path.join(state, "jobs") };
    for (const sub of Object.keys(targets)) {
      fs.mkdirSync(path.join(site, sub), { recursive: true });
      fs.writeFileSync(path.join(site, sub, "page.html"), `<p>${sub}</p>\n`);
    }
    expect(fs.readdirSync(path.join(state, "jobs"))).toContain("orchestration.db");
    // Once canvas/site is listed, and before its folders are opened, each is swapped for a link: the race.
    const swapped: string[] = [];
    setFolderListedHookForTests((entries) => {
      for (const entry of entries) {
        const target = targets[entry.name] ?? null;
        const real = path.join(site, entry.name);
        if (target && entry.isDirectory && fs.existsSync(real) && !fs.lstatSync(real).isSymbolicLink()) {
          fs.renameSync(real, path.join(root, `moved-${entry.name}`));
          fs.symlinkSync(target, real);
          swapped.push(entry.name);
        }
      }
    });
    try {
      const { record, parts } = await runInstanceExport();
      expect(record.status, await bundleTokenNote()).toBe("ready");
      // The race happened: both folders were links when the walk came to open them.
      expect(swapped.toSorted()).toEqual(["creds", "data"]);
      const dir = path.join(root, "extracted");
      for (const part of parts) {
        await extractAllToDir(part, dir);
      }
      const carried = (sub: string) => path.join(dir, "instance", "files", "state", "canvas", "site", sub);
      expect(fs.existsSync(carried("creds"))).toBe(false);
      expect(fs.existsSync(carried("data"))).toBe(false);
      expect(listAudit(1, 0, { action: "export.ready", targetId: record.id })[0]?.details?.warningCount ?? 0).toBe(0);
    } finally {
      setFolderListedHookForTests(null);
    }
  });

  it("scans a large file as the archive takes it: a key written into it during the copy fails the backup", async () => {
    // Over the in-memory bound, the file streams from one handle: what is
    // scanned is what is carried, so a change between a scan and a copy
    // cannot slip through, and the part holding it is never finalised.
    const big = path.join(state, "telegram", "updates.log");
    fs.mkdirSync(path.dirname(big), { recursive: true });
    fs.writeFileSync(big, "update line\n".repeat(900_000));
    expect(fs.statSync(big).size).toBeGreaterThan(8 * 1024 * 1024);
    const outDir = path.join(root, "parts-big");
    fs.mkdirSync(outDir);
    const finalised: number[] = [];
    const writer = new ObservedZipPartWriter({
      outDir,
      exportId: "bigscan",
      scanForTokenShapes: true,
      onPartFinalized: async (part) => {
        finalised.push(part.partNumber);
      },
    });
    let written = false;
    const appending = writer.appendFile(big, "instance/files/state/telegram/updates.log", {
      onChunk: () => {
        if (!written) {
          written = true;
          // In place, same file, near its end: after the copy began and before it reaches there.
          const fd = fs.openSync(big, "r+");
          fs.writeSync(fd, "\nsk-writtenDuringCopyA1b2C3d4E5\n", fs.statSync(big).size - 4096); // secret-scan-ok: a test canary, not a credential
          fs.closeSync(fd);
        }
      },
    });
    await expect(appending).rejects.toThrow("instance/files/state/telegram/updates.log");
    expect(written).toBe(true);
    await expect(writer.close()).rejects.toThrow("instance/files/state/telegram/updates.log");
    expect(finalised).toEqual([]);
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
    expect(record.status, await bundleTokenNote()).toBe("ready");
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

/**
 * A sizing packs a full backup's estimate before it is ready, and on a loaded runner that takes longer than
 * `vi.waitFor`'s one-second default: "measures an administrator's estimate…" failed with `expected 'measuring' to be
 * 'ready'` in a check-landing whole-tree run (25 Nov 2026, 2.5 s for the test), and passed alone. The exports'
 * waits here already take 30 s; the sizings' take the same.
 */
const SIZING_WAIT = { timeout: 30_000 };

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
    // Without secrets the bundle carries room for the vault items it leaves out, which an estimate never lists.
    expect(on.response.bytes - (off.response.bytes - OMITTED_VAULT_LIST_ALLOWANCE_BYTES)).toBeGreaterThanOrEqual(4000);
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
    const configPath = path.join(root, "1p.json");
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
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
    expect(record.status, await bundleTokenNote()).toBe("ready");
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

  it("sizes a backup once for two callers asking at once, and answers from that for a while", async () => {
    seedUnlinkedWorkspace();
    const flags = { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false };
    const packs = vi.spyOn(instancePacker, "pack");
    try {
      const runs = estimateRunsStarted();
      const [first, second] = await Promise.all([
        estimateExport({ scope: { kind: "instance" }, flags }, { plan, partBytes: DEFAULT_PART_BYTES }),
        estimateExport({ scope: { kind: "instance" }, flags }, { plan, partBytes: DEFAULT_PART_BYTES }),
      ]);
      expect(estimateRunsStarted() - runs).toBe(1);
      expect(packs).toHaveBeenCalledTimes(1);
      expect(second.response).toEqual(first.response);
      // Asked again a moment later (the tab's Include secrets ticked off and on): the same answer, no new run.
      await estimateExport({ scope: { kind: "instance" }, flags }, { plan, partBytes: DEFAULT_PART_BYTES });
      expect(estimateRunsStarted() - runs).toBe(1);
      expect(packs).toHaveBeenCalledTimes(1);
      // Another backup is its own run.
      await estimateExport(
        { scope: { kind: "instance" }, flags: { ...flags, includeWorkspaceFiles: false } },
        { plan, partBytes: DEFAULT_PART_BYTES },
      );
      expect(estimateRunsStarted() - runs).toBe(2);
    } finally {
      packs.mockRestore();
    }
  });

  it("keys a sizing on what it reads: reordered or extra flags share the run, and only one sizing runs at a time", async () => {
    seedUnlinkedWorkspace();
    let running = 0;
    let most = 0;
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      running += 1;
      most = Math.max(most, running);
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return await original(id, ctx);
      } finally {
        running -= 1;
      }
    });
    try {
      const runs = estimateRunsStarted();
      const flags = { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false };
      const shuffled = {
        includeSecrets: false,
        extra: { nested: [1, 2] },
        includeWorkspaceFiles: false,
        includeDependencies: true,
      };
      await Promise.all([
        estimateExport({ scope: { kind: "instance" }, flags }, { plan, partBytes: DEFAULT_PART_BYTES }),
        estimateExport(
          { scope: { kind: "instance", junk: 1 } as never, flags: shuffled as never },
          { plan, partBytes: DEFAULT_PART_BYTES },
        ),
        // A different backup: its own run, but never at the same time as the first.
        estimateExport(
          { scope: { kind: "instance" }, flags: { ...flags, includeWorkspaceFiles: true } },
          { plan, partBytes: DEFAULT_PART_BYTES },
        ),
      ]);
      expect(estimateRunsStarted() - runs).toBe(2);
      expect(packs).toHaveBeenCalledTimes(2);
      expect(most).toBe(1);
    } finally {
      packs.mockRestore();
    }
  });

  it("stops sizing once every caller has gone, and keeps nothing of it", async () => {
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      await gate.promise;
      return await original(id, ctx);
    });
    try {
      const flags = { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false };
      const runs = estimateRunsStarted();
      const left = new AbortController();
      const asked = measureBackup(
        { scope: { kind: "instance" }, flags, selection: instanceScopeSelection() },
        DEFAULT_PART_BYTES,
        {
          signal: left.signal,
        },
      );
      await vi.waitFor(() => expect(packs).toHaveBeenCalledTimes(1), SIZING_WAIT);
      left.abort(new Error("closed"));
      await expect(asked).rejects.toThrow("closed");
      gate.resolve();
      // The run stopped at its next entry and left no answer behind: the next caller starts afresh.
      await measureBackup(
        { scope: { kind: "instance" }, flags, selection: instanceScopeSelection() },
        DEFAULT_PART_BYTES,
      );
      expect(estimateRunsStarted() - runs).toBe(2);
    } finally {
      packs.mockRestore();
    }
  });

  it("reads a JSON file for an estimate only through a checked handle, never through a link swapped in after listing", async () => {
    const big = path.join(root, "big.json");
    fs.writeFileSync(big, JSON.stringify({ blob: "x".repeat(3 * 1024 * 1024) }));
    const site = path.join(state, "canvas", "site");
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, "data.json"), "{}\n");
    let swapped = false;
    setFolderListedHookForTests((entries) => {
      if (entries.some((entry) => entry.name === "data.json") && !swapped) {
        swapped = true;
        fs.rmSync(path.join(site, "data.json"));
        fs.symlinkSync(big, path.join(site, "data.json"));
      }
    });
    try {
      const estimate = await estimateExport(
        {
          scope: { kind: "instance" },
          flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
        },
        { plan, partBytes: DEFAULT_PART_BYTES },
      );
      expect(swapped).toBe(true);
      // The 3 MB behind the link was never read into the size.
      expect(estimate.response.bytes).toBeLessThan(3 * 1024 * 1024);
    } finally {
      setFolderListedHookForTests(null);
    }
  });

  it("answers an estimate at once while it measures, with how far it has got, and the size once measured", async () => {
    seedUnlinkedWorkspace();
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      await gate.promise;
      return await original(id, ctx);
    });
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const socket = Object.assign(new EventEmitter(), { readyState: 1 });
    const ask = async () =>
      await new Promise<{ ok: boolean; payload?: unknown }>((resolve) => {
        void handlers.get("backup.export.estimate")!({
          params: {
            scope: { kind: "instance" },
            flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
          },
          client: { socket },
          respond: (ok: boolean, payload?: unknown) => resolve({ ok, payload }),
        });
      });
    try {
      const started = performance.now();
      const first = await ask();
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(first).toMatchObject({ ok: true, payload: { state: "measuring" } });
      // The packing is held: the run is listing and sizing, and says so.
      await vi.waitFor(async () => {
        const look = await ask();
        expect(look.payload).toMatchObject({ state: "measuring", progress: { entitiesTotal: expect.any(Number) } });
        expect((look.payload as { progress: { entitiesTotal: number } }).progress.entitiesTotal).toBeGreaterThan(0);
      }, SIZING_WAIT);
      gate.resolve();
      await vi.waitFor(
        async () => expect((await ask()).payload).toMatchObject({ state: "ready", counts: { workspace: 1 } }),
        SIZING_WAIT,
      );
    } finally {
      gate.resolve();
      packs.mockRestore();
    }
  });

  it("keeps measuring while the page that asked is open, and stops once it closes", async () => {
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      await gate.promise;
      return await original(id, ctx);
    });
    const request = {
      scope: { kind: "instance" as const },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      selection: instanceScopeSelection(),
    };
    try {
      const runs = estimateRunsStarted();
      const socket = Object.assign(new EventEmitter(), { readyState: 1 });
      expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, { socket }).state).toBe("measuring");
      // Asked again over the same connection: the same run, one listener on the socket.
      expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, { socket }).state).toBe("measuring");
      expect(socket.listenerCount("close")).toBe(1);
      await vi.waitFor(() => expect(packs).toHaveBeenCalledTimes(1), SIZING_WAIT);
      // The page goes away: the run stops, and keeps nothing.
      socket.emit("close");
      gate.resolve();
      await vi.waitFor(
        () => expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, null).state).toBe("measuring"),
        SIZING_WAIT,
      );
      expect(estimateRunsStarted() - runs).toBe(2);
      // Asked with no connection to watch (in process), the run goes on to the end.
      await vi.waitFor(
        () => expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, null).state).toBe("ready"),
        SIZING_WAIT,
      );
      expect(estimateRunsStarted() - runs).toBe(2);
    } finally {
      gate.resolve();
      packs.mockRestore();
    }
  });

  // Four backups, told apart in the packer by what each carries.
  const sizingOf = (includeWorkspaceFiles: boolean, includeSecrets: boolean) => ({
    scope: { kind: "instance" as const },
    flags: { includeDependencies: true, includeWorkspaceFiles, includeSecrets },
    selection: instanceScopeSelection(),
  });
  const labelOf = (ctx: { includeWorkspaceFiles: boolean; includeSecrets: boolean }) =>
    `${ctx.includeWorkspaceFiles ? "files" : "plain"}${ctx.includeSecrets ? "+secrets" : ""}`;

  it("keeps one sizing run going per connection: a page asking for another backup lets the last one go", async () => {
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      await gate.promise;
      return await original(id, ctx);
    });
    const first = sizingOf(false, false);
    const second = sizingOf(true, false);
    try {
      const runs = estimateRunsStarted();
      const socket = Object.assign(new EventEmitter(), { readyState: 1 });
      expect(lookAtBackupSizing(first, DEFAULT_PART_BYTES, { socket }).state).toBe("measuring");
      await vi.waitFor(() => expect(packs).toHaveBeenCalledTimes(1), SIZING_WAIT);
      // The page changes a tick box: the same connection asks for another backup.
      expect(lookAtBackupSizing(second, DEFAULT_PART_BYTES, { socket }).state).toBe("measuring");
      expect(socket.listenerCount("close")).toBe(1);
      gate.resolve();
      // The second backup is measured to the end: the check can see a finished run.
      await vi.waitFor(
        () => expect(lookAtBackupSizing(second, DEFAULT_PART_BYTES, { socket }).state).toBe("ready"),
        SIZING_WAIT,
      );
      // The first stopped, though it held the slot first: it left no answer, and asking again starts it afresh.
      expect(lookAtBackupSizing(first, DEFAULT_PART_BYTES, null).state).toBe("measuring");
      expect(estimateRunsStarted() - runs).toBe(3);
      await vi.waitFor(
        () => expect(lookAtBackupSizing(first, DEFAULT_PART_BYTES, null).state).toBe("ready"),
        SIZING_WAIT,
      );
    } finally {
      gate.resolve();
      packs.mockRestore();
    }
  });

  it("refuses a sizing past a full queue, but never a backup start", async () => {
    setSizingLimitsForTests({ queued: 1 });
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      await gate.promise;
      return await original(id, ctx);
    });
    try {
      // One run holds the slot and one waits: the queue is full.
      expect(lookAtBackupSizing(sizingOf(false, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      expect(lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      expect(() => lookAtBackupSizing(sizingOf(false, true), DEFAULT_PART_BYTES, null)).toThrow(SizingBusyError);
      // Asking again for a run already queued joins it: that is never refused.
      expect(lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      // A backup start is queued however long the queue is, and is measured.
      const started = measureBackup(sizingOf(false, true), DEFAULT_PART_BYTES, { fresh: true, priority: true });
      gate.resolve();
      expect((await started).measure.archiveBytes).toBeGreaterThan(0);
      // Once the queue has room, the refused backup is measured like any other.
      await vi.waitFor(
        () => expect(lookAtBackupSizing(sizingOf(true, true), DEFAULT_PART_BYTES, null).state).toBe("ready"),
        SIZING_WAIT,
      );
    } finally {
      gate.resolve();
      packs.mockRestore();
      setSizingLimitsForTests({ queued: null });
    }
  });

  it("measures a backup start ahead of the runs that only answer estimates", async () => {
    const gate = released();
    const order: string[] = [];
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      order.push(labelOf(ctx));
      await gate.promise;
      return await original(id, ctx);
    });
    try {
      expect(lookAtBackupSizing(sizingOf(false, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      expect(lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      const started = measureBackup(sizingOf(false, true), DEFAULT_PART_BYTES, { fresh: true, priority: true });
      await vi.waitFor(() => expect(order).toEqual(["plain"]), SIZING_WAIT);
      gate.resolve();
      await started;
      await vi.waitFor(
        () => expect(lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, null).state).toBe("ready"),
        SIZING_WAIT,
      );
      // The start went second, though it asked last.
      expect(order).toEqual(["plain", "plain+secrets", "files"]);
    } finally {
      gate.resolve();
      packs.mockRestore();
    }
  });

  it("fails a run that holds the slot past the time limit, and the next run gets the slot", async () => {
    // The limit's timer is the only clock faked: the run is stopped when the test says the limit has passed, not
    // when a loaded machine happens to take 200 ms, which would also stop the run that is meant to be measured.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stuck = released();
    const entered = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      if (!ctx.includeWorkspaceFiles) {
        // A read that never returns, and does not look at the abort.
        entered.resolve();
        await stuck.promise;
      }
      return await original(id, ctx);
    });
    try {
      const runs = estimateRunsStarted();
      const held = measureBackup(sizingOf(false, false), DEFAULT_PART_BYTES);
      const next = measureBackup(sizingOf(true, false), DEFAULT_PART_BYTES);
      const heldFailed = expect(held).rejects.toThrow("took longer than");
      await entered.promise;
      await vi.advanceTimersByTimeAsync(SIZING_TIME_LIMIT_MS);
      await heldFailed;
      // The read is still stuck, yet the run behind it is measured.
      expect((await next).measure.archiveBytes).toBeGreaterThan(0);
      // The failure is kept a while: a page asking again sees it, and does not start the stuck run again.
      expect(() => lookAtBackupSizing(sizingOf(false, false), DEFAULT_PART_BYTES, null)).toThrow("took longer than");
      expect(estimateRunsStarted() - runs).toBe(2);
    } finally {
      stuck.resolve();
      packs.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps one sizing run per person, over all of their pages, and leaves another person's alone", async () => {
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      await gate.promise;
      return await original(id, ctx);
    });
    try {
      const runs = estimateRunsStarted();
      const page = () => Object.assign(new EventEmitter(), { readyState: 1 });
      const [first, second, bobs] = [page(), page(), page()];
      // Alice asks on one page, Bob for another backup on his.
      expect(
        lookAtBackupSizing(sizingOf(false, false), DEFAULT_PART_BYTES, { socket: first }, { owner: "alice" }).state,
      ).toBe("measuring");
      expect(
        lookAtBackupSizing(sizingOf(false, true), DEFAULT_PART_BYTES, { socket: bobs }, { owner: "bob" }).state,
      ).toBe("measuring");
      // Alice asks for another backup on a second page: her first run goes, though that page is still open.
      expect(
        lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, { socket: second }, { owner: "alice" }).state,
      ).toBe("measuring");
      expect(first.listenerCount("close")).toBe(0);
      gate.resolve();
      await vi.waitFor(
        () =>
          expect(
            lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, { socket: second }, { owner: "alice" }).state,
          ).toBe("ready"),
        SIZING_WAIT,
      );
      // Bob's run went on to its end; Alice's first left no answer.
      expect(lookAtBackupSizing(sizingOf(false, true), DEFAULT_PART_BYTES, null).state).toBe("ready");
      expect(lookAtBackupSizing(sizingOf(false, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      expect(estimateRunsStarted() - runs).toBe(4);
      await vi.waitFor(
        () => expect(lookAtBackupSizing(sizingOf(false, false), DEFAULT_PART_BYTES, null).state).toBe("ready"),
        SIZING_WAIT,
      );
    } finally {
      gate.resolve();
      packs.mockRestore();
    }
  });

  it("measures an administrator's estimate ahead of other estimates, and never turns it away", async () => {
    setSizingLimitsForTests({ queued: 1 });
    const gate = released();
    const order: string[] = [];
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      order.push(labelOf(ctx));
      await gate.promise;
      return await original(id, ctx);
    });
    try {
      expect(lookAtBackupSizing(sizingOf(false, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      expect(lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, null).state).toBe("measuring");
      // The queue is full for anyone else...
      expect(() => lookAtBackupSizing(sizingOf(true, true), DEFAULT_PART_BYTES, null)).toThrow(SizingBusyError);
      // ...not for the administrator, who goes ahead of the estimate already waiting.
      expect(lookAtBackupSizing(sizingOf(false, true), DEFAULT_PART_BYTES, null, { admin: true }).state).toBe(
        "measuring",
      );
      await vi.waitFor(() => expect(order).toEqual(["plain"]), SIZING_WAIT);
      gate.resolve();
      await vi.waitFor(
        () => expect(lookAtBackupSizing(sizingOf(true, false), DEFAULT_PART_BYTES, null).state).toBe("ready"),
        SIZING_WAIT,
      );
      expect(order).toEqual(["plain", "plain+secrets", "files"]);
    } finally {
      gate.resolve();
      packs.mockRestore();
      setSizingLimitsForTests({ queued: null });
    }
  });

  it("keeps a sizing stopped at the time limit failed until someone asks again on purpose", async () => {
    // Only the limit's timer is faked (see the test above): the run Measure again starts must not be stopped by a
    // 200 ms real-time limit while it measures on a loaded machine.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stuck = released();
    const entered = released();
    const original = instancePacker.pack.bind(instancePacker);
    let first = true;
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      if (first) {
        first = false;
        entered.resolve();
        await stuck.promise;
      }
      return await original(id, ctx);
    });
    const request = sizingOf(false, false);
    try {
      const runs = estimateRunsStarted();
      expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, null).state).toBe("measuring");
      await entered.promise;
      await vi.advanceTimersByTimeAsync(SIZING_TIME_LIMIT_MS);
      expect(() => lookAtBackupSizing(request, DEFAULT_PART_BYTES, null)).toThrow("took longer than");
      // Long after an ordinary failure would be forgotten, a page that is only polling still reads the failure...
      const later = Date.now() + 10 * 60_000;
      const now = vi.spyOn(Date, "now").mockReturnValue(later);
      try {
        expect(() => lookAtBackupSizing(request, DEFAULT_PART_BYTES, null)).toThrow("took longer than");
        expect(estimateRunsStarted() - runs).toBe(1);
        // ...and Measure again tries once more.
        expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, null, { retry: true }).state).toBe("measuring");
        expect(estimateRunsStarted() - runs).toBe(2);
      } finally {
        now.mockRestore();
      }
      await vi.waitFor(
        () => expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, null).state).toBe("ready"),
        SIZING_WAIT,
      );
    } finally {
      stuck.resolve();
      packs.mockRestore();
      vi.useRealTimers();
    }
  });

  it("names a workspace on a network mount as not measured, sizes the rest, and plans the rolling window", async () => {
    seedUnlinkedWorkspace();
    const share = path.join(root, "unlinked-workspace");
    fs.writeFileSync(path.join(share, "video.bin"), randomBytes(3 * 1024 * 1024));
    const real = fs.realpathSync(share);
    const mountInfo = (point: string, type: string) =>
      [
        "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
        `90 22 0:52 / ${point.replaceAll(" ", "\\040")} rw,relatime shared:60 - ${type} nas:/export rw`,
      ].join("\n");
    const planned: number[] = [];
    const planner = async (archiveBytes: number) => {
      planned.push(archiveBytes);
      return { mode: "rollingWindow" as const, fits: true, freeBytes: 10 * 1024 * 1024 * 1024 };
    };
    const flags = { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false };
    try {
      setMountInfoForTests(mountInfo(real, "nfs4"));
      const skipped = await estimateExport(
        { scope: { kind: "instance" }, flags },
        { plan: planner, partBytes: DEFAULT_PART_BYTES },
      );
      expect(skipped.response.notMeasured).toEqual([real]);
      expect(skipped.response.archiveBytes).toBeLessThan(3 * 1024 * 1024);
      // A size partly unknown is planned as if it had no end: only the rolling window holds that.
      expect(planned).toEqual([Number.MAX_SAFE_INTEGER]);
      // The same folder on a local disk is measured: the check can see the file it skipped.
      clearEstimateCacheForTests();
      setMountInfoForTests(mountInfo(real, "ext4"));
      const local = await estimateExport(
        { scope: { kind: "instance" }, flags },
        { plan: planner, partBytes: DEFAULT_PART_BYTES },
      );
      expect(local.response.notMeasured).toBeUndefined();
      expect(local.response.archiveBytes).toBeGreaterThan(3 * 1024 * 1024);
      // A network mount holding the instance's own folders is the instance: measured.
      clearEstimateCacheForTests();
      setMountInfoForTests(mountInfo(fs.realpathSync(root), "nfs4"));
      const own = await estimateExport(
        { scope: { kind: "instance" }, flags },
        { plan: planner, partBytes: DEFAULT_PART_BYTES },
      );
      expect(own.response.notMeasured).toBeUndefined();
      expect(own.response.archiveBytes).toBeGreaterThan(3 * 1024 * 1024);
      // The backup itself reads the share as always.
      setMountInfoForTests(mountInfo(real, "nfs4"));
      const { parts } = await runInstanceExport({ includeWorkspaceFiles: true });
      const dir = path.join(root, "extracted");
      for (const part of parts) {
        await extractAllToDir(part, dir);
      }
      expect(fs.existsSync(path.join(dir, "workspaces", "ws-unlinked", "files", "video.bin"))).toBe(true);
    } finally {
      setMountInfoForTests(null);
    }
  });

  it("never opens the vault to size a backup, with or without secrets", async () => {
    vaultServiceCalls.count = 0;
    const vaultFiles = () =>
      [path.join(state, "vault-keys"), path.join(state, "vault.db"), path.join(home, "vault-keys")].filter((file) =>
        fs.existsSync(file),
      );
    for (const includeSecrets of [false, true]) {
      await estimateExport(
        {
          scope: { kind: "instance" },
          flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets },
        },
        { plan, partBytes: DEFAULT_PART_BYTES },
      );
    }
    expect(vaultFiles()).toEqual([]);
    expect(vaultServiceCalls.count).toBe(0);
    // The check can see the vault opened: a real backup without secrets lists its items.
    await runInstanceExport();
    expect(vaultServiceCalls.count).toBeGreaterThan(0);
  });

  it("answers over the gateway, and lists every item of a type in the instance scope", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const call = async (method: string, params: Record<string, unknown>, client?: unknown) =>
      await new Promise<{ ok: boolean; payload?: unknown; error?: { code: string; message?: string } }>((resolve) => {
        void handlers.get(method)!({
          params,
          ...(client ? { client } : {}),
          respond: (ok: boolean, payload?: unknown, error?: { code: string; message?: string }) =>
            resolve({ ok, payload, error }),
        });
      });

    // An estimate with secrets measures the secret stores: it asks for the scope an export with secrets needs.
    const withSecrets = {
      scope: { kind: "instance" },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: true },
    };
    const writer = { connect: { scopes: ["operator.read", "operator.write"] } };
    expect(await call("backup.export.estimate", withSecrets, writer)).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "missing scope: operator.admin" },
    });
    const admin = { connect: { scopes: ["operator.read", "operator.write", "operator.admin"] } };
    expect((await call("backup.export.estimate", withSecrets, admin)).ok).toBe(true);
    // Without secrets, writing is enough.
    expect(
      (
        await call(
          "backup.export.estimate",
          {
            scope: { kind: "instance" },
            flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
          },
          writer,
        )
      ).ok,
    ).toBe(true);

    // Answered at once; asked again until the measuring is done.
    const ask = () =>
      call("backup.export.estimate", {
        scope: { kind: "instance" },
        flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      });
    let estimate = await ask();
    await vi.waitFor(async () => {
      estimate = await ask();
      expect((estimate.payload as { state?: string }).state).toBe("ready");
    });
    expect(estimate.ok).toBe(true);
    expect(estimate.payload).toMatchObject({ state: "ready", counts: { instance: 1, workspace: 1 } });
    expect(Object.keys(estimate.payload as object).toSorted()).toEqual(
      ["archiveBytes", "bytes", "counts", "fits", "freeBytes", "mode", "partCount", "state"].toSorted(),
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
    // Replied at once, before the backup was sized.
    expect(started).toEqual({ exportId: expect.any(String), mode: null });
    await vi.waitFor(() => expect(getExport(started.exportId)?.status).toBe("ready"), { timeout: 30_000 });
    expect((await preparedSetStatus(started.exportId))?.mode).toBe("wholeSet");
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
    // The second folder stays clear of the instance part's row files (one for each table it carries).
    for (let p = 0; p < 6; p++) {
      files(`workspaces/app/node_modules/package-${p}`, 10);
      files(`workspaces/web/node_modules/package-${p}`, 6);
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
      const started = await startFullBackup({ actor: "tester", includeSecrets: false });
      await vi.waitFor(() => expect(startRefusal(started.exportId)?.code).toBe("too_many_files"), { timeout: 30_000 });
      const reason = startRefusal(started.exportId)?.message ?? "";
      // Everything was counted, dependency folders included, and nothing was left out to make it fit.
      expect(reason).toMatch(
        /^This backup would hold about [\d,]+ files, more than the 50 a restore reads\. The folders with the most files: workspaces\/app\/node_modules: 60 files; workspaces\/web\/node_modules: 36 files; /,
      );
      expect(reason).toContain("workspaces/app/src: 8 files");
      expect(reason).toMatch(/Clean them up or leave them out, then try again\.$/);
      // Nothing of it stays: no row, no part; only the reason, for the page waiting on it.
      expect(getExport(started.exportId)).toBeNull();
      expect(listExports()).toEqual([]);
      expect(fs.readdirSync(exportsRootDir())).toEqual([]);
    } finally {
      setArchiveEntryLimitForTests(null);
    }
  });

  it("answers a start at once, listed and reported as preparing, and never builds two full backups at once", async () => {
    seedUnlinkedWorkspace();
    // Sizing held until released: the start must not wait for it at all.
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      if (ctx.writer instanceof SizingPartWriter) {
        await gate.promise;
      }
      return await original(id, ctx);
    });
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const rpc = async (method: string, params: Record<string, unknown>) =>
      await new Promise<{ ok: boolean; payload?: Record<string, unknown> }>((resolve) => {
        void handlers.get(method)!({
          params,
          client: { connect: { scopes: ["operator.admin"] } },
          respond: (ok: boolean, payload?: Record<string, unknown>) => resolve({ ok, payload }),
        });
      });
    try {
      const first = await startFullBackup({ actor: "tester", includeSecrets: false });
      expect(first).toEqual({ exportId: expect.any(String), mode: null });
      // Claimed: listed as building, and its status says it is being prepared, with how far the sizing has got.
      expect(getExport(first.exportId)?.status).toBe("building");
      const listed = await rpc("backup.export.list", { kind: "full", limit: 1 });
      expect(listed.payload?.items).toMatchObject([{ exportId: first.exportId, kind: "full", status: "building" }]);
      const status = await rpc("backup.export.status", { exportId: first.exportId });
      expect(status.payload).toMatchObject({
        exportId: first.exportId,
        status: "building",
        phase: "preparing",
        parts: [],
      });
      await vi.waitFor(async () =>
        expect((await rpc("backup.export.status", { exportId: first.exportId })).payload?.measuring).toMatchObject({
          entitiesDone: expect.any(Number),
          entitiesTotal: expect.any(Number),
          files: expect.any(Number),
          bytes: expect.any(Number),
        }),
      );
      // A retry after the page timed out: the same backup, not a second one.
      expect(await startFullBackup({ actor: "tester", includeSecrets: false })).toMatchObject({
        exportId: first.exportId,
      });
      // A different full backup waits its turn.
      await expect(
        startFullBackup({ actor: "tester", includeSecrets: false, passphrase: "a different passphrase" }), // secret-scan-ok: a test passphrase
      ).rejects.toMatchObject({ code: "in_progress" });
      await expect(
        startFullBackup({ actor: "tester", includeSecrets: true, passphrase: "a different passphrase" }), // secret-scan-ok: a test passphrase
      ).rejects.toMatchObject({ code: "in_progress" });
      expect(listExports().map((record) => record.id)).toEqual([first.exportId]);
      gate.resolve();
      await vi.waitFor(() => expect(getExport(first.exportId)?.status).toBe("ready"), { timeout: 30_000 });
      expect(listExports()).toHaveLength(1);
      // Sized and packed, it left preparing behind and reports no sizing progress.
      const ready = await rpc("backup.export.status", { exportId: first.exportId });
      expect(ready.payload).toMatchObject({ phase: "done", measuring: null });
    } finally {
      gate.resolve();
      packs.mockRestore();
    }
  });

  it("replies to a start at once even while thousands of items are resolved", async () => {
    // Each item's dependencies are read synchronously: back to back they
    // would hold the event loop, and with it the reply, for seconds.
    const now = new Date().toISOString();
    const insert = getOrchestrationDb().prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    for (let n = 0; n < 300; n++) {
      insert.run(`ws-${n}`, `ws-${n}`, `ws-${n}`, null, path.join(root, "absent", `ws-${n}`), now, now);
    }
    const deps = vi.spyOn(workspacePacker, "deps").mockImplementation(() => {
      const until = performance.now() + 8;
      while (performance.now() < until) {
        // Busy: a store read that takes a while.
      }
      return [];
    });
    try {
      const started = performance.now();
      const reply = await startFullBackup({ actor: "tester", includeSecrets: false });
      const took = performance.now() - started;
      // 300 items at 8 ms is 2.4 s of synchronous work per pass; the reply comes long before.
      expect(took).toBeLessThan(1_000);
      expect(reply.mode).toBeNull();
      await vi.waitFor(() => expect(getExport(reply.exportId)?.status).not.toBe("building"), { timeout: 60_000 });
    } finally {
      deps.mockRestore();
    }
  });

  it("leaves a copy of a credential store out of a workspace, and lists it as left out", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const voice = path.join(root, "unlinked-workspace", "agents", "voice");
    fs.mkdirSync(voice, { recursive: true });
    fs.writeFileSync(
      path.join(voice, "auth-profiles.json"),
      JSON.stringify({ profiles: { openai: { type: "api_key", key: "sk-voiceCopyA1b2C3d4E5f6G7h8" } } }), // secret-scan-ok: a test canary, not a credential
    );
    fs.writeFileSync(path.join(voice, "ROLE.md"), "# Voice\n");
    const { record, parts } = await runInstanceExport({ includeWorkspaceFiles: true });
    expect(record.status, await bundleTokenNote()).toBe("ready");
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    const files = path.join(dir, "workspaces", workspaceId, "files", "agents", "voice");
    // The check sees the folder it copied...
    expect(fs.existsSync(path.join(files, "ROLE.md"))).toBe(true);
    // ...and the credential store is not in it.
    expect(fs.existsSync(path.join(files, "auth-profiles.json"))).toBe(false);
    // An administrator reads which file it was...
    const notes = exportNotesPage({ exportId: record.id, limit: 500 }, { paths: true });
    expect(notes?.items).toContainEqual({
      kind: "skipped",
      type: "file",
      id: `workspaces/${workspaceId}/files/agents/voice/auth-profiles.json`,
      reason: "Its name is a credential store's: it travels only in a backup with secrets.",
    });
    // ...any other caller how many, per store, and no path.
    const counted = exportNotesPage({ exportId: record.id, limit: 500 });
    expect(counted?.items).toContainEqual({
      kind: "skipped",
      type: "secretFiles",
      id: `workspaces/${workspaceId}`,
      reason: "1 file left out for a credential store's name; an administrator can see which.",
    });
    expect(JSON.stringify(counted)).not.toContain("auth-profiles.json");
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount ?? 0).toBe(0);
    // The audit log counts it, with the stores left out for holding credentials, and names no path:
    // it is read with read scope, and is itself backed up.
    const stores = ((ready?.details?.skipped ?? []) as Array<{ type: string }>).filter(
      (item) => item.type === "secretStore",
    );
    expect(ready?.details).toMatchObject({ skippedCount: 1 + stores.length, leftOutForNameCount: 1 });
    expect(JSON.stringify(ready)).not.toContain("auth-profiles.json");
  });

  it("leaves a credential store out of a Memory Space inside a Workspace, as the Workspace leaves it out", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const folder = path.join(root, "unlinked-workspace");
    const memory = path.join(folder, "memory");
    fs.mkdirSync(path.join(memory, "people"), { recursive: true });
    fs.writeFileSync(path.join(memory, "people", "alice.md"), "# Alice\n");
    fs.writeFileSync(path.join(memory, "people", "auth-profiles.json"), '{"profiles":{}}\n');
    fs.writeFileSync(path.join(memory, "credentials"), "[default]\n");
    const now = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        "INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("ws-memory", folder, memory, now, now);
    const { record, parts } = await runInstanceExport({ includeWorkspaceFiles: true });
    expect(record.status, await bundleTokenNote()).toBe("ready");
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    const carried = (fs.readdirSync(dir, { recursive: true }) as string[]).map((file) =>
      file.split(path.sep).join("/"),
    );
    // The check sees the Space's own file, carried by the Memory Space packer...
    const space = carried.find((file) => file.startsWith("memorySystems/") && file.endsWith("/files/people/alice.md"));
    expect(space).toBeDefined();
    // ...and neither packer carries the credential stores.
    expect(carried.filter((file) => ["auth-profiles.json", "credentials"].includes(path.posix.basename(file)))).toEqual(
      [],
    );
    const segment = space!.split("/")[1];
    const leftOut = exportNotesPage({ exportId: record.id, limit: 500 }, { paths: true })!
      .items.filter((note) => note.kind === "skipped" && note.type === "file")
      .map((note) => (note as { id: string }).id);
    expect(leftOut).toEqual(
      expect.arrayContaining([
        `workspaces/${workspaceId}/files/memory/people/auth-profiles.json`,
        `workspaces/${workspaceId}/files/memory/credentials`,
        `memorySystems/${segment}/files/people/auth-profiles.json`,
        `memorySystems/${segment}/files/credentials`,
      ]),
    );
  });

  it("leaves out a Memory Space's files when the Space's own folder carries a credential store's name", async () => {
    seedUnlinkedWorkspace();
    const folder = path.join(root, "unlinked-workspace");
    const spaces: Record<string, [string, string]> = {
      "ws-people": ["people", "alice.md"],
      "ws-credentials": ["credentials", "notes.md"],
      "ws-docker": [".docker", "config.json"],
      "ws-devices": ["devices", "paired.json"],
    };
    const now = new Date().toISOString();
    for (const [slug, [dir, file]] of Object.entries(spaces)) {
      fs.mkdirSync(path.join(folder, dir), { recursive: true });
      fs.writeFileSync(path.join(folder, dir, file), "{}\n");
      getOrchestrationDb()
        .prepare(
          "INSERT INTO memory_systems (slug, workspace_path, system_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(slug, folder, path.join(folder, dir), now, now);
    }
    const { record, parts } = await runInstanceExport({ includeWorkspaceFiles: true });
    expect(record.status, await bundleTokenNote()).toBe("ready");
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    const carried = (fs.readdirSync(dir, { recursive: true }) as string[])
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => file.startsWith("memorySystems/") && file.includes("/files/"));
    // The check sees the ordinary Space's file, carried by the Memory Space packer...
    expect(carried.filter((file) => file.endsWith("/files/alice.md"))).toHaveLength(1);
    // ...and none of the three whose folder is a credential store's.
    expect(carried.filter((file) => !file.endsWith("/files/alice.md"))).toEqual([]);
    const leftOut = exportNotesPage({ exportId: record.id, limit: 500 }, { paths: true })!
      .items.filter((note) => note.kind === "skipped" && note.type === "file")
      .map((note) => (note as { id: string }).id)
      .filter((id) => id.startsWith("memorySystems/"));
    expect(leftOut.map((id) => id.split("/").at(-1) ?? "").toSorted((a, b) => a.localeCompare(b))).toEqual([
      "config.json",
      "notes.md",
      "paired.json",
    ]);
  });

  it("keeps an export's notes in their own rows, pages them, counts past its limit, and deletes them with it", async () => {
    setExportNotesKeptForTests(50);
    try {
      seedUnlinkedWorkspace();
      const workspace = path.join(root, "unlinked-workspace");
      for (let n = 0; n < 120; n++) {
        fs.writeFileSync(path.join(workspace, `notes-${n}.md`), `key: sk-workspaceA1b2C3d4E5f${n}\n`); // secret-scan-ok: a test canary, not a credential
      }
      for (const name of ["a", "b", "c"]) {
        fs.mkdirSync(path.join(workspace, name), { recursive: true });
        fs.writeFileSync(path.join(workspace, name, ".env"), "KEY=value\n");
      }
      const { record } = await runInstanceExport({ includeWorkspaceFiles: true });
      // The audit entry is small whatever the export held: the first hundred warnings, and the counts.
      const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
      // Every store left out for holding credentials is counted and listed first (the vault's at least).
      const stores = ((ready?.details?.skipped ?? []) as Array<{ type: string }>).filter(
        (item) => item.type === "secretStore",
      );
      expect(stores.length).toBeGreaterThan(0);
      expect(ready?.details).toMatchObject({
        warningCount: 120,
        skippedCount: 3 + stores.length,
        leftOutForNameCount: 3,
      });
      expect(((ready?.details?.warnings ?? []) as unknown[]).length).toBe(100);
      expect(JSON.stringify(ready)).not.toContain(".env");
      // The notes are rows of their own, no more than the limit.
      const rows = () =>
        (
          getOrchestrationDb()
            .prepare("SELECT count(*) AS n FROM backup_export_notes WHERE exportId = ?")
            .get(record.id) as { n: number }
        ).n;
      expect(rows()).toBe(50);
      // Paged to the end, the last note says how many more were counted than kept.
      const all: Array<{ kind: string; type?: string; id?: string }> = [];
      let cursor: string | undefined;
      let total = 0;
      do {
        const page = exportNotesPage(
          { exportId: record.id, limit: 25, ...(cursor ? { cursor } : {}) },
          { paths: true },
        )!;
        all.push(...page.items);
        total = page.total;
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(all).toHaveLength(51);
      expect(total).toBe(51);
      expect(all.at(-1)).toEqual({
        kind: "skipped",
        type: "more",
        id: `and ${73 + stores.length} more`,
        reason: "Counted but not listed.",
      });
      expect(all.filter((note) => note.type === "more")).toHaveLength(1);
      // Deleted with the export.
      deleteExport(record.id);
      expect(rows()).toBe(0);
    } finally {
      setExportNotesKeptForTests(null);
    }
  });

  it("shows the paths of files left out for their names to an administrator only, over the gateway", async () => {
    seedUnlinkedWorkspace();
    fs.writeFileSync(path.join(root, "unlinked-workspace", ".npmrc"), "//registry/:_authToken=x\n");
    const { record } = await runInstanceExport({ includeWorkspaceFiles: true });
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const call = async (method: string, params: Record<string, unknown>, scopes: string[], deviceId?: string) =>
      await new Promise<{ ok: boolean; payload?: unknown; error?: { code: string; message: string } }>((resolve) => {
        void handlers.get(method)!({
          params,
          client: { connect: { scopes, ...(deviceId ? { device: { id: deviceId } } : {}) } },
          respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) =>
            resolve({ ok, payload, error }),
        });
      });
    const reader = ["operator.read"];
    const admin = ["operator.read", "operator.write", "operator.admin"];
    // The check sees the path where it may be read...
    const forAdmin = await call("backup.export.notes", { exportId: record.id, limit: 100 }, admin);
    expect(JSON.stringify(forAdmin.payload)).toContain(".npmrc");
    // ...and nowhere a reader looks.
    const forReader = await call("backup.export.notes", { exportId: record.id, limit: 100 }, reader);
    expect(forReader.ok).toBe(true);
    expect(JSON.stringify(forReader.payload)).not.toContain(".npmrc");
    expect(forReader.payload).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ type: "secretFiles" })]),
    });
    const audit = await call("backup.audit.list", { limit: 100 }, reader);
    expect(audit.ok).toBe(false);
    expect(audit.error?.code).toBe("INVALID_REQUEST");
    setProcessPlayerOneAuthServiceForTest({
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "admin-browser"
          ? { id: "admin-1", username: "admin", role: "admin", createdAt: "2026-01-01T00:00:00.000Z", isSeedUser: true }
          : null,
    } as unknown as PlayerOneAuthService);
    try {
      const auditAdmin = await call("backup.audit.list", { limit: 100 }, admin, "admin-browser");
      expect(auditAdmin.ok).toBe(true);
      expect(JSON.stringify(auditAdmin.payload)).toContain(record.id);
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
    }
    const status = await call("backup.export.status", { exportId: record.id }, reader);
    expect(status.ok).toBe(true);
    expect(JSON.stringify(status.payload)).not.toContain(".npmrc");
  });

  it("leaves the phone lines out of a backup without secrets, and names them as left out", async () => {
    const lines = new DatabaseSync(path.join(state, "phone-lines.db"));
    lines.exec("CREATE TABLE phone_lines (line_id TEXT PRIMARY KEY, control_json TEXT, webhook_secret TEXT)");
    lines.prepare("INSERT INTO phone_lines VALUES (?, ?, ?)").run("l1", '{"url":"https://x"}', null);
    lines.close();
    // The check sees a database snapshot it carries.
    const usage = new DatabaseSync(path.join(state, "usage.db"));
    usage.exec("CREATE TABLE t (x TEXT)");
    usage.close();
    const { record, parts } = await runInstanceExport();
    expect(record.status, await bundleTokenNote()).toBe("ready");
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    expect(fs.existsSync(path.join(dir, "instance", "databases", "state", "usage.db"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "instance", "databases", "state", "phone-lines.db"))).toBe(false);
    const bundle = JSON.parse(fs.readFileSync(path.join(dir, "instance", "instance.json"), "utf8")) as {
      omitted: { secretStores: string[] };
    };
    expect(bundle.omitted.secretStores).toContain("path:state:phone-lines.db");
    // Not only inside the archive: every store left out is a note the Backups page lists, first, and counts.
    const notes = exportNotesPage({ exportId: record.id, limit: 500 }, { paths: true })!;
    const stores = notes.items.filter((note) => note.kind === "skipped" && note.type === "secretStore");
    expect(stores.map((note) => (note as { id: string }).id)).toEqual(bundle.omitted.secretStores);
    expect(notes.items.slice(0, stores.length)).toEqual(stores);
    expect(stores).toContainEqual({
      kind: "skipped",
      type: "secretStore",
      id: "path:state:phone-lines.db",
      reason: "Left out: it holds credentials, so it travels only in a backup with secrets.",
    });
    const status = await preparedSetStatus(record.id, { paths: true });
    expect(status?.skippedCount).toBeGreaterThanOrEqual(bundle.omitted.secretStores.length);
    expect(status?.skipped).toContainEqual(
      expect.objectContaining({ type: "secretStore", id: "path:state:phone-lines.db" }),
    );
  });

  it("does not take a vendored package's folder named credentials for a credential store, in a job workspace", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const workspace = path.join(root, "unlinked-workspace");
    const typings = path.join(
      workspace,
      "node_modules",
      "firebase",
      "node_modules",
      "@firebase",
      "auth",
      "dist",
      "src",
      "core",
      "credentials",
    );
    fs.mkdirSync(typings, { recursive: true });
    for (const name of ["phone.d.ts", "oauth.d.ts", "email.d.ts"]) {
      fs.writeFileSync(path.join(typings, name), "export declare class Credential {}\n");
    }
    // A file named as a store is still one inside a package, and a credentials folder outside one is still a store.
    fs.writeFileSync(path.join(typings, ".env"), "KEY=value\n");
    fs.mkdirSync(path.join(workspace, "credentials"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "credentials", "phone.d.ts"), "export {};\n");
    const { record, parts } = await runInstanceExport({ includeWorkspaceFiles: true });
    const dir = path.join(root, "extracted");
    for (const part of parts) {
      await extractAllToDir(part, dir);
    }
    const files = path.join(dir, "workspaces", workspaceId, "files");
    const carried = path.join(files, path.relative(workspace, typings));
    expect(fs.readdirSync(carried).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "email.d.ts",
      "oauth.d.ts",
      "phone.d.ts",
    ]);
    expect(fs.existsSync(path.join(files, "credentials", "phone.d.ts"))).toBe(false);
    const leftOut = exportNotesPage({ exportId: record.id, limit: 500 }, { paths: true })!
      .items.filter((note) => note.kind === "skipped" && note.type === "file")
      .map((note) => (note as { id: string }).id);
    expect(
      leftOut.filter((id) => id.startsWith(`workspaces/${workspaceId}/`)).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual([
      `workspaces/${workspaceId}/files/credentials/phone.d.ts`,
      `workspaces/${workspaceId}/files/${path.relative(workspace, typings).split(path.sep).join("/")}/.env`,
    ]);
  });

  it("keeps every warning with the export and pages through them all, grouped by store", async () => {
    const workspaceId = seedUnlinkedWorkspace();
    const workspace = path.join(root, "unlinked-workspace");
    for (let n = 0; n < 120; n++) {
      fs.writeFileSync(path.join(workspace, `notes-${n}.md`), `key: sk-workspaceA1b2C3d4E5f${n}\n`); // secret-scan-ok: a test canary, not a credential
    }
    fs.mkdirSync(path.join(state, "canvas", "site"), { recursive: true });
    for (let n = 0; n < 5; n++) {
      fs.writeFileSync(path.join(state, "canvas", "site", `app-${n}.js`), `var k="sk-canvasA1b2C3d4E5f6G${n}";\n`); // secret-scan-ok: a test canary, not a credential
    }
    const { record } = await runInstanceExport({ includeWorkspaceFiles: true });
    const ready = listAudit(1, 0, { action: "export.ready", targetId: record.id })[0];
    expect(ready?.details?.warningCount).toBe(125);
    // The audit row and the status list the first hundred...
    expect(((ready?.details?.warnings ?? []) as unknown[]).length).toBe(100);
    // ...and the notes reach every one, a page at a time.
    const all: Array<{ kind: string; archivePath?: string; group?: string }> = [];
    let cursor: string | undefined;
    do {
      const page = exportNotesPage({ exportId: record.id, limit: 40, ...(cursor ? { cursor } : {}) }, { paths: true })!;
      all.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const warnings = all.filter((note) => note.kind === "tokenShape");
    expect(warnings).toHaveLength(125);
    const canvas = warnings.filter((note) => note.group === "path:state:canvas");
    expect(canvas.map((note) => note.archivePath)).toEqual(
      [0, 1, 2, 3, 4].map((n) => `instance/files/state/canvas/site/app-${n}.js`),
    );
    expect(warnings.filter((note) => note.group === `workspaces/${workspaceId}`)).toHaveLength(120);
    // Grouped: each store's warnings together.
    const groups = warnings.map((note) => note.group ?? "");
    expect(groups).toEqual(groups.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it("stops a backup deleted while it is sized: it never starts, leaves nothing, and frees the slot", async () => {
    seedUnlinkedWorkspace();
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    let packedForReal = 0;
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      if (ctx.writer instanceof SizingPartWriter) {
        await gate.promise;
      } else {
        packedForReal += 1;
      }
      return await original(id, ctx);
    });
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    try {
      const first = await startFullBackup({ actor: "tester", includeSecrets: false });
      expect(first.mode).toBeNull();
      const deleted = await new Promise<{ ok: boolean }>((resolve) => {
        void handlers.get("backup.export.delete")!({
          params: { exportId: first.exportId },
          respond: (ok: boolean) => resolve({ ok }),
        });
      });
      expect(deleted.ok).toBe(true);
      expect(getExport(first.exportId)).toBeNull();
      // The slot is free: another full backup starts at once, and is the only one.
      const second = await startFullBackup({ actor: "tester", includeSecrets: false });
      expect(second.exportId).not.toBe(first.exportId);
      gate.resolve();
      await vi.waitFor(() => expect(getExport(second.exportId)?.status).toBe("ready"), { timeout: 30_000 });
      expect(listExports().map((record) => record.id)).toEqual([second.exportId]);
      // The deleted one never ran: no row, no files, one packing only (the second's), no start in the audit.
      expect(packedForReal).toBe(1);
      expect(fs.existsSync(preparedSetDir(first.exportId))).toBe(false);
      expect(listAudit(10, 0, { action: "export.start", targetId: first.exportId })).toEqual([]);
    } finally {
      gate.resolve();
      packs.mockRestore();
    }
  });

  it("decides a start's refusal on a fresh sizing, never on the tab's minute-old answer", async () => {
    seedUnlinkedWorkspace();
    const flags = {
      includeDependencies: true,
      includeWorkspaceFiles: true,
      includeAgentSkills: true,
      includeSecrets: false,
    };
    // The tab's estimate, kept for a minute.
    const shown = await measureBackup(
      { scope: { kind: "instance" }, flags, selection: instanceScopeSelection() },
      DEFAULT_PART_BYTES,
    );
    // Then the instance gains files, past the bound a restore reads.
    const many = path.join(root, "unlinked-workspace", "many");
    fs.mkdirSync(many, { recursive: true });
    for (let n = 0; n < 40; n++) {
      fs.writeFileSync(path.join(many, `file-${n}.txt`), "x");
    }
    setArchiveEntryLimitForTests(shown.measure.entries + 10);
    try {
      // The cached answer would still fit; the start sizes afresh and refuses.
      expect(
        (
          await measureBackup(
            { scope: { kind: "instance" }, flags, selection: instanceScopeSelection() },
            DEFAULT_PART_BYTES,
          )
        ).measure.entries,
      ).toBe(shown.measure.entries);
      const started = await startFullBackup({ actor: "tester", includeSecrets: false });
      await vi.waitFor(() => expect(startRefusal(started.exportId)?.code).toBe("too_many_files"), { timeout: 30_000 });
      expect(startRefusal(started.exportId)?.message).toMatch(/a restore reads/);
    } finally {
      setArchiveEntryLimitForTests(null);
    }
  });

  it("names the busiest folders by their place in the backup, never by an open handle's path", async () => {
    const assets = path.join(state, "canvas", "site", "assets");
    fs.mkdirSync(assets, { recursive: true });
    for (let n = 0; n < 60; n++) {
      fs.writeFileSync(path.join(assets, `chunk-${n}.js`), `export const a${n} = ${n};\n`);
    }
    setArchiveEntryLimitForTests(30);
    try {
      const started = await startFullBackup({ actor: "tester", includeSecrets: false });
      await vi.waitFor(() => expect(startRefusal(started.exportId)?.code).toBe("too_many_files"), { timeout: 30_000 });
      const reason = startRefusal(started.exportId)?.message ?? "";
      expect(reason).toContain("instance/files/state/canvas/site/assets: 60 files");
      expect(reason).not.toContain("/fd/");
    } finally {
      setArchiveEntryLimitForTests(null);
    }
  });

  it("withdraws a backup refused after its start replied, and its status answers with the refusal", async () => {
    seedUnlinkedWorkspace();
    const gate = released();
    const original = instancePacker.pack.bind(instancePacker);
    const packs = vi.spyOn(instancePacker, "pack").mockImplementation(async (id, ctx) => {
      if (ctx.writer instanceof SizingPartWriter) {
        await gate.promise;
      }
      return await original(id, ctx);
    });
    setArchiveEntryLimitForTests(1);
    try {
      const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
      registerBackupGatewayMethods(
        { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
        { platformVersion: "test" },
      );
      const started = await startFullBackup({ actor: "tester", includeSecrets: false });
      expect(started.mode).toBeNull();
      // Listed while it is sized...
      expect(getExport(started.exportId)?.status).toBe("building");
      gate.resolve();
      // ...then gone, row and all, once refused.
      await vi.waitFor(() => expect(getExport(started.exportId)).toBeNull());
      expect(listExports()).toEqual([]);
      expect(fs.existsSync(preparedSetDir(started.exportId))).toBe(false);
      // The page polling it hears why.
      const answer = await new Promise<{ ok: boolean; error?: { code: string; message: string } }>((resolve) => {
        void handlers.get("backup.export.status")!({
          params: { exportId: started.exportId },
          client: { connect: { scopes: ["operator.admin"] } },
          respond: (ok: boolean, _payload: unknown, error?: { code: string; message: string }) =>
            resolve({ ok, error }),
        });
      });
      expect(answer.ok).toBe(false);
      expect(answer.error?.code).toBe("too_many_files");
      expect(answer.error?.message).toMatch(/more than the 1 a restore reads/);
    } finally {
      gate.resolve();
      packs.mockRestore();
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
    expect(started.payload).toMatchObject({ exportId: expect.any(String), mode: null });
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

describe("the note a refused export's ready check carries", () => {
  it("names the bundle field that holds a credential's shape, with only the value's first characters", async () => {
    const planted = "ghp_Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56"; // secret-scan-ok: a fake token, planted to be found
    writtenBundle.text = JSON.stringify({
      sourceRoots: { state: `/tmp/${planted}/state`, home: "/tmp/home" },
      files: [],
    });
    const note = await bundleTokenNote();
    expect(note).toContain("bundle.sourceRoots.state");
    expect(note).not.toContain(planted);
    writtenBundle.text = JSON.stringify({ sourceRoots: { state: "/tmp/state" } });
    expect(await bundleTokenNote()).toBe("no single string of instance/instance.json has a credential's shape");
  });
});
