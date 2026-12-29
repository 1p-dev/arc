import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COORDINATOR_TOOLS,
  MAIN_EXTRA_TOOLS,
  SANDBOX_BUILTINS,
  SUPPORT_TOOLS,
  WORKER_TOOLS,
} from "../agents/tools/policy/agent-groups-access.js";
import { TOOLS_ANY_ACTIVE, TOOLS_IMPORT_EXPORT, TOOLS_MANAGEMENT } from "../agents/tools/policy/agent-tool-groups.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { writeAudit } from "./audit.js";
import { MOVE_CODE_PREFIX, type BackupStatusToolOutput } from "./full-contracts.js";
import { importStagingPath } from "./import-staging-dir.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { preparedSetDir } from "./prepared-set.js";
import { SECRET_SENTINEL } from "./redact.js";
import {
  addExportPart,
  createExport,
  createImport,
  getImport,
  markExportReady,
  updateImportStatus,
} from "./registry.js";
import { patchRestoreState } from "./restore-state.js";
import { MAX_STAGED_CHAT_READS, readStagedChatMetaForImport, stagedChatArchiveSegment } from "./staged-chat-meta.js";
import {
  BACKUP_STATUS_READ_PATHS,
  BACKUP_STATUS_TOOL_NAME,
  buildBackupStatusOutput,
  createBackupStatusReader,
  createBackupStatusTool,
  type BackupStatusReadPaths,
  restoreImportLink,
  scrubBackupStatusText,
  type BackupStatusSnapshot,
} from "./status-tool.js";

// Canaries: none of these may ever appear in what the tool returns.
const PASSPHRASE = "canary-passphrase-4f1d"; // secret-scan-ok: a test canary, not a credential
const PASSWORD = "canary-password-8a2c"; // secret-scan-ok: a test canary, not a credential
const SERVE_TOKEN = "canarytoken7b3e9d"; // secret-scan-ok: a test canary, not a credential
const MOVE_SECRET = "canarymovesecret0c5a"; // secret-scan-ok: a test canary, not a credential
const API_KEY = "canary-apikey-19ef"; // secret-scan-ok: a test canary, not a credential
const MOVE_CODE = `${MOVE_CODE_PREFIX}eyJ1IjoiaHR0cHM6Ly9vbGQuZXhhbXBsZS50ZXN0In0canarycode`;
const CANARIES = [PASSPHRASE, PASSWORD, SERVE_TOKEN, MOVE_SECRET, API_KEY, "canarycode", MOVE_CODE_PREFIX];

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((part) => part.text ?? "").join("\n");
}

function expectNoCanary(text: string): void {
  for (const canary of CANARIES) {
    expect(text, canary).not.toContain(canary);
  }
}

/** A snapshot whose every record also carries fields the output must never copy. */
function poisonedSnapshot(): BackupStatusSnapshot {
  const smuggled = {
    passphrase: PASSPHRASE,
    code: MOVE_CODE,
    secret: MOVE_SECRET, // secret-scan-ok: a test canary, not a credential
    downloadUrl: `/__files__/${SERVE_TOKEN}/export-abc-part-001.zip`,
    serveToken: SERVE_TOKEN, // secret-scan-ok: a test canary, not a credential
  };
  return {
    backups: [
      {
        export: {
          exportId: "abc",
          kind: "full",
          createdAt: "2026-09-30T10:00:00.000Z",
          status: "ready",
          includesSecrets: true,
          partCount: 9,
          ...smuggled,
        } as never,
        mode: "rollingWindow",
        partsReady: 2,
        warningCount: 3,
        move: { state: "waiting", expiresAt: "2026-09-30T11:00:00.000Z", ...smuggled } as never,
      },
    ],
    imports: [
      {
        createdAt: "2026-09-30T12:00:00.000Z",
        status: {
          importId: "imp1",
          status: "awaiting_restart",
          phase: "restarting",
          source: "pull",
          preview: {
            fullRestore: true,
            blockers: [
              { code: "wont_fit", detail: { neededBytes: 5, freeBytes: 2, passphrase: PASSPHRASE } },
              { code: "not_fresh", detail: { nested: { deeper: { apiKey: API_KEY } }, note: `see ${MOVE_CODE}` } },
            ],
            ...smuggled,
          } as never,
          hold: {
            importId: "imp1",
            createdAt: "2026-09-30T12:05:00.000Z",
            items: [
              { kind: "channelAccount", channel: "telegram", accountId: "default" },
              { kind: "scheduledTask", id: "t1" },
            ],
            releasedAt: null,
          },
          checklist: [
            {
              kind: "webhookUrl",
              label: `Update the sender with ${MOVE_CODE}`,
              link: `/__files__/${SERVE_TOKEN}/x.zip`,
              done: false,
              detail: `https://new.example.test/__files__/${SERVE_TOKEN}/y`,
            },
            {
              kind: "reconnectChannel",
              label: "Reconnect Telegram",
              link: "https://evil.example.test/x",
              done: false,
              detail: null,
            },
            { kind: "goLive", label: "Go live", link: "/admin/backups/restore?import=imp1", done: false, detail: null },
          ],
          error: `pull stopped at ${MOVE_CODE}`,
          ...smuggled,
        } as never,
        pull: { state: "refused", refusal: "unreachable", ...smuggled } as never,
        unrestorable: {
          items: [
            {
              type: "skill",
              id: `notes-${MOVE_CODE}`,
              name: `see /__files__/${SERVE_TOKEN}/x.zip`,
              problem: "missing_file",
              ...smuggled,
            } as never,
          ],
          nextCursor: null,
          total: 3,
        },
        chatKindCounts: { cron: 2, helper: 1, user: 4, ...smuggled } as never,
        brings: {
          projects: [`Work ${MOVE_CODE}`],
          agents: [`Agent /__files__/${SERVE_TOKEN}/a`],
          memorySpaces: ["Notes"],
          workspaces: ["Home"],
          chats: {
            items: [
              {
                key: `chat:agent:main:aa:u1`,
                title: `Chat ${MOVE_CODE}`,
                kind: "user",
                projectId: `proj-1`,
                projectName: `Work /__files__/${SERVE_TOKEN}/p`,
                ...smuggled,
              } as never,
            ],
            nextCursor: null,
            total: 1,
            ...smuggled,
          } as never,
          nextCursor: null,
          total: 4,
          totals: { projects: 1, agents: 1, memorySpaces: 1, workspaces: 1, ...smuggled },
          ...smuggled,
        } as never,
      },
    ],
    audit: [
      {
        importId: null,
        row: {
          id: 7,
          at: 1_700_000_000_000,
          actor: "operator",
          action: "move.issue",
          targetId: "abc",
          details: {
            passphrase: PASSPHRASE,
            password: PASSWORD,
            token: SERVE_TOKEN, // secret-scan-ok: a test canary, not a credential
            moveCode: MOVE_CODE,
            code: MOVE_CODE,
            url: `/__files__/${SERVE_TOKEN}/export-abc-part-001.zip`,
            list: [{ apiKey: API_KEY }, `x ${MOVE_CODE}`],
            partCount: 9,
          },
          ...smuggled,
        } as never,
      },
      {
        importId: "imp1",
        row: {
          id: 8,
          at: 1_700_000_100_000,
          actor: "operator",
          action: "import.golive",
          targetId: "imp1",
          details: null,
        },
      },
    ],
  };
}

describe("backup_status: who may call it", () => {
  it("is owner-only and granted to every active agent with import-export, never support or sandbox", () => {
    const tool = createBackupStatusTool({ read: () => ({ backups: [], imports: [], audit: [] }) });
    expect(tool.name).toBe(BACKUP_STATUS_TOOL_NAME);
    expect(tool.ownerOnly).toBe(true);
    expect(TOOLS_IMPORT_EXPORT).toContain(BACKUP_STATUS_TOOL_NAME);
    expect(TOOLS_MANAGEMENT).not.toContain(BACKUP_STATUS_TOOL_NAME);
    for (const [name, surface] of Object.entries({
      TOOLS_ANY_ACTIVE,
      MAIN_EXTRA_TOOLS,
      COORDINATOR_TOOLS,
      WORKER_TOOLS,
    })) {
      expect(surface as readonly string[], name).toContain(BACKUP_STATUS_TOOL_NAME);
    }
    for (const [name, surface] of Object.entries({
      SUPPORT_TOOLS,
      SANDBOX_BUILTINS,
    })) {
      expect(surface as readonly string[], name).not.toContain(BACKUP_STATUS_TOOL_NAME);
    }
    expect(WORKER_TOOLS).not.toContain("oc_cron");
  });

  it("takes no parameter that could start, move, unlock or release anything", () => {
    const tool = createBackupStatusTool();
    const properties = Object.keys((tool.parameters as { properties: Record<string, unknown> }).properties);
    expect(properties.toSorted()).toEqual([
      "auditLimit",
      "bringsCursor",
      "chatKind",
      "chatProject",
      "chatsCursor",
      "importId",
      "limit",
      "unrestorableCursor",
      "wait",
    ]);
  });
});

