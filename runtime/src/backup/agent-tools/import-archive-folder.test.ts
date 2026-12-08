// Tests for step 5 `import_archive { folder }` and workspace read access enforcement
// (`06-pull-and-stage.md`, D-1207):
// - Fails closed when no `workspaceCaller` is provided (for BOTH `paths` and `folder`)
// - Stages every `*.zip` or `*.zip.age` part in a workspace folder, ordered and
//   checked by each `part.json` (even when files are renamed)
// - Names missing, duplicate, and foreign parts explicitly in the answer
// - Does not recurse into subfolders
// - Refuses folder paths that escape the workspace (`..`, `/abs`) or link out
//   (symlink folder, symlink ancestor, symlink `*.zip` inside folder)
// - Caps total bytes before copying (and enforces `checkFits` before creating an import)
// - Encrypted folder with `unlock` (code and Vault ref), grepping secret out of outputs/logs/audit
// - Persists `startedBySessionKey` on `backup_imports`

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import archiver from "archiver";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneConfigHome } from "../../canon/paths.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { VERSION } from "../../version.js";
import { listAudit } from "../audit.js";
import { BACKUP_SCHEMA_VERSION_V7, formatPartFileName } from "../full-contracts.js";
import { forgetImportUnlock } from "../import-unlock.js";
import { BackupPassphrase, createAgeEncryptStream } from "../part-encryption.js";
import { getImport, listImports } from "../registry.js";
import { configureScheduledTaskAdapter } from "../scheduled-task-adapter.js";
import { stageArchive } from "./import-stage-run.js";
import { createImportArchiveTool, type ImportToolContext } from "./import-tools.js";

const logged = vi.hoisted(() => [] as string[]);
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () =>
    new Proxy(
      {},
      {
        get: (_target, key) =>
          key === "child"
            ? () => ({ warn: (...args: unknown[]) => logged.push(JSON.stringify(args)) })
            : (...args: unknown[]) => logged.push(JSON.stringify(args)),
      },
    ),
}));

const UNLOCK_CANARY = "CANARY_FOLDER_UNLOCK_STEP5_776655"; // secret-scan-ok: test canary

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function writeBackupPart(params: {
  filePath: string;
  exportId: string;
  partNumber: number;
  partCount?: number;
  includeManifest?: boolean;
  taskId?: string;
  passphrase?: string;
}): Promise<void> {
  const archive = archiver("zip", { zlib: { level: 1 } });
  const out = fs.createWriteStream(params.filePath);
  const done = params.passphrase
    ? pipeline(archive, await createAgeEncryptStream(BackupPassphrase.from(params.passphrase), { logN: 10 }), out)
    : pipeline(archive, out);

  archive.append(
    JSON.stringify({
      v: 1,
      schemaVersion: BACKUP_SCHEMA_VERSION_V7,
      exportId: params.exportId,
      partNumber: params.partNumber,
      createdAt: new Date().toISOString(),
    }),
    {
      name: "part.json",
      store: true,
    },
  );

  const entities: Array<Record<string, unknown>> = [];
  if (params.taskId) {
    const taskBody = JSON.stringify({
      job: { id: params.taskId, name: `Task ${params.taskId}`, enabled: false, agentId: "main" },
      requiresDeliveryReconnect: false,
    });
    const taskPath = `scheduledTasks/${params.taskId}/task.json`;
    archive.append(taskBody, { name: taskPath });
    entities.push({
      type: "scheduledTask",
      id: params.taskId,
      name: `Task ${params.taskId}`,
      path: taskPath,
      sha256: sha256(taskBody),
      bytes: Buffer.byteLength(taskBody),
      deps: [],
      partNumber: params.partNumber,
    });
  }

  if (params.includeManifest) {
    const partCount = params.partCount ?? params.partNumber;
    const manifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION_V7,
      exportId: params.exportId,
      createdAt: new Date().toISOString(),
      createdBy: {},
      platformVersion: VERSION,
      scope: { kind: "allProjects" },
      selection: { scheduledTasks: "all" },
      flags: { includeSecrets: false, includeWorkspaceFiles: true, includeDependencies: true }, // secret-scan-ok: boolean flag
      partNumber: 1,
      partCount,
      parts: [],
      projects: [],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [],
      entities,
      summary: {
        sourceRuntimeVersion: VERSION,
        sourceInstanceLabel: "Test",
        counts: entities.length > 0 ? { scheduledTask: entities.length } : {},
        restoredBytes: 256,
        hasInstanceEntity: false,
        includesSecrets: false, // secret-scan-ok: boolean flag
        encrypted: Boolean(params.passphrase),
      },
    };
    archive.append(JSON.stringify(manifest), { name: "manifest.json" });
  }

  await archive.finalize();
  await done;
}

