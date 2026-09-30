import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COORDINATOR_TOOLS,
  MAIN_EXTRA_TOOLS,
  SANDBOX_BUILTINS,
  SUPPORT_TOOLS,
  WORKER_TOOLS,
} from "../agents/tools/policy/agent-groups-access.js";
import { TOOLS_ANY_ACTIVE, TOOLS_MANAGEMENT } from "../agents/tools/policy/agent-tool-groups.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../easy-db/orchestration-store.js";
import { writeAudit } from "./audit.js";
import { MOVE_CODE_PREFIX, type BackupStatusToolOutput } from "./full-contracts.js";
import { preparedSetDir } from "./prepared-set.js";
import { addExportPart, createExport, createImport, markExportReady, updateImportStatus } from "./registry.js";
import {
  BACKUP_STATUS_READ_PATHS,
  BACKUP_STATUS_TOOL_NAME,
  buildBackupStatusOutput,
  createBackupStatusReader,
  createBackupStatusTool,
  type BackupStatusReadPaths,
  restoreImportLink,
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
  it("is owner-only and granted to main alone", () => {
    const tool = createBackupStatusTool({ read: () => ({ backups: [], imports: [], audit: [] }) });
    expect(tool.name).toBe(BACKUP_STATUS_TOOL_NAME);
    expect(tool.ownerOnly).toBe(true);
    expect(TOOLS_MANAGEMENT).toContain(BACKUP_STATUS_TOOL_NAME);
    expect(MAIN_EXTRA_TOOLS).toContain(BACKUP_STATUS_TOOL_NAME);
    for (const [name, surface] of Object.entries({
      TOOLS_ANY_ACTIVE,
      COORDINATOR_TOOLS,
      WORKER_TOOLS,
      SUPPORT_TOOLS,
      SANDBOX_BUILTINS,
    })) {
      expect(surface as readonly string[], name).not.toContain(BACKUP_STATUS_TOOL_NAME);
    }
  });

  it("takes no parameter that could start, move, unlock or release anything", () => {
    const tool = createBackupStatusTool();
    const properties = Object.keys((tool.parameters as { properties: Record<string, unknown> }).properties);
    expect(properties.toSorted()).toEqual(["auditLimit", "importId", "limit"]);
  });
});

describe("backup_status: never a passphrase, code, token or secret", () => {
  it("copies only the contract's fields, whatever the records carry", async () => {
    const tool = createBackupStatusTool({ read: poisonedSnapshot });
    const result = await tool.execute("call-1", {});
    const text = resultText(result as never);
    expectNoCanary(text);
    const output = JSON.parse(text) as BackupStatusToolOutput;

    expect(Object.keys(output).toSorted()).toEqual(["audit", "backups", "imports"]);
    expect(Object.keys(output.backups[0]).toSorted()).toEqual([
      "createdAt",
      "exportId",
      "includesSecrets",
      "kind",
      "link",
      "mode",
      "move",
      "parts",
      "status",
      "warningCount",
    ]);
    expect(Object.keys(output.backups[0].move ?? {}).toSorted()).toEqual(["expiresAt", "state"]);
    expect(Object.keys(output.imports[0]).toSorted()).toEqual([
      "blockers",
      "checklist",
      "createdAt",
      "error",
      "fullRestore",
      "hold",
      "importId",
      "link",
      "phase",
      "pullRefusal",
      "pullState",
      "source",
      "status",
    ]);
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
    // A download link or another origin is never offered as the place to fix something.
    expect(restore.checklist.map((item) => item.link)).toEqual([null, null, "/admin/backups/restore?import=imp1"]);
    expect(output.audit[0].details).toMatchObject({ partCount: 9 });
    // An audit row about an import opens that import; any other opens the Audit log.
    expect(output.audit.map((row) => row.link)).toEqual(["/admin/backups/audit", "/admin/backups/restore?import=imp1"]);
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
      warnings: [{ kind: "tokenShape", archivePath: "workspaces/w1/files/notes.txt" }],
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
        mode: "wholeSet",
        parts: { ready: 1, total: 1 },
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
      ["export.ready", "/admin/backups/audit"],
      ["import.failed", restoreImportLink("imp1")],
      ["move.issue", "/admin/backups/audit"],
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

  function part(partNumber: number, downloadUrl: string | null) {
    return {
      partNumber,
      filename: `export-exp1-part-00${partNumber}.zip`,
      bytes: 1,
      sha256: null,
      state: "ready" as const,
      downloadUrl,
    };
  }

  const paths: BackupStatusReadPaths = {
    preparedSetStatus: async (exportId) =>
      exportId === "exp1"
        ? {
            mode: "rollingWindow",
            parts: [
              part(1, null),
              part(2, `/__files__/${SERVE_TOKEN}/p2.zip`),
              part(3, `/__files__/${SERVE_TOKEN}/p3.zip`),
            ],
            warningCount: 4,
          }
        : { mode: "wholeSet", parts: [], warningCount: 0 },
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
      "importStatus",
      "moveStatus",
      "preparedSetStatus",
      "pullStatus",
    ]);
  });
});