describe("backup_status: never a passphrase, code, token or secret", () => {
  it("scrubs a move code minted by an instance from before the rename as well (ruling 45)", () => {
    // Literal on purpose: the prefix an old build mints. Its code carries a
    // live secret just the same, and this build reads it.
    const old = "easy-move-1.eyJ1IjoiaHR0cHM6Ly9vbGQuZXhhbXBsZS50ZXN0In0canarycode";
    const scrubbed = scrubBackupStatusText(`pull stopped at ${old}; retry with ${MOVE_CODE}`);
    expect(scrubbed).not.toContain("canarycode");
    expect(scrubbed).not.toContain("easy-move-1.");
    expect(scrubbed).not.toContain(MOVE_CODE_PREFIX);
    // Control: text that only looks alike stays.
    expect(scrubBackupStatusText("easy-move-1x and easy-move-2.abc")).toBe("easy-move-1x and easy-move-2.abc");
  });

  it("copies only the contract's fields, whatever the records carry", async () => {
    const tool = createBackupStatusTool({ read: poisonedSnapshot });
    const result = await tool.execute("call-1", {});
    const text = resultText(result as never);
    expectNoCanary(text);
    const output = JSON.parse(text) as BackupStatusToolOutput;

    expect(Object.keys(output).toSorted()).toEqual(["audit", "backups", "imports"]);
    expect(Object.keys(output.backups[0]).toSorted()).toEqual([
      "bytes",
      "createdAt",
      "exportId",
      "includesSecrets",
      "kind",
      "link",
      "mode",
      "move",
      "parts",
      "phase",
      "progress",
      "status",
      "warningCount",
    ]);
    expect(Object.keys(output.backups[0].move ?? {}).toSorted()).toEqual(["expiresAt", "state"]);
    expect(Object.keys(output.imports[0]).toSorted()).toEqual([
      "blockers",
      "brings",
      "bytes",
      "chatKindCounts",
      "checklist",
      "createdAt",
      "error",
      "errorCode",
      "fullRestore",
      "hold",
      "importId",
      "link",
      "mergeStillPossible",
      "parts",
      "phase",
      "progress",
      "pullRefusal",
      "pullState",
      "source",
      "status",
      "stoppedRestoreLeft",
      "unrestorable",
    ]);
    expect(Object.keys(output.imports[0].chatKindCounts ?? {}).toSorted()).toEqual(["cron", "helper", "user"]);
    expect(Object.keys(output.imports[0].brings ?? {}).toSorted()).toEqual([
      "agents",
      "chats",
      "memorySpaces",
      "nextCursor",
      "projects",
      "total",
      "totals",
      "workspaces",
    ]);
    expect(Object.keys(output.imports[0].brings?.chats ?? {}).toSorted()).toEqual(["items", "nextCursor", "total"]);
    expect(Object.keys(output.imports[0].brings?.chats.items[0] ?? {}).toSorted()).toEqual([
      "key",
      "kind",
      "projectId",
      "projectName",
      "title",
    ]);
    expect(Object.keys(output.imports[0].brings?.totals ?? {}).toSorted()).toEqual([
      "agents",
      "memorySpaces",
      "projects",
      "workspaces",
    ]);
    expect(Object.keys(output.imports[0].unrestorable.items[0]).toSorted()).toEqual(["id", "name", "problem", "type"]);
    expect(Object.keys(output.audit[0]).toSorted()).toEqual([
      "action",
      "actor",
      "at",
      "details",
      "id",
      "link",
      "targetId",
    ]);
  });

  it("keeps what an agent needs to explain the state", () => {
    const output = buildBackupStatusOutput(poisonedSnapshot());
    expect(output.backups[0]).toMatchObject({
      exportId: "abc",
      kind: "full",
      mode: "rollingWindow",
      parts: { ready: 2, total: 9 },
      warningCount: 3,
      includesSecrets: true,
      move: { state: "waiting", expiresAt: "2026-09-30T11:00:00.000Z" },
      link: "/admin/backups",
    });
    const restore = output.imports[0];
    expect(restore).toMatchObject({
      importId: "imp1",
      status: "awaiting_restart",
      phase: "restarting",
      source: "pull",
      fullRestore: true,
      pullState: "refused",
      pullRefusal: "unreachable",
      hold: { held: 2, releasedAt: null },
      link: "/admin/backups/restore?import=imp1",
    });
    expect(restore.blockers.map((blocker) => blocker.code)).toEqual(["wont_fit", "not_fresh"]);
    expect(restore.blockers[0].detail).toMatchObject({ neededBytes: 5, freeBytes: 2 });
    expect(restore.checklist.map((item) => item.kind)).toEqual(["webhookUrl", "reconnectChannel", "goLive"]);
    expect(restore.unrestorable).toMatchObject({ total: 3, nextCursor: null });
    expect(restore.unrestorable.items[0]).toMatchObject({ type: "skill", problem: "missing_file" });
    expect(restore.errorCode).toBeNull();
    // A download link or another origin is never offered as the place to fix something.
    expect(restore.checklist.map((item) => item.link)).toEqual([null, null, "/admin/backups/restore?import=imp1"]);
    expect(output.audit[0].details).toMatchObject({ partCount: 9 });
    // An audit row about an import opens that import; any other opens the Audit log.
    expect(output.audit.map((row) => row.link)).toEqual(["/admin/backups/log", "/admin/backups/restore?import=imp1"]);
  });

  it("says what a stopped full restore left here, and null for any other import", () => {
    const snapshot = poisonedSnapshot();
    expect(buildBackupStatusOutput(snapshot).imports[0].stoppedRestoreLeft).toBeNull();
    snapshot.imports[0].status = { ...snapshot.imports[0].status, status: "failed", stoppedRestoreLeft: "unknown" };
    expect(buildBackupStatusOutput(snapshot).imports[0].stoppedRestoreLeft).toBe("unknown");
  });

  it("includes scrubbed notRestored groups on backup_status when non-empty and omits them otherwise", () => {
    const snapshot = poisonedSnapshot();
    expect(buildBackupStatusOutput(snapshot).imports[0]).not.toHaveProperty("notRestored");

    snapshot.imports[0].status = {
      ...snapshot.imports[0].status,
      notRestored: {
        engram: { names: [], total: 0 },
        collidingChats: { names: [], total: 0 },
        alreadyHere: { names: [], total: 0 },
        missingDep: { names: [], total: 0 },
        other: { items: [], total: 0 },
      },
    };
    expect(buildBackupStatusOutput(snapshot).imports[0]).not.toHaveProperty("notRestored");

    snapshot.imports[0].status = {
      ...snapshot.imports[0].status,
      notRestored: {
        engram: { names: ["Engram", "its workspace"], total: 2 },
        collidingChats: { names: [`Chat ${MOVE_CODE}\u202E /__files__/${SERVE_TOKEN}`], total: 7 },
        alreadyHere: { names: [`Workspace ${MOVE_CODE}`], total: 1 },
        missingDep: { names: [`Dep ${MOVE_CODE}`], total: 1 },
        other: {
          items: [{ name: `Skill /__files__/${SERVE_TOKEN}`, problem: "missing_file" }, { name: "Upper Writer" }],
          total: 2,
        },
      },
    };
    const out = buildBackupStatusOutput(snapshot).imports[0];
    expect(out.notRestored).toEqual({
      engram: { names: ["Engram", "its workspace"], total: 2 },
      collidingChats: { names: [`Chat ${SECRET_SENTINEL} /__files__/${SECRET_SENTINEL}`], total: 7 },
      alreadyHere: { names: [`Workspace ${SECRET_SENTINEL}`], total: 1 },
      missingDep: { names: [`Dep ${SECRET_SENTINEL}`], total: 1 },
      other: {
        items: [{ name: `Skill /__files__/${SECRET_SENTINEL}`, problem: "missing_file" }, { name: "Upper Writer" }],
        total: 2,
      },
    });
    expectNoCanary(JSON.stringify(out));
  });

  it("reports nothing held once Go live has released the hold", () => {
    const snapshot = poisonedSnapshot();
    const status = snapshot.imports[0].status;
    if (!status.hold) {
      throw new Error("the fixture carries a hold");
    }
    snapshot.imports[0].status = {
      ...status,
      hold: { ...status.hold, releasedAt: "2026-09-30T13:00:00.000Z" },
    };
    expect(buildBackupStatusOutput(snapshot).imports[0].hold).toEqual({
      held: 0,
      releasedAt: "2026-09-30T13:00:00.000Z",
    });
  });

  it("says a merge still works when every blocker stops only the instance part", () => {
    const snapshot = poisonedSnapshot();
    const status = snapshot.imports[0].status;
    if (!status.preview) {
      throw new Error("the fixture carries a preview");
    }
    const notFresh = { code: "not_fresh" as const, detail: { instanceOnly: true, findings: [] } };
    const withBlockers = (state: typeof status.status, blockers: NonNullable<typeof status.preview>["blockers"]) => {
      snapshot.imports[0].status = { ...status, status: state, preview: { ...status.preview!, blockers } };
      return buildBackupStatusOutput(snapshot).imports[0].mergeStillPossible;
    };
    expect(withBlockers("previewed", [notFresh])).toBe(true);
    // A blocker of the whole backup, a missing passphrase say, stops a merge too.
    expect(withBlockers("previewed", [notFresh, { code: "passphrase_required", detail: null }])).toBe(false);
    // Nothing blocks: there is nothing to say.
    expect(withBlockers("previewed", [])).toBe(false);
    // Only a previewed import can be planned.
    expect(withBlockers("cancelled", [notFresh])).toBe(false);
  });

  it("bounds a detail blob it cannot show whole", () => {
    const snapshot = poisonedSnapshot();
    snapshot.audit[0] = {
      importId: null,
      row: { ...snapshot.audit[0].row, details: { skipped: "x".repeat(5000), partCount: 1 } },
    };
    expect(buildBackupStatusOutput(snapshot).audit[0].details).toEqual({
      truncated: true,
      keys: ["skipped", "partCount"],
    });
  });
});