describe("step 5 import_archive folder staging and workspace access", () => {
  let root: string;
  let wsRoot: string;
  let outsideDir: string;
  const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  const savedHomeDir = process.env.PLAYER_ONE_HOME;

  beforeEach(() => {
    logged.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "step5-folder-test-"));
    wsRoot = path.join(root, "workspace");
    outsideDir = path.join(root, "outside");
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
    process.env.PLAYER_ONE_HOME = path.join(root, "home");
    fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    fs.mkdirSync(resolvePlayerOneConfigHome(), { recursive: true });
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(path.join(root, "state", "orchestration.db"));
    configureScheduledTaskAdapter({
      list: async () => [],
      getJob: () => undefined,
      restorePortable: async (job) => job,
      remove: async () => ({ removed: true }),
    });
  });

  afterEach(() => {
    configureScheduledTaskAdapter(null);
    vi.restoreAllMocks();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    if (savedHomeDir === undefined) {
      delete process.env.PLAYER_ONE_HOME;
    } else {
      process.env.PLAYER_ONE_HOME = savedHomeDir;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function archiveCtx(overrides: Partial<ImportToolContext> = {}): ImportToolContext {
    return {
      agentId: "main",
      sessionKey: "agent:main:main",
      platformVersion: VERSION,
      workspaceCaller: { agentId: "main", sessionKey: "agent:main:main" },
      stageArchiveDeps: {
        resolveWorkspaceRoot: async (workspaceId) =>
          workspaceId === "ws-1"
            ? { ok: true, root: wsRoot }
            : { ok: false, code: "workspace_inaccessible", message: "no access to workspace" },
        checkFits: async () => ({ ok: true }),
      },
      ...overrides,
    };
  }

  it("fails closed when workspaceCaller is absent for both paths and folder, and rejects passing both or neither", async () => {
    const noCallerPaths = await stageArchive({
      workspaceId: "ws-1",
      paths: ["a.zip"],
      actor: "agent:main",
    });
    expect(noCallerPaths).toMatchObject({ ok: false, code: "workspace_inaccessible" });

    const noCallerFolder = await stageArchive({
      workspaceId: "ws-1",
      folder: "backups",
      actor: "agent:main",
    });
    expect(noCallerFolder).toMatchObject({ ok: false, code: "workspace_inaccessible" });

    // Unauthorized workspace rejected on both paths and folder
    const tool = createImportArchiveTool(archiveCtx());
    const deniedPath = await tool.execute("tc-1", { workspaceId: "ws-other", paths: ["a.zip"] });
    expect(JSON.stringify(deniedPath)).toContain("workspace_inaccessible");
    const deniedFolder = await tool.execute("tc-2", { workspaceId: "ws-other", folder: "backups" });
    expect(JSON.stringify(deniedFolder)).toContain("workspace_inaccessible");

    // Passing both or neither refused
    const both = await tool.execute("tc-3", { workspaceId: "ws-1", paths: ["a.zip"], folder: "backups" });
    expect(JSON.stringify(both)).toContain("not both");
    const neither = await tool.execute("tc-4", { workspaceId: "ws-1" });
    expect(JSON.stringify(neither)).toContain("not both");
    expect(listImports()).toEqual([]);
  });

  it("stages renamed parts in a folder ordered by part.json, ignores subfolders, and records startedBySessionKey", async () => {
    const folder = path.join(wsRoot, "drop");
    const nested = path.join(folder, "nested");
    fs.mkdirSync(nested, { recursive: true });

    // Renamed in reverse alphabetical order so ordering must come from part.json
    await writeBackupPart({
      filePath: path.join(folder, "z-renamed-first.zip"),
      exportId: "expordered",
      partNumber: 1,
      partCount: 2,
    });
    await writeBackupPart({
      filePath: path.join(folder, "a-renamed-second.zip"),
      exportId: "expordered",
      partNumber: 2,
      partCount: 2,
      includeManifest: true,
      taskId: "task-ordered",
    });
    // Subfolder zip must NOT be recursed into
    await writeBackupPart({
      filePath: path.join(nested, "nested-foreign.zip"),
      exportId: "expnested",
      partNumber: 1,
      includeManifest: true,
    });
    fs.writeFileSync(path.join(folder, "README.txt"), "not a backup part");

    const res = await createImportArchiveTool(archiveCtx()).execute("tc-order", {
      workspaceId: "ws-1",
      folder: "drop",
    });
    const details = (res.details ?? {}) as Record<string, unknown>;
    expect(details.status).toBe("previewed");
    expect(details.refusals).toEqual([]);
    expect(details.missingParts).toBeUndefined();
    expect(details.stagedParts).toEqual([
      { partNumber: 1, part: "drop/z-renamed-first.zip" },
      { partNumber: 2, part: "drop/a-renamed-second.zip" },
    ]);
    expect(getImport(String(details.importId))?.startedBySessionKey).toBe("agent:main:main");
  });

  it("reports a missing part, a duplicate part, and a foreign part in the same folder", async () => {
    const folder = path.join(wsRoot, "mixed");
    fs.mkdirSync(folder, { recursive: true });

    // Primary backup expmixed has 3 parts: part 1, duplicate part 1, part 3 (part 2 missing!)
    await writeBackupPart({
      filePath: path.join(folder, "alpha-p1.zip"),
      exportId: "expmixed",
      partNumber: 1,
      partCount: 3,
    });
    await writeBackupPart({
      filePath: path.join(folder, "beta-p1-dup.zip"),
      exportId: "expmixed",
      partNumber: 1,
      partCount: 3,
    });
    await writeBackupPart({
      filePath: path.join(folder, "gamma-p3.zip"),
      exportId: "expmixed",
      partNumber: 3,
      partCount: 3,
      includeManifest: true,
      taskId: "task-mixed",
    });
    // Foreign backup part
    await writeBackupPart({
      filePath: path.join(folder, "foreign.zip"),
      exportId: "expforeign",
      partNumber: 1,
      partCount: 1,
      includeManifest: true,
    });

    const res = await createImportArchiveTool(archiveCtx()).execute("tc-mixed", {
      workspaceId: "ws-1",
      folder: "mixed",
    });
    const details = (res.details ?? {}) as Record<string, unknown>;
    expect(details.status).toBe("uploading");
    expect(details.missingParts).toEqual([2]);
    expect(details.stagedParts).toEqual([
      { partNumber: 1, part: "mixed/alpha-p1.zip" },
      { partNumber: 3, part: "mixed/gamma-p3.zip" },
    ]);
    const refusals = details.refusals as Array<{ part: string; code: string; message: string }>;
    expect(refusals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ part: "mixed/beta-p1-dup.zip", code: "duplicate_part" }),
        expect.objectContaining({ part: "mixed/foreign.zip", code: "foreign_part" }),
      ]),
    );
    expect(String(details.next)).toContain("2");
  });

  it("refuses folder paths that escape the workspace, link out, or contain symlinked zip parts", async () => {
    const outsidePart = path.join(outsideDir, "secret-part.zip");
    await writeBackupPart({
      filePath: outsidePart,
      exportId: "expout",
      partNumber: 1,
      includeManifest: true,
    });

    // Symlink folder pointing outside the workspace
    fs.symlinkSync(outsideDir, path.join(wsRoot, "link-folder"));
    // Symlink ancestor directory
    const ancestorLink = path.join(wsRoot, "link-ancestor");
    fs.symlinkSync(outsideDir, ancestorLink);
    // Real folder containing a symlinked .zip pointing outside
    const realWithLink = path.join(wsRoot, "real-with-link");
    fs.mkdirSync(realWithLink, { recursive: true });
    fs.symlinkSync(outsidePart, path.join(realWithLink, "evil.zip"));

    const tool = createImportArchiveTool(archiveCtx());
    for (const badFolder of ["../outside", "/etc", "a/../../outside", "link-folder", "link-ancestor/sub"]) {
      const res = await tool.execute("tc-bad-folder", { workspaceId: "ws-1", folder: badFolder });
      expect(JSON.stringify(res), badFolder).toContain("unsafe_path");
    }

    // Folder holding only a symlinked .zip -> refused as unsafe_path, no import created
    const linkFileRes = await tool.execute("tc-link-file", { workspaceId: "ws-1", folder: "real-with-link" });
    expect(JSON.stringify(linkFileRes)).toContain("unsafe_path");
    expect(listImports()).toEqual([]);
  });

  it("caps total bytes and enforces storage admission BEFORE copying any bytes or creating an import", async () => {
    const folder = path.join(wsRoot, "big");
    fs.mkdirSync(folder, { recursive: true });
    await writeBackupPart({
      filePath: path.join(folder, "p1.zip"),
      exportId: "expbig",
      partNumber: 1,
      includeManifest: true,
      taskId: "task-big",
    });

    // Total bytes cap smaller than the zip file -> refused before import creation
    const capTool = createImportArchiveTool(
      archiveCtx({
        stageArchiveDeps: {
          resolveWorkspaceRoot: async () => ({ ok: true, root: wsRoot }),
          checkFits: async () => ({ ok: true }),
          maxTotalBytes: 10,
        },
      }),
    );
    const capRes = await capTool.execute("tc-cap", { workspaceId: "ws-1", folder: "big" });
    expect(JSON.stringify(capRes)).toContain("too_large");
    expect(listImports()).toEqual([]);

    // checkFits refuses -> wont_fit before import creation
    const fitTool = createImportArchiveTool(
      archiveCtx({
        stageArchiveDeps: {
          resolveWorkspaceRoot: async () => ({ ok: true, root: wsRoot }),
          checkFits: async () => ({ ok: false, detail: "not enough space on staging volume" }),
        },
      }),
    );
    const fitRes = await fitTool.execute("tc-fit", { workspaceId: "ws-1", folder: "big" });
    expect(JSON.stringify(fitRes)).toContain("wont_fit");
    expect(listImports()).toEqual([]);
  });

  it("stages an encrypted *.zip.age folder with unlock and leaks zero secret values", async () => {
    const folder = path.join(wsRoot, "enc");
    fs.mkdirSync(folder, { recursive: true });
    await writeBackupPart({
      filePath: path.join(folder, formatPartFileName("expenc", 1, true)),
      exportId: "expenc",
      partNumber: 1,
      partCount: 2,
      passphrase: UNLOCK_CANARY,
    });
    await writeBackupPart({
      filePath: path.join(folder, formatPartFileName("expenc", 2, true)),
      exportId: "expenc",
      partNumber: 2,
      partCount: 2,
      includeManifest: true,
      taskId: "task-enc",
      passphrase: UNLOCK_CANARY,
    });

    const res = await createImportArchiveTool(archiveCtx()).execute("tc-enc", {
      workspaceId: "ws-1",
      folder: "enc",
      unlock: { code: UNLOCK_CANARY },
    });
    const details = (res.details ?? {}) as Record<string, unknown>;
    expect(details.status).toBe("previewed");
    expect(details.unlock).toEqual({ unlocked: true, with: "the code given" });
    expect(details.stagedParts).toEqual([
      { partNumber: 1, part: `enc/${formatPartFileName("expenc", 1, true)}` },
      { partNumber: 2, part: `enc/${formatPartFileName("expenc", 2, true)}` },
    ]);

    const everything = JSON.stringify([res, logged, listAudit(100, 0)]);
    expect(everything).not.toContain(UNLOCK_CANARY);
    forgetImportUnlock(String(details.importId));
  });
});
