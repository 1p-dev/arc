// Access matrix for backup restore, pull, and audit gateway methods across
// self-hosted password installs, hosted OIDC installs, and installs without
// sign-in, plus parity checks that browser administrators, host CLI export
// commands, and agent backup tools continue to work.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import { createPlayerOneAuthService, type PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createImportCancelTool } from "./agent-tools/import-tools.js";
import { listAudit, writeAudit } from "./audit.js";
import type { BackupStatusToolOutput } from "./full-contracts.js";
import { registerBackupGatewayMethods, type GatewayApi } from "./gateway.js";
import { createImportRecord } from "./import-staging.js";
import { resetBackupMoveForTests } from "./move/consumer.js";
import { addExportPart, createExport, getImport, markExportReady, updateImportStatus } from "./registry.js";
import { createBackupStatusTool } from "./status-tool.js";

type Handler = Parameters<GatewayApi["registerGatewayMethod"]>[1];
type Client = Parameters<Handler>[0]["client"];

interface RpcAnswer {
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
}

const PASSWORD = "restore-access-matrix-password-99"; // secret-scan-ok: test fixture
const ALL_SCOPES = ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"];

const RESTORE_AND_AUDIT_METHODS = [
  "backup.import.create",
  "backup.import.status",
  "backup.import.preview",
  "backup.import.items",
  "backup.import.plan",
  "backup.import.apply",
  "backup.import.golive",
  "backup.import.cancel",
  "backup.import.unlock",
  "backup.pull.start",
  "backup.pull.confirm",
  "backup.pull.status",
  "backup.audit.list",
] as const;

const AUTH_REFUSAL_CODES = new Set(["INVALID_REQUEST", "sign_in_required", "browser_operator_required"]);

function extractToolJson<T>(result: unknown): T {
  const blocks = (result as { content?: Array<{ type?: string; text?: string }> })?.content ?? [];
  const text = blocks.find((block) => block.type === "text" && typeof block.text === "string")?.text ?? "";
  return JSON.parse(text) as T;
}