describe("backup_status: reading the backup records", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "backup-status-"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  function seed(): void {
    createExport({
      id: "exp1",
      createdBy: "operator",
      selection: {},
      scope: { kind: "instance" } as never,
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: true },
    });
    addExportPart({
      exportId: "exp1",
      partNumber: 1,
      filename: "export-exp1-part-001.zip",
      sha256: "0".repeat(64),
      bytes: 10,
      serveToken: SERVE_TOKEN, // secret-scan-ok: a test canary, not a credential
    });
    markExportReady("exp1", 1, 10, Date.now() + 60_000);
    // On disk, so the prepared set offers it.
    mkdirSync(preparedSetDir("exp1"), { recursive: true });
    writeFileSync(join(preparedSetDir("exp1"), "export-exp1-part-001.zip"), "0123456789");
    createImport("imp1", "operator");
    updateImportStatus("imp1", "failed", { error: `stopped: ${MOVE_CODE}` });
    createImport("imp2", "operator");
    writeAudit("operator", "export.ready", "exp1", {
      passphrase: PASSPHRASE, // secret-scan-ok: a test canary, not a credential
      serveToken: SERVE_TOKEN, // secret-scan-ok: a test canary, not a credential
      partCount: 1,
      warnings: [{ kind: "tokenShape", archivePath: "workspaces/w1/files/notes.txt", group: "workspaces/w1" }],
      warningCount: 1,
    });
    writeAudit("operator", "import.failed", "imp1", { error: `code ${MOVE_CODE}` });
    // Move rows: the old instance's are about its export, the new instance's can be about the import.
    writeAudit("operator", "move.issue" as never, "exp1", { code: MOVE_CODE });
    writeAudit("system", "move.part" as never, "imp2", { part: 1 });
  }

  it("lists backups, imports and the audit tail with links, and no secret", async () => {
    seed();
    const result = await createBackupStatusTool().execute("call-2", {});
    const text = resultText(result as never);
    expectNoCanary(text);
    const output = JSON.parse(text) as BackupStatusToolOutput;

    expect(output.backups).toEqual([
      {
        exportId: "exp1",
        kind: "full",
        createdAt: expect.any(String),
        status: "ready",
        phase: "done",
        mode: "wholeSet",
        parts: { ready: 1, total: 1 },
        bytes: 10,
        progress: "done — parts 1 of 1, 10 B",
        warningCount: 1,
        includesSecrets: true,
        move: null,
        link: "/admin/backups",
      },
    ]);
    expect(output.imports.map((entry) => entry.importId).toSorted()).toEqual(["imp1", "imp2"]);
    const failed = output.imports.find((entry) => entry.importId === "imp1");
    expect(failed).toMatchObject({
      status: "failed",
      phase: "done",
      source: "upload",
      link: restoreImportLink("imp1"),
    });
    expect(failed?.error).toContain("stopped:");
    expect(output.audit.map((row) => [row.action, row.link]).toSorted((a, b) => a[0].localeCompare(b[0]))).toEqual([
      ["export.ready", "/admin/backups/log"],
      ["import.failed", restoreImportLink("imp1")],
      ["move.issue", "/admin/backups/log"],
      ["move.part", restoreImportLink("imp2")],
    ]);
    expect(failed?.pullState).toBeNull();
  });

  it("focuses on one import and its own audit rows", async () => {
    seed();
    const result = await createBackupStatusTool().execute("call-3", { importId: "imp1" });
    const output = JSON.parse(resultText(result as never)) as BackupStatusToolOutput;
    expect(output.backups).toEqual([]);
    expect(output.imports.map((entry) => entry.importId)).toEqual(["imp1"]);
    expect(output.audit.map((row) => row.targetId)).toEqual(["imp1"]);
  });

  it("says plainly when the import does not exist", async () => {
    seed();
    const result = await createBackupStatusTool().execute("call-4", { importId: "nope" });
    const text = resultText(result as never);
    expect(text).toContain('"status": "error"');
    expect(text).toContain("no import with that id");
  });
});

describe("backup_status: the lanes' read paths", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "backup-status-paths-"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
    createExport({
      id: "exp1",
      createdBy: "operator",
      selection: {},
      scope: { kind: "instance" } as never,
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
    });
    createExport({
      id: "exp2",
      createdBy: "operator",
      selection: {},
      scope: { kind: "global" } as never,
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    });
    createImport("imp1", "operator");
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  const paths: BackupStatusReadPaths = {
    preparedSetStatus: async (exportId) =>
      exportId === "exp1"
        ? { mode: "rollingWindow", partsOffered: 2, warningCount: 4 }
        : { mode: "wholeSet", partsOffered: 0, warningCount: 0 },
    moveStatus: async (exportId) =>
      exportId === "exp1" ? { state: "sending", expiresAt: "2026-09-30T11:00:00.000Z" } : null,
    pullStatus: async () => ({ state: "awaitingConfirmation", refusal: null }),
    importStatus: async (record) => ({
      importId: record.id,
      status: "previewed",
      phase: "previewing",
      source: "pull",
      progress: { entitiesDone: 0, entitiesTotal: 0 },
      parts: [],
      preview: null,
      hold: null,
      checklist: [],
      error: null,
    }),
    unrestorable: async () => ({ items: [], nextCursor: null, total: 0 }),
    brings: async () => null,
  };

  it("reads the mode, the parts on offer, warnings, the move and the pull through them", async () => {
    const output = buildBackupStatusOutput(await createBackupStatusReader(paths)({ limit: 5, auditLimit: 0 }));
    const full = output.backups.find((backup) => backup.exportId === "exp1");
    expect(full).toMatchObject({
      kind: "full",
      mode: "rollingWindow",
      parts: { ready: 2 },
      warningCount: 4,
      move: { state: "sending" },
    });
    // A selective backup has no preparation mode to report.
    expect(output.backups.find((backup) => backup.exportId === "exp2")).toMatchObject({
      kind: "selective",
      mode: null,
    });
    expect(output.imports[0]).toMatchObject({ source: "pull", pullState: "awaitingConfirmation", phase: "previewing" });
    expectNoCanary(JSON.stringify(output));
  });

  it("leaves out a detail it cannot read rather than hiding every other backup", async () => {
    const broken: BackupStatusReadPaths = {
      ...paths,
      moveStatus: async () => {
        throw new Error("move component not installed");
      },
      preparedSetStatus: async () => {
        throw new Error("disk gone");
      },
    };
    const output = buildBackupStatusOutput(await createBackupStatusReader(broken)({ limit: 5, auditLimit: 0 }));
    const rows = output.backups.map((backup) => ({ id: backup.exportId, mode: backup.mode, move: backup.move }));
    expect(rows.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "exp1", mode: null, move: null },
      { id: "exp2", mode: null, move: null },
    ]);
    expect(output.imports).toHaveLength(1);
  });

  it("is the default the tool reads through", () => {
    expect(Object.keys(BACKUP_STATUS_READ_PATHS).toSorted()).toEqual([
      "brings",
      "importStatus",
      "moveStatus",
      "preparedSetStatus",
      "pullStatus",
      "unrestorable",
    ]);
  });
});