describe("backup restore and audit access control", () => {
  let tmpDir: string;
  let handlers: Map<string, Handler>;
  let authServices: PlayerOneAuthService[] = [];
  let savedStateDir: string | undefined;

  async function call(method: string, params: Record<string, unknown>, client?: Client): Promise<RpcAnswer> {
    const handler = handlers.get(method);
    if (!handler) {
      throw new Error(`unregistered method: ${method}`);
    }
    let answer: RpcAnswer | undefined;
    await handler({
      params,
      client,
      respond: (ok, payload, error) => {
        answer = { ok, payload, error };
      },
    });
    if (!answer) {
      throw new Error(`${method} did not respond`);
    }
    return answer;
  }

  async function createTestAuthService(
    name: string,
    options: { platformSignIn?: boolean } = {},
  ): Promise<PlayerOneAuthService> {
    const service = await createPlayerOneAuthService({
      env: {},
      seedUsername: "admin",
      seedPassword: PASSWORD,
      deviceBootstrapBaseDir: path.join(tmpDir, `auth-${name}`),
      ...options,
    });
    authServices.push(service);
    return service;
  }

  function seedPreviewedImport(): string {
    const rec = createImportRecord("seed-user");
    updateImportStatus(rec.id, "previewed", {
      diffJson: JSON.stringify([{ type: "chat", id: "chat-1", name: "Operator planning notes", action: "new" }]),
    });
    writeAudit("seed-user", "import.preview", rec.id, { count: 1 });
    return rec.id;
  }

  function paramsForMethod(
    method: (typeof RESTORE_AND_AUDIT_METHODS)[number],
    importId: string,
  ): Record<string, unknown> {
    switch (method) {
      case "backup.import.create":
        return {};
      case "backup.import.status":
      case "backup.import.preview":
      case "backup.import.items":
      case "backup.import.golive":
      case "backup.import.cancel":
      case "backup.pull.confirm":
      case "backup.pull.status":
        return { importId };
      case "backup.import.plan":
        return {
          importId,
          resolution: {
            missingDeps: "abort",
            defaultCollision: "skip",
            selection: { mode: "all", except: [] },
          },
        };
      case "backup.import.apply":
        return {
          importId,
          resolution: {
            missingDeps: "abort",
            defaultCollision: "skip",
            selection: { mode: "all", except: [] },
          },
          planDigest: "digest-1",
        };
      case "backup.import.unlock":
        return { importId, passphrase: "wrong-passphrase-for-test" }; // secret-scan-ok: test fixture
      case "backup.pull.start":
        return { code: "player-one-move-1.invalid" };
      case "backup.audit.list":
        return { limit: 50 };
    }
  }

  beforeEach(() => {
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    tmpDir = mkdtempSync(path.join(tmpdir(), "backup-restore-access-"));
    process.env.PLAYER_ONE_STATE_DIR = path.join(tmpDir, "state");
    setOrchestrationDbPathForTests(path.join(tmpDir, "data", "orchestration.db"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "data", "1p.db"));
    authServices = [];
    handlers = new Map();
    registerBackupGatewayMethods(
      {
        registerGatewayMethod: (name, handler) => {
          handlers.set(name, handler);
        },
      },
      { platformVersion: "test" },
    );
  });

  afterEach(async () => {
    setProcessPlayerOneAuthServiceForTest(undefined);
    for (const service of authServices) {
      await service.whenSessionsPersisted();
    }
    authServices = [];
    resetBackupMoveForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows signed-in password admins and refuses non-admins and non-browser clients on restore and audit RPCs", async () => {
    const service = await createTestAuthService("self-hosted", { platformSignIn: false });
    expect(await service.login("admin", PASSWORD, "dev-seed-admin")).not.toBeNull();
    const promoted = await service.createUser("second-admin", PASSWORD, "admin");
    expect(promoted?.role).toBe("admin");
    expect(await service.login("second-admin", PASSWORD, "dev-promoted-admin")).not.toBeNull();
    const member = await service.createUser("ordinary-member", PASSWORD);
    expect(member?.role).toBe("user");
    expect(await service.login("ordinary-member", PASSWORD, "dev-member")).not.toBeNull();
    setProcessPlayerOneAuthServiceForTest(service);

    const importId = seedPreviewedImport();
    const auditCountBefore = listAudit(100, 0).length;

    const deniedCases: Array<{ label: string; client: Client; expectedCode: string }> = [
      {
        label: "non-admin password user with operator.admin",
        client: { connect: { scopes: ALL_SCOPES, device: { id: "dev-member" } } },
        expectedCode: "browser_operator_required",
      },
      {
        label: "read-only operator on admin device",
        client: { connect: { scopes: ["operator.read"], device: { id: "dev-seed-admin" } } },
        expectedCode: "INVALID_REQUEST",
      },
      {
        label: "write-only operator on admin device",
        client: { connect: { scopes: ["operator.read", "operator.write"], device: { id: "dev-seed-admin" } } },
        expectedCode: "INVALID_REQUEST",
      },
      {
        label: "QR-paired phone with no browser login session",
        client: { connect: { scopes: ALL_SCOPES, device: { id: "dev-qr-phone" } } },
        expectedCode: "sign_in_required",
      },
      {
        label: "token-only caller without a device id",
        client: { connect: { scopes: ALL_SCOPES } },
        expectedCode: "sign_in_required",
      },
      {
        label: "paired phone connected with platformToken",
        client: {
          connect: { scopes: ALL_SCOPES, device: { id: "dev-seed-admin" } },
          internal: { platformToken: { claims: { subject: "sub-1" } } },
        },
        expectedCode: "browser_operator_required",
      },
      {
        label: "installation Arc app",
        client: {
          connect: { scopes: ALL_SCOPES, device: { id: "dev-seed-admin" } },
          internal: { app: { id: "app_1", name: "arc-live", actsAsOwner: true } },
        },
        expectedCode: "browser_operator_required",
      },
      {
        label: "host CLI loopback connection",
        client: {
          connect: { scopes: ALL_SCOPES, device: { id: "dev-seed-admin" } },
          internal: { localHostOperator: true },
        },
        expectedCode: "browser_operator_required",
      },
      {
        label: "local runtime capability",
        client: {
          connect: { scopes: ALL_SCOPES, device: { id: "dev-seed-admin" } },
          internal: { localRuntimeCapability: { scope: "local" } },
        },
        expectedCode: "browser_operator_required",
      },
      {
        label: "API key caller",
        client: {
          connect: { scopes: ALL_SCOPES, device: { id: "dev-seed-admin" } },
          internal: { apiKeyCaller: { keyId: "ek-1" } },
        },
        expectedCode: "browser_operator_required",
      },
      {
        label: "software platformCaller",
        client: {
          connect: { scopes: ALL_SCOPES, device: { id: "dev-seed-admin" } },
          internal: {
            platformCaller: {
              actor: "svc-1",
              expiresAtMs: () => Date.now() + 60_000,
              checkMethod: async () => ({ ok: true }),
              end: () => undefined,
            },
          },
        },
        expectedCode: "browser_operator_required",
      },
    ];

    for (const denied of deniedCases) {
      for (const method of RESTORE_AND_AUDIT_METHODS) {
        const res = await call(method, paramsForMethod(method, importId), denied.client);
        expect(res.ok, `${denied.label} -> ${method}`).toBe(false);
        expect(res.error?.code, `${denied.label} -> ${method}`).toBe(denied.expectedCode);
      }
    }

    // None of the refused calls mutated the existing import or added audit entries.
    expect(getImport(importId)?.status).toBe("previewed");
    expect(listAudit(100, 0)).toHaveLength(auditCountBefore);

    // Both the seed administrator and a promoted administrator in the browser keep full access.
    for (const [deviceId, expectedUserId] of [
      ["dev-seed-admin", "seed-user"],
      ["dev-promoted-admin", promoted!.id],
    ] as const) {
      const adminClient: Client = { connect: { scopes: ALL_SCOPES, device: { id: deviceId } } };
      const created = await call("backup.import.create", {}, adminClient);
      expect(created.ok, deviceId).toBe(true);
      const createdId = (created.payload as { importId: string }).importId;
      expect(getImport(createdId)?.createdBy).toBe(expectedUserId);

      const status = await call("backup.import.status", { importId: createdId }, adminClient);
      expect(status.ok, deviceId).toBe(true);

      const items = await call("backup.import.items", { importId }, adminClient);
      expect(items.ok, deviceId).toBe(true);
      expect((items.payload as { total: number }).total).toBe(1);

      const audit = await call("backup.audit.list", { limit: 50 }, adminClient);
      expect(audit.ok, deviceId).toBe(true);

      const cancelled = await call("backup.import.cancel", { importId: createdId }, adminClient);
      expect(cancelled.ok, deviceId).toBe(true);
      expect(getImport(createdId)?.status).toBe("cancelled");

      // The remaining restore and pull RPCs pass the access gate and reach domain checks.
      for (const method of [
        "backup.import.preview",
        "backup.import.plan",
        "backup.import.apply",
        "backup.import.golive",
        "backup.import.unlock",
        "backup.pull.start",
        "backup.pull.confirm",
        "backup.pull.status",
      ] as const) {
        const res = await call(method, paramsForMethod(method, "missing-import-id"), adminClient);
        expect(res.ok, `${deviceId} -> ${method}`).toBe(false);
        expect(AUTH_REFUSAL_CODES.has(res.error?.code ?? ""), `${deviceId} -> ${method}: ${res.error?.code}`).toBe(
          false,
        );
      }
    }
  });

  it("allows signed-in OIDC admins and refuses OIDC non-admin members on restore and audit RPCs", async () => {
    const service = await createTestAuthService("hosted-oidc", { platformSignIn: true });
    const oidcAdmin = service.upsertPlatformUser({
      sub: "oidc-admin-1",
      email: "owner@example.com",
      appRole: "admin",
    });
    const oidcMember = service.upsertPlatformUser({
      sub: "oidc-member-1",
      email: "member@example.com",
      appRole: "user",
    });
    expect(oidcAdmin?.role).toBe("admin");
    expect(oidcMember?.role).toBe("user");
    service.generateToken(oidcAdmin!, "dev-oidc-admin", {
      platform: { refreshToken: "rt-admin", idToken: "id-admin", accessTokenExpiresAtMs: Date.now() + 300_000 }, // secret-scan-ok: test fixture
    });
    service.generateToken(oidcMember!, "dev-oidc-member", {
      platform: { refreshToken: "rt-member", idToken: "id-member", accessTokenExpiresAtMs: Date.now() + 300_000 }, // secret-scan-ok: test fixture
    });
    setProcessPlayerOneAuthServiceForTest(service);

    const importId = seedPreviewedImport();
    const memberClient: Client = { connect: { scopes: ALL_SCOPES, device: { id: "dev-oidc-member" } } };
    for (const method of RESTORE_AND_AUDIT_METHODS) {
      const res = await call(method, paramsForMethod(method, importId), memberClient);
      expect(res.ok, `oidc member -> ${method}`).toBe(false);
      expect(res.error?.code, `oidc member -> ${method}`).toBe("browser_operator_required");
    }

    const adminClient: Client = { connect: { scopes: ALL_SCOPES, device: { id: "dev-oidc-admin" } } };
    const created = await call("backup.import.create", {}, adminClient);
    expect(created.ok).toBe(true);
    const createdId = (created.payload as { importId: string }).importId;
    expect(getImport(createdId)?.createdBy).toBe("oidc-admin-1");
    expect((await call("backup.import.status", { importId: createdId }, adminClient)).ok).toBe(true);
    expect((await call("backup.import.items", { importId }, adminClient)).ok).toBe(true);
    expect((await call("backup.audit.list", { limit: 20 }, adminClient)).ok).toBe(true);
    expect((await call("backup.import.cancel", { importId: createdId }, adminClient)).ok).toBe(true);
  });

  it("fails closed on every restore and audit RPC when no auth service is configured", async () => {
    setProcessPlayerOneAuthServiceForTest(undefined);
    const importId = seedPreviewedImport();
    const client: Client = { connect: { scopes: ALL_SCOPES, device: { id: "dev-any" } } };
    for (const method of RESTORE_AND_AUDIT_METHODS) {
      const res = await call(method, paramsForMethod(method, importId), client);
      expect(res.ok, `no-auth -> ${method}`).toBe(false);
      expect(res.error?.code, `no-auth -> ${method}`).toBe("sign_in_required");
    }
  });

  it("keeps host CLI backup export RPCs and agent backup tools working without a browser admin session", async () => {
    setProcessPlayerOneAuthServiceForTest(undefined);
    const importId = seedPreviewedImport();

    // Host CLI (`1p backup export` / `move-code`) uses `backup.export.status`,
    // `backup.export.hostStart`, and `backup.move.issueToVault` on a localHostOperator connection.
    createExport({
      id: "exp-cli-1",
      createdBy: "client:cli",
      selection: { skills: "all" },
      scope: { kind: "global" },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    });
    addExportPart({
      exportId: "exp-cli-1",
      partNumber: 1,
      filename: "exp-cli-1-part1.zip",
      sha256: "abc123",
      bytes: 128,
      serveToken: "stored-token", // secret-scan-ok: test fixture
    });
    markExportReady("exp-cli-1", 1, 128, Date.now() + 3600_000);
    const cliClient: Client = {
      connect: { scopes: ALL_SCOPES },
      internal: { localHostOperator: true },
    };
    const cliStatus = await call("backup.export.status", { exportId: "exp-cli-1" }, cliClient);
    expect(cliStatus.ok).toBe(true);
    expect(cliStatus.payload).toMatchObject({
      manifestUrl: null,
      parts: [expect.objectContaining({ downloadUrl: null, serveToken: "" })],
    });
    const cliHostStart = await call("backup.export.hostStart", { for: "invalid" }, cliClient);
    expect(cliHostStart.ok).toBe(false);
    expect(cliHostStart.error?.code).toBe("invalid_for");
    const cliMoveIssue = await call("backup.move.issueToVault", { exportId: "exp-missing" }, cliClient);
    expect(cliMoveIssue.ok).toBe(false);
    expect(cliMoveIssue.error?.code).toBe("not_found");

    // Agent tools (`backup_status`, `import_cancel`) call internal backup functions directly.
    const statusOutput = extractToolJson<BackupStatusToolOutput>(
      await createBackupStatusTool().execute("call-status", { importId }),
    );
    expect(statusOutput.imports.map((entry) => entry.importId)).toContain(importId);
    expect(statusOutput.audit.some((row) => row.targetId === importId)).toBe(true);

    const cancelOutput = extractToolJson<{ status?: string; importId?: string }>(
      await createImportCancelTool({
        agentId: "main",
        sessionKey: "agent:main:main",
        senderIsOwner: true,
        platformVersion: "test",
      }).execute("call-cancel", { importId }),
    );
    expect(cancelOutput).toMatchObject({ status: "cancelled", importId });
    expect(getImport(importId)?.status).toBe("cancelled");
  });
});