describe("backup_status: what an import waits for and what it cannot restore", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "backup-status-items-"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  });

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  async function call(params: Record<string, unknown>): Promise<BackupStatusToolOutput> {
    const result = await createBackupStatusTool().execute("call-items", params);
    return JSON.parse(resultText(result as never)) as BackupStatusToolOutput;
  }

  it("lists every item the preview cannot restore, a page at a time, each with its problem", async () => {
    createImport("imp1", "operator");
    const problems = Array.from({ length: 120 }, (_, index) => ({
      type: "skill" as const,
      id: `s${index}`,
      name: `Skill ${index}`,
      problem: index % 2 === 0 ? ("missing_file" as const) : ("checksum_mismatch" as const),
    }));
    patchRestoreState("imp1", { itemProblems: problems });

    const first = (await call({ importId: "imp1" })).imports[0].unrestorable;
    expect(first.total).toBe(120);
    expect(first.items.map((item) => item.id)).toEqual(problems.slice(0, 50).map((item) => item.id));
    expect(first.items[1]).toEqual({ type: "skill", id: "s1", name: "Skill 1", problem: "checksum_mismatch" });
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (await call({ importId: "imp1", unrestorableCursor: first.nextCursor })).imports[0].unrestorable;
    expect(second.items.map((item) => item.id)).toEqual(problems.slice(50, 100).map((item) => item.id));
    const third = (await call({ importId: "imp1", unrestorableCursor: second.nextCursor })).imports[0].unrestorable;
    expect(third.items.map((item) => item.id)).toEqual(problems.slice(100).map((item) => item.id));
    expect(third.nextCursor).toBeNull();

    // A cursor it never gave is refused with the way back to the first page.
    const refused = resultText(
      (await createBackupStatusTool().execute("call-bad", {
        importId: "imp1",
        unrestorableCursor: "not-a-cursor",
      })) as never,
    );
    expect(refused).toContain('"status": "error"');
    expect(refused).toContain("no unrestorableCursor");
    // Without an import to focus on, every import starts at its first page.
    expect((await call({ unrestorableCursor: first.nextCursor })).imports[0].unrestorable.items[0].id).toBe("s0");
  });

  it("says an encrypted import waits for its passphrase while this instance holds none", async () => {
    const { createImportRecord } = await import("./import-staging.js");
    const locked = createImportRecord("operator", { exportId: "lockedexp", encrypted: true });
    const plain = createImportRecord("operator", { exportId: "plainexp", encrypted: false });
    const byId = new Map((await call({ limit: 5 })).imports.map((entry) => [entry.importId, entry]));
    expect(byId.get(locked.id)?.errorCode).toBe("passphrase_required");
    expect(byId.get(plain.id)?.errorCode).toBeNull();
    expect(byId.get(locked.id)?.unrestorable).toEqual({ items: [], nextCursor: null, total: 0 });
    expect(byId.get(locked.id)?.chatKindCounts).toBeNull();
    expect(byId.get(locked.id)?.brings).toBeNull();
  });

  it("reports chatKindCounts and brings grouped by type for a mixed previewed archive, with names only", async () => {
    createImport("imp-mixed", "operator");
    const diff = [
      { type: "agent", id: "main", name: "Main", action: "new" },
      { type: "agent", id: "research", name: "Researcher", action: "new" },
      // An empty or format-only display name must never fall back to id/path or skew totals.
      { type: "agent", id: "secret-path/agent-x", name: "   ", action: "new" },
      { type: "agent", id: "invisible-agent", name: "\u200B\u202E", action: "new" },
      { type: "memorySystem", id: "ms-1", name: "Product Notes", action: "new" },
      { type: "workspace", id: "ws-1", name: "Default Home", action: "new" },
      { type: "workspace", id: "ws-2", name: "Code Repo", action: "collision" },
      {
        type: "chat",
        id: "agent:main:aa:user-1",
        name: "Direct chat",
        chatTitle: "Direct chat",
        projectId: "10000000-0000-0000-0000-000000000001",
        action: "new",
      },
      {
        type: "chat",
        id: "agent:main:cron:nightly:run:r1",
        name: "Nightly",
        chatTitle: "Nightly",
        projectId: "00000000-0000-0000-0000-000000000000",
        action: "new",
      },
      {
        type: "chat",
        id: "agent:main:cron:hourly",
        name: "first-line-secret-never-shown",
        chatTitle: null,
        projectId: "10000000-0000-0000-0000-000000000001",
        action: "new",
      },
      // Legacy diff without chatTitle must fail closed to title: null rather than leaking entity.name (which can be firstText).
      {
        type: "chat",
        id: "agent:main:subagent:h1",
        name: "legacy-first-line-never-shown",
        projectId: "00000000-0000-0000-0000-000000000000",
        action: "new",
      },
      {
        type: "chat",
        id: "agent:main:subagent:h1:subagent:h2",
        name: "Helper 2",
        chatTitle: "Helper 2",
        projectId: "00000000-0000-0000-0000-000000000000",
        action: "new",
      },
      { type: "scheduledTask", id: "task-1", name: "Morning", action: "new" },
      { type: "instance", id: "instance", name: "This instance", action: "new" },
    ];
    updateImportStatus("imp-mixed", "previewed", { diffJson: JSON.stringify(diff) });
    patchRestoreState("imp-mixed", {
      preview: {
        summary: {
          sourceRuntimeVersion: "4.0.0",
          sourceInstanceLabel: null,
          counts: {},
          restoredBytes: 100,
          hasInstanceEntity: true,
          includesSecrets: false,
          encrypted: false,
        },
        fullRestore: true,
        fresh: null,
        blockers: [],
        counts: { new: 12, collision: 1, missingDep: 0 },
        projectMappings: [],
        requiresTargetProject: false,
        projects: [
          {
            sourceId: "00000000-0000-0000-0000-000000000000",
            name: "Default Project",
            description: `private note ${PASSPHRASE}`,
            isDefault: true,
            defaultWorkspaceSourceId: null,
          },
          {
            sourceId: "10000000-0000-0000-0000-000000000001",
            name: "Work",
            description: "/home/secret/path",
            isDefault: false,
            defaultWorkspaceSourceId: null,
          },
        ],
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
        chatKindCounts: { cron: 2, helper: 2, user: 1 },
      },
    });

    const raw = resultText((await createBackupStatusTool().execute("call-mixed", { importId: "imp-mixed" })) as never);
    expectNoCanary(raw);
    expect(raw).not.toContain("/home/secret/path");
    expect(raw).not.toContain("secret-path/agent-x");
    expect(raw).not.toContain("first-line-secret-never-shown");
    expect(raw).not.toContain("legacy-first-line-never-shown");
    const output = JSON.parse(raw) as BackupStatusToolOutput;
    expect(output.imports[0].chatKindCounts).toEqual({ cron: 2, helper: 2, user: 1 });
    expect(output.imports[0].brings).toEqual({
      projects: ["Default Project", "Work"],
      agents: ["Main", "Researcher"],
      memorySpaces: ["Product Notes"],
      workspaces: ["Default Home", "Code Repo"],
      chats: {
        items: [
          {
            key: "chat:agent:main:aa:user-1",
            title: "Direct chat",
            kind: "user",
            projectId: "10000000-0000-0000-0000-000000000001",
            projectName: "Work",
          },
          {
            key: "chat:agent:main:cron:nightly:run:r1",
            title: "Nightly",
            kind: "cron",
            projectId: "00000000-0000-0000-0000-000000000000",
            projectName: "Default Project",
          },
          {
            key: "chat:agent:main:cron:hourly",
            title: null,
            kind: "cron",
            projectId: "10000000-0000-0000-0000-000000000001",
            projectName: "Work",
          },
          {
            key: "chat:agent:main:subagent:h1",
            title: null,
            kind: "helper",
            projectId: "00000000-0000-0000-0000-000000000000",
            projectName: "Default Project",
          },
          {
            key: "chat:agent:main:subagent:h1:subagent:h2",
            title: "Helper 2",
            kind: "helper",
            projectId: "00000000-0000-0000-0000-000000000000",
            projectName: "Default Project",
          },
        ],
        nextCursor: null,
        total: 5,
      },
      nextCursor: null,
      total: 7,
      totals: { projects: 2, agents: 2, memorySpaces: 1, workspaces: 2 },
    });

    // Filtering chats by chatKind and chatProject (by project name or source id).
    const onlyUser = (await call({ importId: "imp-mixed", chatKind: "user" })).imports[0].brings?.chats;
    expect(onlyUser).toEqual({
      items: [
        {
          key: "chat:agent:main:aa:user-1",
          title: "Direct chat",
          kind: "user",
          projectId: "10000000-0000-0000-0000-000000000001",
          projectName: "Work",
        },
      ],
      nextCursor: null,
      total: 1,
    });
    const inWorkByName = (await call({ importId: "imp-mixed", chatProject: "  work  " })).imports[0].brings?.chats;
    expect(inWorkByName?.items.map((chat) => chat.key)).toEqual([
      "chat:agent:main:aa:user-1",
      "chat:agent:main:cron:hourly",
    ]);
    expect(inWorkByName?.total).toBe(2);
    const inWorkById = (
      await call({ importId: "imp-mixed", chatProject: "10000000-0000-0000-0000-000000000001", chatKind: "cron" })
    ).imports[0].brings?.chats;
    expect(inWorkById?.items.map((chat) => chat.key)).toEqual(["chat:agent:main:cron:hourly"]);
    expect(inWorkById?.total).toBe(1);

    const badKind = resultText(
      (await createBackupStatusTool().execute("call-bad-kind", {
        importId: "imp-mixed",
        chatKind: "bogus",
      })) as never,
    );
    expect(badKind).toContain('"status": "error"');
    expect(badKind).toContain("chatKind");

    // Older previews without preview.chatKindCounts fall back to counting diffJson with chatKindOf.
    patchRestoreState("imp-mixed", (state) => ({
      ...state,
      preview: state.preview ? { ...state.preview, chatKindCounts: undefined } : null,
    }));
    const fallback = (await call({ importId: "imp-mixed" })).imports[0];
    expect(fallback.chatKindCounts).toEqual({ cron: 2, helper: 2, user: 1 });

    // Re-previewing clears preview while stale diffJson remains in SQLite: both fields stay null until previewed again.
    updateImportStatus("imp-mixed", "previewing");
    patchRestoreState("imp-mixed", { preview: null });
    const repreviewing = (await call({ importId: "imp-mixed" })).imports[0];
    expect(repreviewing.chatKindCounts).toBeNull();
    expect(repreviewing.brings).toBeNull();
  });

  it("caps and pages brings across groups with bringsCursor and rejects an unknown bringsCursor cleanly", async () => {
    createImport("imp-many", "operator");
    const projects = Array.from({ length: 20 }, (_, i) => ({
      sourceId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: `Project ${i}`,
      description: null,
      isDefault: false,
      defaultWorkspaceSourceId: null,
    }));
    const diff = [
      ...Array.from({ length: 25 }, (_, i) => ({ type: "agent", id: `a${i}`, name: `Agent ${i}`, action: "new" })),
      ...Array.from({ length: 20 }, (_, i) => ({
        type: "memorySystem",
        id: `m${i}`,
        name: `Space ${i}`,
        action: "new",
      })),
      ...Array.from({ length: 15 }, (_, i) => ({
        type: "workspace",
        id: `w${i}`,
        name: `Workspace ${i}`,
        action: "new",
      })),
    ];
    updateImportStatus("imp-many", "previewed", { diffJson: JSON.stringify(diff) });
    patchRestoreState("imp-many", {
      preview: {
        summary: {
          sourceRuntimeVersion: "4.0.0",
          sourceInstanceLabel: null,
          counts: {},
          restoredBytes: 0,
          hasInstanceEntity: false,
          includesSecrets: false,
          encrypted: false,
        },
        fullRestore: false,
        fresh: null,
        blockers: [],
        counts: { new: 60, collision: 0, missingDep: 0 },
        projectMappings: [],
        requiresTargetProject: false,
        projects,
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
        chatKindCounts: { cron: 0, helper: 0, user: 0 },
      },
    });

    const page1 = (await call({ importId: "imp-many" })).imports[0].brings;
    expect(page1).not.toBeNull();
    expect(page1?.total).toBe(80);
    expect(page1?.totals).toEqual({ projects: 20, agents: 25, memorySpaces: 20, workspaces: 15 });
    expect(page1?.projects).toHaveLength(20);
    expect(page1?.agents).toHaveLength(25);
    expect(page1?.memorySpaces).toHaveLength(5);
    expect(page1?.workspaces).toEqual([]);
    expect(page1?.nextCursor).toEqual(expect.any(String));

    const page2 = (await call({ importId: "imp-many", bringsCursor: page1!.nextCursor })).imports[0].brings;
    expect(page2?.total).toBe(80);
    expect(page2?.totals).toEqual({ projects: 20, agents: 25, memorySpaces: 20, workspaces: 15 });
    expect(page2?.projects).toEqual([]);
    expect(page2?.agents).toEqual([]);
    expect(page2?.memorySpaces).toHaveLength(15);
    expect(page2?.workspaces).toHaveLength(15);
    expect(page2?.nextCursor).toBeNull();
    expect([...page1!.memorySpaces, ...page2!.memorySpaces]).toEqual(
      Array.from({ length: 20 }, (_, i) => `Space ${i}`),
    );
    expect(page2!.workspaces).toEqual(Array.from({ length: 15 }, (_, i) => `Workspace ${i}`));

    const bad = resultText(
      (await createBackupStatusTool().execute("call-bad-brings", {
        importId: "imp-many",
        bringsCursor: "not-a-cursor",
      })) as never,
    );
    expect(bad).toContain('"status": "error"');
    expect(bad).toContain("bringsCursor");
    expect(bad).not.toContain("unrestorableCursor");

    // Without importId, bringsCursor is ignored and every import starts at page 1.
    const recent = (await call({ bringsCursor: page1!.nextCursor })).imports.find(
      (entry) => entry.importId === "imp-many",
    );
    expect(recent?.brings?.projects).toHaveLength(20);
  });

  it("caps and pages brings.chats with chatsCursor and rejects cross-import, cross-filter and pre-preview cursors", async () => {
    const makePreview = (importId: string, count: number) => {
      createImport(importId, "operator");
      const diff = Array.from({ length: count }, (_, i) => ({
        type: "chat",
        id: i === 0 ? "agent:main:main" : `agent:main:aa:chat-${i}`,
        name: `Chat ${i}`,
        chatTitle: `Chat ${i}`,
        projectId: i % 2 === 0 ? "proj-a" : "proj-b",
        action: "new",
      }));
      updateImportStatus(importId, "previewed", { diffJson: JSON.stringify(diff) });
      patchRestoreState(importId, {
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.0",
            sourceInstanceLabel: null,
            counts: { chat: count },
            restoredBytes: 0,
            hasInstanceEntity: false,
            includesSecrets: false,
            encrypted: false,
          },
          fullRestore: false,
          fresh: null,
          blockers: [],
          counts: { new: count, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [
            { sourceId: "proj-a", name: "Alpha", description: null, isDefault: false, defaultWorkspaceSourceId: null },
            { sourceId: "proj-b", name: "Beta", description: null, isDefault: false, defaultWorkspaceSourceId: null },
          ],
          brings: [],
          leftBehind: [],
          leftBehindCount: 0,
          chatKindCounts: { cron: 0, helper: 0, user: count },
        },
      });
    };

    makePreview("imp-chats-a", 65);
    makePreview("imp-chats-b", 65);

    const page1 = (await call({ importId: "imp-chats-a" })).imports[0].brings?.chats;
    expect(page1?.total).toBe(65);
    expect(page1?.items).toHaveLength(50);
    expect(page1?.items[0]).toEqual({
      key: "chat:agent:main:main",
      title: "Chat 0",
      kind: "user",
      projectId: "proj-a",
      projectName: "Alpha",
    });
    expect(page1?.nextCursor).toEqual(expect.any(String));

    const page2 = (await call({ importId: "imp-chats-a", chatsCursor: page1!.nextCursor })).imports[0].brings?.chats;
    expect(page2?.total).toBe(65);
    expect(page2?.items).toHaveLength(15);
    expect(page2?.nextCursor).toBeNull();
    expect([...page1!.items, ...page2!.items].map((c) => c.title)).toEqual(
      Array.from({ length: 65 }, (_, i) => `Chat ${i}`),
    );

    // Cross-import cursor is rejected even though both imports share identical session keys.
    const crossImport = resultText(
      (await createBackupStatusTool().execute("call-cross-import", {
        importId: "imp-chats-b",
        chatsCursor: page1!.nextCursor,
      })) as never,
    );
    expect(crossImport).toContain('"status": "error"');
    expect(crossImport).toContain("chatsCursor");
    expect(crossImport).not.toContain("bringsCursor");

    // Cross-filter cursor is rejected when chatKind or chatProject changes.
    const crossFilter = resultText(
      (await createBackupStatusTool().execute("call-cross-filter", {
        importId: "imp-chats-a",
        chatProject: "Alpha",
        chatsCursor: page1!.nextCursor,
      })) as never,
    );
    expect(crossFilter).toContain('"status": "error"');
    expect(crossFilter).toContain("chatsCursor");

    // Malformed cursor rejected cleanly.
    const bad = resultText(
      (await createBackupStatusTool().execute("call-bad-chats", {
        importId: "imp-chats-a",
        chatsCursor: "not-a-cursor",
      })) as never,
    );
    expect(bad).toContain('"status": "error"');
    expect(bad).toContain("chatsCursor");

    // Without importId, chatsCursor is ignored and every import starts at page 1.
    const recent = (await call({ chatsCursor: page1!.nextCursor })).imports.find(
      (entry) => entry.importId === "imp-chats-a",
    );
    expect(recent?.brings?.chats.items[0]?.key).toBe("chat:agent:main:main");

    // Pre-preview import still rejects a non-empty chatsCursor.
    updateImportStatus("imp-chats-b", "previewing");
    patchRestoreState("imp-chats-b", { preview: null });
    const prePreview = resultText(
      (await createBackupStatusTool().execute("call-pre-preview-chats", {
        importId: "imp-chats-b",
        chatsCursor: page1!.nextCursor,
      })) as never,
    );
    expect(prePreview).toContain('"status": "error"');
    expect(prePreview).toContain("chatsCursor");
  });

  it("never exposes a Vault item's secret value while keeping its title as a name in the checklist", async () => {
    const VAULT_TITLE = "Stripe live key";
    const VAULT_SECRET = "sk_live_canary_vault_secret_9911"; // secret-scan-ok: a test canary, not a credential
    const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
    try {
      const { importExtractDir } = await import("./import-staging.js");
      createImport("impvault1", "operator");
      const vaultDir = join(importExtractDir("impvault1"), "instance", "vault");
      mkdirSync(vaultDir, { recursive: true });
      writeFileSync(
        join(vaultDir, "items.jsonl"),
        `${JSON.stringify({ id: "v1", title: VAULT_TITLE, kind: "api-key", value: VAULT_SECRET })}\n`,
      );
      updateImportStatus("impvault1", "previewed", {
        diffJson: JSON.stringify([{ type: "workspace", id: "ws-1", name: "Billing", action: "new" }]),
      });
      patchRestoreState("impvault1", {
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.0",
            sourceInstanceLabel: null,
            counts: {},
            restoredBytes: 100,
            hasInstanceEntity: true,
            includesSecrets: true, // secret-scan-ok: a flag field, not a credential
            encrypted: true,
          },
          fullRestore: true,
          fresh: null,
          blockers: [],
          counts: { new: 1, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [],
          brings: [],
          leftBehind: [],
          leftBehindCount: 0,
          chatKindCounts: { cron: 0, helper: 0, user: 0 },
        },
        checklist: [
          {
            kind: "reenterVaultItem",
            label: `Re-enter "${VAULT_TITLE}" in the vault`,
            link: null,
            done: false,
            detail: "api-key",
          },
        ],
      });

      const raw = resultText(
        (await createBackupStatusTool().execute("call-vault", { importId: "impvault1" })) as never,
      );
      expect(raw).not.toContain(VAULT_SECRET);
      expect(raw).not.toContain("items.jsonl");
      expect(raw).toContain(VAULT_TITLE);
      const output = JSON.parse(raw) as BackupStatusToolOutput;
      expect(output.imports[0].brings).toEqual({
        projects: [],
        agents: [],
        memorySpaces: [],
        workspaces: ["Billing"],
        chats: { items: [], nextCursor: null, total: 0 },
        nextCursor: null,
        total: 1,
        totals: { projects: 0, agents: 0, memorySpaces: 0, workspaces: 1 },
      });
      // A Vault item title is never listed as a chat title.
      expect(output.imports[0].brings?.chats.items.some((chat) => chat.title === VAULT_TITLE)).toBe(false);
    } finally {
      if (savedStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
      }
    }
  });

  it("recomputes cached preview not_fresh blockers live and read-only for agent callers without mutating restoreJson", async () => {
    const askingKey = "agent:main:webchat:status-fresh";
    const importId = "imp-status-live-fresh";
    createImport(importId, "agent:main", { startedBySessionKey: askingKey });
    updateImportStatus(importId, "previewed", { partCount: 1, partsReceived: 1 });
    patchRestoreState(importId, {
      phase: "previewing",
      unlockVaultItemId: "v-unlock-status",
      moveCodeVaultItemId: "v-move-status",
      preview: {
        summary: {
          sourceRuntimeVersion: "4.0.0",
          sourceInstanceLabel: null,
          counts: { instance: 1 },
          restoredBytes: 120,
          hasInstanceEntity: true,
          includesSecrets: true, // secret-scan-ok: a flag field, not a credential
          encrypted: true,
        },
        fullRestore: true,
        fresh: {
          fresh: false,
          checkedAt: "2026-09-30T12:00:00.000Z",
          findings: [
            { area: { kind: "entity", entityType: "chat" }, count: 2, examples: ["Onboarding", "Move chat"] },
            {
              area: {
                kind: "store",
                censusKey: "home:agents/default/agent/auth-profiles.json",
                store: "providerAccounts",
              },
              count: 1,
              examples: ["player-one-provider:default"],
            },
          ],
        },
        blockers: [
          {
            code: "not_fresh",
            detail: {
              instanceOnly: true,
              findings: [
                { area: { kind: "entity", entityType: "chat" }, count: 2, examples: ["Onboarding", "Move chat"] },
              ],
            },
          },
        ],
        counts: { new: 1, collision: 0, missingDep: 0 },
        projectMappings: [],
        requiresTargetProject: false,
        projects: [],
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
      },
    });

    const beforeRaw = getImport(importId)!.restoreJson;
    const baseSources = {
      listCandidates: async (type: string) =>
        type === "chat"
          ? [
              { id: "agent:main:aa:onboarding", name: "Onboarding" },
              { id: askingKey, name: "Move chat" },
            ]
          : [],
      workspaceFacts: () => new Map(),
      projects: () => [{ id: DEFAULT_PROJECT_ID, name: "Default" }],
      channels: () => ({}),
      providerAccountIds: async () => ["player-one-provider:default"],
      providerVaultItemIds: async () => new Set(["v-provider-status"]),
      apiKeys: () => [],
      vaultItems: async () => [
        {
          id: "v-provider-status",
          title: "Provider key",
          metadata: { title: "Provider key", kind: "secret-text" as const, tags: [], aliases: [] },
        },
        {
          id: "v-move-status",
          title: "Move code",
          metadata: { title: "Move code", kind: "secret-text" as const, tags: [], aliases: [] },
        },
        {
          id: "v-unlock-status",
          title: "Unlock code",
          metadata: { title: "Unlock code", kind: "secret-text" as const, tags: [], aliases: [] },
        },
      ],
      hostedSites: () => [],
      dynamicTools: async () => [],
      installedHooks: () => [],
      installedPlugins: () => [],
      a2aPairings: () => [],
      webhookEndpoints: () => [],
      phoneLines: () => [],
      teamChat: () => [],
      modelRouting: () => ["the default models"],
      providerConnections: () => ["player-one-provider"],
      teams: () => [],
    };

    // 1. Live Arc is fresh under the calling session's own traces -> stale not_fresh blocker is omitted.
    const freshTool = createBackupStatusTool({ sessionKey: askingKey, freshSources: baseSources });
    const freshOut = JSON.parse(
      resultText((await freshTool.execute("call-fresh", { importId })) as never),
    ) as BackupStatusToolOutput;
    expect(freshOut.imports[0].blockers).toEqual([]);
    expect(freshOut.imports[0].mergeStillPossible).toBe(false);
    expect(freshOut.imports[0].progress).not.toContain("blocked:");
    // Stored preview in DB is byte-identical (strictly read-only).
    expect(getImport(importId)!.restoreJson).toBe(beforeRaw);

    // 2. Live Arc has one real extra chat -> reports ONLY the live finding, never the stale cached list, and still never mutates DB.
    const dirtyTool = createBackupStatusTool({
      sessionKey: askingKey,
      freshSources: {
        ...baseSources,
        listCandidates: async (type: string) =>
          type === "chat"
            ? [
                { id: "agent:main:aa:onboarding", name: "Onboarding" },
                { id: askingKey, name: "Move chat" },
                { id: "agent:general:ops-gateb-proof", name: "Ops probe" },
              ]
            : [],
      },
    });
    const dirtyOut = JSON.parse(
      resultText((await dirtyTool.execute("call-dirty", { importId })) as never),
    ) as BackupStatusToolOutput;
    expect(dirtyOut.imports[0].blockers).toHaveLength(1);
    expect(dirtyOut.imports[0].blockers[0].code).toBe("not_fresh");
    expect(dirtyOut.imports[0].blockers[0].detail).toMatchObject({
      instanceOnly: true,
      findings: [{ area: { kind: "entity", entityType: "chat" }, count: 1, examples: ["Ops probe"] }],
    });
    expect(getImport(importId)!.restoreJson).toBe(beforeRaw);
  });

  it("falls back read-only to staged chat.json for pre-#1136 diffs without mutating DB or creating missing staging", async () => {
    const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
    try {
      const workProjectId = "20000000-0000-4000-8000-000000000002";
      const previewBase = {
        summary: {
          sourceRuntimeVersion: "4.0.0",
          sourceInstanceLabel: null,
          counts: { chat: 3 },
          restoredBytes: 100,
          hasInstanceEntity: false,
          includesSecrets: false,
          encrypted: false,
        },
        fullRestore: false,
        fresh: null,
        blockers: [],
        counts: { new: 3, collision: 0, missingDep: 0 },
        projectMappings: [],
        requiresTargetProject: false,
        projects: [
          {
            sourceId: DEFAULT_PROJECT_ID,
            name: "Default Project",
            description: null,
            isDefault: true,
            defaultWorkspaceSourceId: null,
          },
          {
            sourceId: workProjectId,
            name: "Work",
            description: null,
            isDefault: false,
            defaultWorkspaceSourceId: null,
          },
        ],
        brings: [],
        leftBehind: [],
        leftBehindCount: 0,
        chatKindCounts: { cron: 0, helper: 0, user: 3 },
      };

      // Segment helper matches flowArchiveSegment verbatim across special characters.
      for (const sampleId of [
        "agent:main:aa:legacy-auto",
        "agent:main:webchat:with spaces/and:colons",
        "agent:worker:cron:job-123",
      ]) {
        expect(stagedChatArchiveSegment(sampleId)).toBe(flowArchiveSegment(sampleId));
      }

      // 1. Pre-#1136 import with staging still on disk (no zip parts, no manifest.json needed: only extracted chat.json).
      const oldId = "impoldstaged1";
      createImport(oldId, "operator");
      const stagingDir = importStagingPath(oldId);
      const extractDir = join(stagingDir, "extracted");
      const writeStagedChat = (sessionKey: string, payload: Record<string, unknown>) => {
        const dir = join(extractDir, "chats", stagedChatArchiveSegment(sessionKey));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "chat.json"), JSON.stringify(payload));
      };
      writeStagedChat("agent:main:aa:legacy-auto", {
        bundleVersion: 2,
        sessionKey: "agent:main:aa:legacy-auto",
        projectId: workProjectId,
        title: "Q4 Budget (auto)",
        titleSource: "auto",
        catalogue: { firstText: "CANARY_FIRST_TEXT_FALLBACK" },
      });
      writeStagedChat("agent:main:aa:legacy-untitled", {
        bundleVersion: 2,
        sessionKey: "agent:main:aa:legacy-untitled",
        projectId: DEFAULT_PROJECT_ID,
        title: null,
        catalogue: { firstText: "CANARY_UNTITLED_FIRST_TEXT" },
      });
      // Even if staged chat.json has a title, an explicit chatTitle: null on a new-shape diff row must stay null.
      writeStagedChat("agent:main:aa:new-explicit-null", {
        bundleVersion: 2,
        sessionKey: "agent:main:aa:new-explicit-null",
        projectId: DEFAULT_PROJECT_ID,
        title: "SHOULD_NOT_OVERRIDE_EXPLICIT_NULL",
      });

      const diff = [
        // Old-shape rows: no chatTitle and no projectId keys.
        { type: "chat", id: "agent:main:aa:legacy-auto", name: "legacy-auto-name", action: "new" },
        { type: "chat", id: "agent:main:aa:legacy-untitled", name: "CANARY_MANIFEST_NAME", action: "new" },
        // New-shape row: explicit chatTitle: null + projectId already recorded.
        {
          type: "chat",
          id: "agent:main:aa:new-explicit-null",
          name: "Should Not Show",
          chatTitle: null,
          projectId: DEFAULT_PROJECT_ID,
          action: "new",
        },
      ];
      updateImportStatus(oldId, "previewed", { diffJson: JSON.stringify(diff) });
      patchRestoreState(oldId, { preview: previewBase });

      const beforeDiffJson = getImport(oldId)!.diffJson;
      const beforeRestoreJson = getImport(oldId)!.restoreJson;

      const raw = resultText((await createBackupStatusTool().execute("call-old", { importId: oldId })) as never);
      expect(raw).not.toContain("CANARY_FIRST_TEXT_FALLBACK");
      expect(raw).not.toContain("CANARY_UNTITLED_FIRST_TEXT");
      expect(raw).not.toContain("CANARY_MANIFEST_NAME");
      expect(raw).not.toContain("SHOULD_NOT_OVERRIDE_EXPLICIT_NULL");
      const output = JSON.parse(raw) as BackupStatusToolOutput;
      expect(output.imports[0].brings?.chats).toEqual({
        items: [
          {
            key: "chat:agent:main:aa:legacy-auto",
            title: "Q4 Budget (auto)",
            kind: "user",
            projectId: workProjectId,
            projectName: "Work",
          },
          {
            key: "chat:agent:main:aa:legacy-untitled",
            title: null,
            kind: "user",
            projectId: DEFAULT_PROJECT_ID,
            projectName: "Default Project",
          },
          {
            key: "chat:agent:main:aa:new-explicit-null",
            title: null,
            kind: "user",
            projectId: DEFAULT_PROJECT_ID,
            projectName: "Default Project",
          },
        ],
        nextCursor: null,
        total: 3,
      });

      // Filtering by chatProject on legacy rows (no projectId in diffJson) fails closed
      // without unbounded pre-paging disk scans; new-shape rows with recorded projectId match normally.
      const filtered = (await call({ importId: oldId, chatProject: "Work" })).imports[0].brings?.chats;
      expect(filtered).toEqual({ items: [], nextCursor: null, total: 0 });
      const filteredDefault = (await call({ importId: oldId, chatProject: "Default Project" })).imports[0].brings
        ?.chats;
      expect(filteredDefault?.items.map((chat) => chat.key)).toEqual(["chat:agent:main:aa:new-explicit-null"]);
      expect(filteredDefault?.total).toBe(1);

      // Strictly read-only: DB row untouched.
      expect(getImport(oldId)!.diffJson).toBe(beforeDiffJson);
      expect(getImport(oldId)!.restoreJson).toBe(beforeRestoreJson);

      // 2. Missing staging: fails closed to null and NEVER creates the staging directory.
      const goneId = "impgonestaging1";
      createImport(goneId, "operator");
      updateImportStatus(goneId, "previewed", {
        diffJson: JSON.stringify([{ type: "chat", id: "agent:main:aa:gone", name: "CANARY_GONE", action: "new" }]),
      });
      patchRestoreState(goneId, { preview: { ...previewBase, chatKindCounts: { cron: 0, helper: 0, user: 1 } } });
      expect(existsSync(importStagingPath(goneId))).toBe(false);

      const goneRaw = resultText((await createBackupStatusTool().execute("call-gone", { importId: goneId })) as never);
      expect(goneRaw).not.toContain("CANARY_GONE");
      const goneOut = JSON.parse(goneRaw) as BackupStatusToolOutput;
      expect(goneOut.imports[0].brings?.chats.items).toEqual([
        {
          key: "chat:agent:main:aa:gone",
          title: null,
          kind: "user",
          projectId: null,
          projectName: null,
        },
      ]);
      expect(existsSync(importStagingPath(goneId))).toBe(false);
    } finally {
      if (savedStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
      }
    }
  });

  it("refuses hostile symlinks, path escapes, oversized chat.json and sessionKey mismatches in staged fallback", async () => {
    const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
    try {
      const outsideDir = join(directory, "outside-secret");
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = join(outsideDir, "secret.json");
      writeFileSync(
        outsideFile,
        JSON.stringify({ sessionKey: "agent:main:aa:symfile", title: "SECRET_OUTSIDE_FILE", projectId: "proj-evil" }),
      );
      writeFileSync(
        join(outsideDir, "chat.json"),
        JSON.stringify({ sessionKey: "agent:main:aa:symdir", title: "SECRET_OUTSIDE_DIR" }),
      );

      const importId = "imphostile1";
      createImport(importId, "operator");
      const stagingDir = importStagingPath(importId);
      const extractDir = join(stagingDir, "extracted");
      const goodId = "agent:main:aa:good";
      const symfileId = "agent:main:aa:symfile";
      const symdirId = "agent:main:aa:symdir";
      const escapeId = "../../../outside-secret/secret";
      const bigId = "agent:main:aa:big";
      const wrongKeyId = "agent:main:aa:wrongkey";
      const missingKeyId = "agent:main:aa:missingkey";
      const collideA = `agent:main:aa:${MOVE_CODE_PREFIX}firstsecret`;
      const collideB = `agent:main:aa:${MOVE_CODE_PREFIX}secondsecret`;

      mkdirSync(join(extractDir, "chats", stagedChatArchiveSegment(goodId)), { recursive: true });
      mkdirSync(join(extractDir, "chats", stagedChatArchiveSegment(symfileId)), { recursive: true });
      mkdirSync(join(extractDir, "chats", stagedChatArchiveSegment(bigId)), { recursive: true });
      mkdirSync(join(extractDir, "chats", stagedChatArchiveSegment(wrongKeyId)), { recursive: true });
      mkdirSync(join(extractDir, "chats", stagedChatArchiveSegment(missingKeyId)), { recursive: true });
      mkdirSync(join(extractDir, "chats", stagedChatArchiveSegment(collideA)), { recursive: true });
      mkdirSync(join(extractDir, "chats", stagedChatArchiveSegment(collideB)), { recursive: true });
      symlinkSync(outsideFile, join(extractDir, "chats", stagedChatArchiveSegment(symfileId), "chat.json"));
      symlinkSync(outsideDir, join(extractDir, "chats", stagedChatArchiveSegment(symdirId)));
      writeFileSync(
        join(extractDir, "chats", stagedChatArchiveSegment(goodId), "chat.json"),
        JSON.stringify({ sessionKey: goodId, title: "Good Chat", projectId: DEFAULT_PROJECT_ID }),
      );
      writeFileSync(
        join(extractDir, "chats", stagedChatArchiveSegment(wrongKeyId), "chat.json"),
        JSON.stringify({ sessionKey: "agent:main:aa:other", title: "SECRET_MISMATCHED_KEY" }),
      );
      writeFileSync(
        join(extractDir, "chats", stagedChatArchiveSegment(missingKeyId), "chat.json"),
        JSON.stringify({ title: "SECRET_MISSING_KEY" }),
      );
      // Oversized chat.json (> 1 MiB) must be refused before reading.
      writeFileSync(
        join(extractDir, "chats", stagedChatArchiveSegment(bigId), "chat.json"),
        JSON.stringify({ sessionKey: bigId, title: "SECRET_OVERSIZED_TITLE", pad: "x".repeat(1024 * 1024 + 128) }),
      );
      // Two distinct chat ids whose scrubbed keys collide must keep their own titles.
      writeFileSync(
        join(extractDir, "chats", stagedChatArchiveSegment(collideA), "chat.json"),
        JSON.stringify({ sessionKey: collideA, title: "First Colliding Title", projectId: DEFAULT_PROJECT_ID }),
      );
      writeFileSync(
        join(extractDir, "chats", stagedChatArchiveSegment(collideB), "chat.json"),
        JSON.stringify({ sessionKey: collideB, title: "Second Colliding Title", projectId: DEFAULT_PROJECT_ID }),
      );

      const diff = [
        { type: "chat", id: goodId, name: "x", action: "new" },
        { type: "chat", id: symfileId, name: "x", action: "new" },
        { type: "chat", id: symdirId, name: "x", action: "new" },
        { type: "chat", id: escapeId, name: "x", action: "new" },
        { type: "chat", id: bigId, name: "x", action: "new" },
        { type: "chat", id: wrongKeyId, name: "x", action: "new" },
        { type: "chat", id: missingKeyId, name: "x", action: "new" },
        { type: "chat", id: collideA, name: "x", action: "new" },
        { type: "chat", id: collideB, name: "x", action: "new" },
      ];
      updateImportStatus(importId, "previewed", { diffJson: JSON.stringify(diff) });
      patchRestoreState(importId, {
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.0",
            sourceInstanceLabel: null,
            counts: { chat: diff.length },
            restoredBytes: 100,
            hasInstanceEntity: false,
            includesSecrets: false,
            encrypted: true,
          },
          fullRestore: false,
          fresh: null,
          blockers: [],
          counts: { new: diff.length, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [
            {
              sourceId: DEFAULT_PROJECT_ID,
              name: "Default Project",
              description: null,
              isDefault: true,
              defaultWorkspaceSourceId: null,
            },
          ],
          brings: [],
          leftBehind: [],
          leftBehindCount: 0,
          chatKindCounts: { cron: 0, helper: 0, user: diff.length },
        },
      });

      const raw = resultText((await createBackupStatusTool().execute("call-hostile", { importId })) as never);
      for (const secret of [
        "SECRET_OUTSIDE_FILE",
        "SECRET_OUTSIDE_DIR",
        "SECRET_OVERSIZED_TITLE",
        "SECRET_MISMATCHED_KEY",
        "SECRET_MISSING_KEY",
        "proj-evil",
      ]) {
        expect(raw, secret).not.toContain(secret);
      }
      const output = JSON.parse(raw) as BackupStatusToolOutput;
      expect(output.imports[0].brings?.chats.items.map((c) => [c.key, c.title])).toEqual([
        [`chat:${goodId}`, "Good Chat"],
        [`chat:${symfileId}`, null],
        [`chat:${symdirId}`, null],
        [`chat:${escapeId}`, null],
        [`chat:${bigId}`, null],
        [`chat:${wrongKeyId}`, null],
        [`chat:${missingKeyId}`, null],
        [`chat:agent:main:aa:${SECRET_SENTINEL}`, "First Colliding Title"],
        [`chat:agent:main:aa:${SECRET_SENTINEL}`, "Second Colliding Title"],
      ]);

      // Symlinked chats/ intermediate directory must fail closed for every chat.
      mkdirSync(join(outsideDir, "chats", stagedChatArchiveSegment(goodId)), { recursive: true });
      writeFileSync(
        join(outsideDir, "chats", stagedChatArchiveSegment(goodId), "chat.json"),
        JSON.stringify({ sessionKey: goodId, title: "SECRET_OUTSIDE_CHATS_DIR" }),
      );
      rmSync(join(extractDir, "chats"), { recursive: true, force: true });
      symlinkSync(join(outsideDir, "chats"), join(extractDir, "chats"));
      const symChatsRaw = resultText((await createBackupStatusTool().execute("call-sym-chats", { importId })) as never);
      expect(symChatsRaw).not.toContain("SECRET_OUTSIDE_CHATS_DIR");
      expect(
        (JSON.parse(symChatsRaw) as BackupStatusToolOutput).imports[0].brings?.chats.items.every(
          (c) => c.title === null,
        ),
      ).toBe(true);

      // Symlinked extracted directory must also fail closed for every chat.
      rmSync(extractDir, { recursive: true, force: true });
      symlinkSync(outsideDir, extractDir);
      const symExtractRaw = resultText(
        (await createBackupStatusTool().execute("call-sym-extract", { importId })) as never,
      );
      expect(symExtractRaw).not.toContain("SECRET_OUTSIDE_CHATS_DIR");
      const symExtractOut = (JSON.parse(symExtractRaw) as BackupStatusToolOutput).imports[0].brings?.chats.items;
      expect(symExtractOut?.every((c) => c.title === null)).toBe(true);
    } finally {
      if (savedStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
      }
    }
  });

  it("caps staged fallback reads to one page (<= 50) and reads 0 files for chatProject on legacy rows", async () => {
    const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
    try {
      const importId = "imppagecap1";
      const workProjectId = "proj-work";
      createImport(importId, "operator");
      const extractDir = join(importStagingPath(importId), "extracted");
      const diff: Array<Record<string, unknown>> = [];
      const allChatIds: string[] = [];
      for (let i = 0; i < 120; i += 1) {
        const key = `agent:main:aa:cap-${String(i).padStart(3, "0")}`;
        allChatIds.push(key);
        diff.push({ type: "chat", id: key, name: `legacy-${i}`, action: "new" });
        const dir = join(extractDir, "chats", stagedChatArchiveSegment(key));
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "chat.json"),
          JSON.stringify({ sessionKey: key, title: `Capped Title ${i}`, projectId: workProjectId }),
        );
      }
      updateImportStatus(importId, "previewed", { diffJson: JSON.stringify(diff) });
      patchRestoreState(importId, {
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.0",
            sourceInstanceLabel: null,
            counts: { chat: 120 },
            restoredBytes: 1_000,
            hasInstanceEntity: false,
            includesSecrets: false,
            encrypted: false,
          },
          fullRestore: false,
          fresh: null,
          blockers: [],
          counts: { new: 120, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [
            {
              sourceId: workProjectId,
              name: "Work",
              description: null,
              isDefault: false,
              defaultWorkspaceSourceId: null,
            },
          ],
          brings: [],
          leftBehind: [],
          leftBehindCount: 0,
          chatKindCounts: { cron: 0, helper: 0, user: 120 },
        },
      });

      const openSpy = vi.spyOn(fsPromises, "open");
      try {
        // chatProject on legacy rows without projectId in diffJson fails closed with 0 file opens.
        const filtered = await call({ importId, chatProject: "Work" });
        expect(filtered.imports[0].brings?.chats).toEqual({ items: [], nextCursor: null, total: 0 });
        expect(openSpy).toHaveBeenCalledTimes(0);

        // Unfiltered page 1 opens at most 50 staged chat.json files (never all 120).
        const page1 = await call({ importId });
        expect(page1.imports[0].brings?.chats.items).toHaveLength(50);
        expect(page1.imports[0].brings?.chats.items[0]?.title).toBe("Capped Title 0");
        expect(page1.imports[0].brings?.chats.items[49]?.title).toBe("Capped Title 49");
        expect(page1.imports[0].brings?.chats.total).toBe(120);
        expect(openSpy).toHaveBeenCalledTimes(50);

        // Direct call to readStagedChatMetaForImport also enforces MAX_STAGED_CHAT_READS (50).
        openSpy.mockClear();
        const direct = await readStagedChatMetaForImport(importId, allChatIds);
        expect(direct.size).toBe(MAX_STAGED_CHAT_READS);
        expect(openSpy).toHaveBeenCalledTimes(MAX_STAGED_CHAT_READS);
      } finally {
        openSpy.mockRestore();
      }
    } finally {
      if (savedStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
      }
    }
  });

  it("yields the event loop while building brings and page-bounded staged fallback for a large diff", async () => {
    const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = join(directory, "state");
    try {
      // Warm dynamic imports so only brings work is measured below.
      const warmId = "impwarmyield1";
      createImport(warmId, "operator");
      updateImportStatus(warmId, "previewed", { diffJson: "[]" });
      patchRestoreState(warmId, {
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.0",
            sourceInstanceLabel: null,
            counts: {},
            restoredBytes: 0,
            hasInstanceEntity: false,
            includesSecrets: false,
            encrypted: false,
          },
          fullRestore: false,
          fresh: null,
          blockers: [],
          counts: { new: 0, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [],
          brings: [],
          leftBehind: [],
          leftBehindCount: 0,
          chatKindCounts: { cron: 0, helper: 0, user: 0 },
        },
      });
      await call({ importId: warmId });

      // Seed a large legacy diff (12,000 entities: 6,000 workspaces/agents/memorySpaces + 6,000 chats).
      const largeId = "implargediff1";
      createImport(largeId, "operator");
      const stagingDir = importStagingPath(largeId);
      const extractDir = join(stagingDir, "extracted");
      mkdirSync(extractDir, { recursive: true });
      const longLabel = "Workspace Holding Name ".repeat(8);
      const diff: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 6_000; i += 1) {
        diff.push({
          type: i % 3 === 0 ? "workspace" : i % 3 === 1 ? "agent" : "memorySystem",
          id: `ent-${i}`,
          name: `${longLabel}#${i}`,
          action: "new",
        });
      }
      for (let i = 0; i < 6_000; i += 1) {
        const key = `agent:main:aa:chat-${String(i).padStart(5, "0")}`;
        diff.push({
          type: "chat",
          id: key,
          name: `manifest-${i}`,
          action: "new",
        });
        // Only write chat.json for the first 60 chats so reading beyond the 50-item page would also show up.
        if (i < 60) {
          const dir = join(extractDir, "chats", stagedChatArchiveSegment(key));
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            join(dir, "chat.json"),
            JSON.stringify({ sessionKey: key, title: `Staged Title ${i}`, projectId: DEFAULT_PROJECT_ID }),
          );
        }
      }
      updateImportStatus(largeId, "previewed", { diffJson: JSON.stringify(diff) });
      patchRestoreState(largeId, {
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.0",
            sourceInstanceLabel: null,
            counts: { chat: 6_000, workspace: 2_000, agent: 2_000, memorySystem: 2_000 },
            restoredBytes: 1_000_000,
            hasInstanceEntity: false,
            includesSecrets: false,
            encrypted: false,
          },
          fullRestore: false,
          fresh: null,
          blockers: [],
          counts: { new: 12_000, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [
            {
              sourceId: DEFAULT_PROJECT_ID,
              name: "Default Project",
              description: null,
              isDefault: true,
              defaultWorkspaceSourceId: null,
            },
          ],
          brings: [],
          leftBehind: [],
          leftBehindCount: 0,
        },
      });

      // Also test a pure-CPU large new-shape diff (no staged fallback) to verify the brings loop itself yields.
      const cpuId = "implargecpu1";
      createImport(cpuId, "operator");
      const cpuDiff = diff.map((row) =>
        row.type === "chat" ? { ...row, chatTitle: `Title ${String(row.id)}`, projectId: DEFAULT_PROJECT_ID } : row,
      );
      updateImportStatus(cpuId, "previewed", { diffJson: JSON.stringify(cpuDiff) });
      patchRestoreState(cpuId, {
        preview: {
          summary: {
            sourceRuntimeVersion: "4.0.0",
            sourceInstanceLabel: null,
            counts: { chat: 6_000, workspace: 2_000, agent: 2_000, memorySystem: 2_000 },
            restoredBytes: 1_000_000,
            hasInstanceEntity: false,
            includesSecrets: false,
            encrypted: false,
          },
          fullRestore: false,
          fresh: null,
          blockers: [],
          counts: { new: 12_000, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [
            {
              sourceId: DEFAULT_PROJECT_ID,
              name: "Default Project",
              description: null,
              isDefault: true,
              defaultWorkspaceSourceId: null,
            },
          ],
          brings: [],
          leftBehind: [],
          leftBehindCount: 0,
        },
      });

      const watchLoop = () => {
        let immediateTurns = 0;
        let active = true;
        const pump = () => {
          if (!active) {
            return;
          }
          immediateTurns += 1;
          setImmediate(pump);
        };
        setImmediate(pump);
        return {
          stop: () => {
            active = false;
            return { immediateTurns };
          },
        };
      };

      const cpuLoop = watchLoop();
      const cpuOut = await call({ importId: cpuId });
      const cpuMetrics = cpuLoop.stop();
      expect(cpuOut.imports[0].brings?.chats.items).toHaveLength(50);
      expect(cpuOut.imports[0].brings?.chats.total).toBe(6_000);
      expect(cpuOut.imports[0].chatKindCounts).toEqual({ cron: 0, helper: 0, user: 6_000 });
      expect(cpuMetrics.immediateTurns).toBeGreaterThan(0);

      const stagedLoop = watchLoop();
      const stagedOut = await call({ importId: largeId });
      const stagedMetrics = stagedLoop.stop();
      expect(stagedOut.imports[0].brings?.chats.items).toHaveLength(50);
      expect(stagedOut.imports[0].brings?.chats.items[0]?.title).toBe("Staged Title 0");
      expect(stagedOut.imports[0].brings?.chats.items[49]?.title).toBe("Staged Title 49");
      expect(stagedOut.imports[0].brings?.chats.total).toBe(6_000);
      expect(stagedMetrics.immediateTurns).toBeGreaterThan(0);
    } finally {
      if (savedStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
      }
    }
  });
});
