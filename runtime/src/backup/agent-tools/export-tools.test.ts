// Tests for step 4 of agent-backup-move (`05-export.md`, D-1207):
// - Call-time owner + inside-turn gate (hosted-chat, remote, passed-on, channel-stranger,
//   harness-session, sandboxed agent, missing turn/owner all refused)
// - Vault minting with the Vault's own generator into operator-owned items with zero agent/harness grants
// - Deterministic secret sentinel absent from tool results, errors, logs, backup audit, vault audit,
//   Vault metadata, backup_status and move store
// - No rolling window for agent exports (`wont_fit` refusal when whole set does not fit)
// - `for: "file"` direct disk copy (no serve links, mode 0600, rejects traversal, symlinks,
//   protected_path, existing `export-<id>-*` conflicts, disk full)
// - Re-minting a move code for an already-ready export (after restart or 1 h expiry)
// - `backup_export_discard` revokes move code and drops prepared set

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import * as vaultGenerate from "../../vault/generate.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultAccessDeniedError, VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import { VERSION } from "../../version.js";
import { listAudit } from "../audit.js";
import type { ManifestSummaryV7 } from "../full-contracts.js";
import { installBackupJobNoticeDeliver, resetBackupJobNoticeCacheForTests } from "../job-notice.js";
import {
  beginPreparedSet,
  finishPreparedSet,
  planPreparedSet,
  preparedSetDir,
  registerFinalizedPart,
} from "../prepared-set.js";
import { createExport, getExport, markExportReady, type ExportRecord } from "../registry.js";
import { buildBackupStatusOutput, readBackupStatusSnapshot } from "../status-tool.js";
import { EXPORT_FILE_MODE, ExportFileWriteError, writeExportToWorkspaceFolder } from "./export-file-writer.js";
import {
  discardAgentExport,
  startAgentExport,
  waitForAgentExportDelivery,
  type AgentExportRunDeps,
} from "./export-run.js";
import { createBackupExportDiscardTool, createBackupExportTool, type ExportToolContext } from "./export-tools.js";
import { exportTurnRefusal } from "./export-turn-gate.js";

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

const PASSPHRASE_SENTINEL = "CANARY_UNLOCK_PASS_STEP4_99887766"; // secret-scan-ok: deterministic test canary
const MOVE_CODE_SENTINEL = "player-one-move-1.CANARY_MOVE_CODE_STEP4_11223344"; // secret-scan-ok: deterministic test canary

function ownerTurnCtx(overrides: Partial<ExportToolContext> = {}): ExportToolContext {
  return {
    agentId: "main",
    sessionKey: "agent:main:main",
    senderIsOwner: true,
    operatorDeviceTurn: {
      sessionKey: "agent:main:main",
      agentId: "main",
      origin: { origin: "operator", passedOn: false },
    },
    platformVersion: "test-sha",
    vault: {
      agentId: "main",
      sessionKey: "agent:main:main",
      projectId: "proj-1",
      senderIsOwner: true,
    },
    turnGateDeps: {
      hasLocalPrincipal: () => true,
      resolveHarnessId: () => undefined,
      resolveDeviceDenial: () => undefined,
    },
    ...overrides,
  };
}

async function seedReadyExport(
  exportId: string,
  includeSecrets: boolean,
  encrypted: boolean = includeSecrets,
  /** The build the set was packed on; null records none. */
  packedOn: string | null = VERSION,
): Promise<ExportRecord> {
  const rec = createExport({
    id: exportId,
    createdBy: "agent:main",
    selection: { agents: "all" },
    scope: { kind: "instance" },
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets }, // secret-scan-ok: boolean flag
    startedBySessionKey: "agent:main:main",
  });
  beginPreparedSet({
    exportId,
    mode: "wholeSet",
    encrypted,
    ttlMs: 24 * 60 * 60 * 1000,
    summary: packedOn === null ? null : ({ sourceRuntimeVersion: packedOn } as ManifestSummaryV7),
  });
  const dir = preparedSetDir(exportId);
  mkdirSync(dir, { recursive: true });
  const filename = `export-${exportId}-part-001.zip${encrypted ? ".age" : ""}`;
  const partPath = path.join(dir, filename);
  writeFileSync(partPath, Buffer.from("encrypted-part-payload-bytes"));
  await registerFinalizedPart(exportId, {
    partNumber: 1,
    path: partPath,
    filename,
    bytes: 28,
    sha256: "a".repeat(64),
  });
  await finishPreparedSet({
    exportId,
    manifest: { exportId, parts: [{ partNumber: 1, filename }] },
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  });
  markExportReady(exportId, 1, 28, Date.now() + 24 * 60 * 60 * 1000);
  return getExport(exportId) ?? rec;
}

describe("step 4 agent backup export", () => {
  let root: string;
  let workspaceRoot: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;

  beforeEach(async () => {
    logged.length = 0;
    root = mkdtempSync(path.join(tmpdir(), "agent-export-test-"));
    workspaceRoot = path.join(root, "workspace");
    mkdirSync(workspaceRoot, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
    mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(path.join(root, "state", "orchestration.db"));

    const keyProvider = new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 7) },
      protection: "memory",
    });
    vaultStore = new VaultStore({ dbPath: path.join(root, "vault.db"), keyProvider });
    vaultService = new VaultService({ store: vaultStore });
    await vaultService.initialize();
  });

  afterEach(() => {
    installBackupJobNoticeDeliver(undefined);
    resetBackupJobNoticeCacheForTests();
    vi.restoreAllMocks();
    vaultStore.close();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses hosted-chat, remote, passed-on, channel-stranger, harness-session, sandboxed and non-owner turns", async () => {
    const cases: Array<{ label: string; ctx: ExportToolContext }> = [
      {
        label: "hosted-chat",
        ctx: ownerTurnCtx({
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => "hosted-chat",
          },
        }),
      },
      {
        label: "passed-on",
        ctx: ownerTurnCtx({
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => "passed-on",
          },
        }),
      },
      {
        label: "channel-stranger",
        ctx: ownerTurnCtx({
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => "channel-stranger",
          },
        }),
      },
      {
        label: "harness-session via denial",
        ctx: ownerTurnCtx({
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => "harness-session",
          },
        }),
      },
      {
        label: "harness agentId",
        ctx: ownerTurnCtx({
          agentId: "claude",
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => "claude",
            resolveDeviceDenial: () => undefined,
          },
        }),
      },
      {
        label: "sandboxed agent",
        ctx: ownerTurnCtx({
          turnGateDeps: {
            hasLocalPrincipal: () => false,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => undefined,
          },
        }),
      },
      {
        label: "non-owner sender",
        ctx: ownerTurnCtx({ senderIsOwner: false }),
      },
      {
        label: "missing turn",
        ctx: ownerTurnCtx({ sessionKey: undefined, operatorDeviceTurn: undefined }),
      },
    ];

    for (const { label, ctx } of cases) {
      expect(exportTurnRefusal(ctx, ctx.turnGateDeps), label).not.toBeNull();
      const exportTool = createBackupExportTool(ctx);
      const res = await exportTool.execute("tc-1", { scope: "full", includeSecrets: true, for: "move" });
      expect(JSON.stringify(res), `backup_export ${label}`).toContain("error");
      const discardTool = createBackupExportDiscardTool(ctx);
      const dres = await discardTool.execute("tc-2", { id: "any-id" });
      expect(JSON.stringify(dres), `backup_export_discard ${label}`).toContain("error");
    }

    // Real resolveOperatorDeviceDenial with remote origin and ACP harness session also fails closed.
    const realRemote = exportTurnRefusal(
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        senderIsOwner: true,
        operatorDeviceTurn: {
          sessionKey: "agent:main:main",
          agentId: "main",
          origin: { origin: "remote", passedOn: false },
        },
      },
      { hasLocalPrincipal: () => true, resolveHarnessId: () => undefined },
    );
    expect(realRemote?.code).toBe("operator_only");
    const realHarness = exportTurnRefusal(
      {
        agentId: "main",
        sessionKey: "agent:main:acp:session-1",
        senderIsOwner: true,
        operatorDeviceTurn: {
          sessionKey: "agent:main:acp:session-1",
          agentId: "main",
          origin: { origin: "operator", passedOn: false },
        },
      },
      { hasLocalPrincipal: () => true, resolveHarnessId: () => undefined },
    );
    expect(realHarness?.code).toBe("operator_only");
  });

  it("refuses secrets export when Vault is unavailable with no fallback", async () => {
    const deps: AgentExportRunDeps = {
      vault: {
        getVault: async () => {
          throw new Error("vault_locked");
        },
        resolveInstanceName: async () => "host.example.com",
      },
      moveSource: () => ({
        availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
        issueForActor: vi.fn(),
        revoke: vi.fn(),
      }),
    };
    const outcome = await startAgentExport(
      {
        scope: "full",
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
      },
      deps,
    );
    expect(outcome).toMatchObject({ ok: false, code: "vault_unavailable" });
  });

  it("mints unlock and move codes into operator-only Vault items, passes startedBySessionKey and allowRollingWindow=false, and leaks zero secrets", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_SENTINEL);
    const issueForActor = vi.fn(async ({ exportId }: { exportId: string; actor: string }) => ({
      exportId,
      code: MOVE_CODE_SENTINEL,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }));
    const startBackupFn = vi.fn(async (params) => {
      expect(params.allowRollingWindow).toBe(false);
      expect(params.startedBySessionKey).toBe("agent:main:main");
      expect(params.passphrase).toBe(PASSPHRASE_SENTINEL);
      const ready = await seedReadyExport("exp1234567890abcdef12", true);
      queueMicrotask(() => params.onComplete?.(ready));
      return { exportId: ready.id, mode: null };
    });

    const deps: AgentExportRunDeps = {
      vault: {
        getVault: async () => vaultService,
        resolveInstanceName: async () => "host.example.com",
        resolveSessionProjectId: () => "proj-1",
        now: () => Date.UTC(2026, 11, 8, 10, 0, 0),
      },
      moveSource: () => ({
        availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
        issueForActor,
        revoke: vi.fn(),
      }),
      startBackupFn,
    };

    const outcome = await startAgentExport(
      {
        scope: "full",
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        vault: { agentId: "main", sessionKey: "agent:main:main", projectId: "proj-1" },
      },
      deps,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.mode).toBe("wholeSet");
    expect(outcome.unlockCode?.title).toBe("host.example.com backup unlock code (2026-12-08 10:00)");
    expect(outcome.unlockCode?.vaultRef).toMatch(/^vault:\{.+\}$/u);

    // Wait for async post-export move code mint.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await waitForAgentExportDelivery(outcome.exportId);
    expect(issueForActor).toHaveBeenCalledWith({ exportId: outcome.exportId, actor: "agent:main" });

    const rec = getExport(outcome.exportId);
    expect(rec?.startedBySessionKey).toBe("agent:main:main");
    expect(rec?.agentDelivery?.state).toBe("ready");
    expect(rec?.agentDelivery?.moveCodeTitle).toBe("host.example.com move code (2026-12-08 10:00)");
    expect(rec?.agentDelivery?.moveCodeRef).toMatch(/^vault:\{.+\}$/u);

    // Calling agent and harness CANNOT read or use either minted Vault item.
    const unlockId = outcome.unlockCode!.vaultRef.slice("vault:{".length, -1);
    const moveId = rec!.agentDelivery!.moveCodeRef!.slice("vault:{".length, -1);
    const agentVaultCtx = {
      principalType: "agent" as const,
      principalId: "main",
      agentId: "main",
      projectId: "proj-1",
      mainAgent: true,
      consumer: "agent-tool",
      purpose: "test read denied",
    };
    const harnessVaultCtx = {
      principalType: "harness" as const,
      principalId: "claude",
      projectId: "proj-1",
      consumer: "harness-tool",
      purpose: "test read denied",
    };
    for (const itemId of [unlockId, moveId]) {
      expect(vaultStore.listGrants(itemId)).toEqual([]);
      await expect(vaultService.resolveForBackupUnlock(agentVaultCtx, itemId)).rejects.toBeInstanceOf(
        VaultAccessDeniedError,
      );
      await expect(vaultService.resolveForBackupMoveCode(agentVaultCtx, itemId)).rejects.toBeInstanceOf(
        VaultAccessDeniedError,
      );
      await expect(vaultService.resolveForBackupMoveCode(harnessVaultCtx, itemId)).rejects.toBeInstanceOf(
        VaultAccessDeniedError,
      );
    }

    // backup_status carries non-secret delivery metadata and zero serve links or secret values.
    const snapshot = await readBackupStatusSnapshot({ limit: 5, auditLimit: 20 });
    const statusOut = buildBackupStatusOutput(snapshot);
    const statusEntry = statusOut.backups.find((b) => b.exportId === outcome.exportId);
    expect(statusEntry?.delivery?.moveCodeRef).toBe(rec?.agentDelivery?.moveCodeRef);
    expect(statusEntry?.delivery?.unlockCodeRef).toBe(outcome.unlockCode?.vaultRef);

    // Grep BOTH secret sentinels AND serve links out of every observable surface!
    const everySurface = JSON.stringify({
      outcome,
      record: rec,
      statusOut,
      backupAudit: listAudit(100),
      vaultAudit: vaultStore.listAudit(100),
      logged,
    });
    expect(everySurface).not.toContain(PASSPHRASE_SENTINEL);
    expect(everySurface).not.toContain(MOVE_CODE_SENTINEL);
    expect(everySurface).not.toContain("/__files__/");
    expect(everySurface).not.toContain("serveToken");
  });

  it("refuses rollingWindow fallback when allowRollingWindow is false", async () => {
    // 3 GiB archive on a filesystem with 2.5 GiB free fits a 2-part rolling window
    // (2 x 128 MiB = 256 MiB plus storage headroom) but NOT the 3 GiB whole set.
    const fakeStatfs = async () => ({
      totalBytes: 10 * 1024 * 1024 * 1024,
      freeBytes: 2_500 * 1024 * 1024,
    });
    const rollingAllowed = await planPreparedSet({
      archiveBytes: 3 * 1024 * 1024 * 1024,
      partBytes: 128 * 1024 * 1024,
      statfs: fakeStatfs,
      allowRollingWindow: true,
    });
    expect(rollingAllowed.ok).toBe(true);
    if (rollingAllowed.ok) {
      expect(rollingAllowed.mode).toBe("rollingWindow");
      rollingAllowed.reservation.release();
    }

    const wholeOnly = await planPreparedSet({
      archiveBytes: 3 * 1024 * 1024 * 1024,
      partBytes: 128 * 1024 * 1024,
      statfs: fakeStatfs,
      allowRollingWindow: false,
    });
    expect(wholeOnly).toMatchObject({ ok: false, reason: "wont_fit" });
  });

  it("re-mints a fresh move code for an already-ready export without re-packing (restart / 1h expiry recovery)", async () => {
    const ready = await seedReadyExport("expready1234567890abcd", true);
    const issueForActor = vi.fn(async ({ exportId }: { exportId: string }) => ({
      exportId,
      code: MOVE_CODE_SENTINEL,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }));
    const outcome = await startAgentExport(
      {
        exportId: ready.id,
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        vault: { agentId: "main", sessionKey: "agent:main:main", projectId: "proj-1" },
      },
      {
        vault: {
          getVault: async () => vaultService,
          resolveInstanceName: async () => "host.example.com",
          resolveSessionProjectId: () => "proj-1",
        },
        moveSource: () => ({
          availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
          issueForActor,
          revoke: vi.fn(),
        }),
      },
    );
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.delivery).toBe("ready");
      expect(outcome.moveCode?.vaultRef).toMatch(/^vault:\{.+\}$/u);
      expect(JSON.stringify(outcome)).not.toContain(MOVE_CODE_SENTINEL);
    }
    expect(issueForActor).toHaveBeenCalledTimes(1);
  });

  it("for:file copies directly from disk at mode 0600, and blocks traversal, symlinks, protected paths and existing export files", async () => {
    const ready = await seedReadyExport("expfile1234567890abcde", true);
    const fileWriterDeps = {
      resolveWorkspaceRoot: async (id: string) => (id === "ws-1" ? workspaceRoot : null),
      assertNotProtected: async (absPath: string) => {
        if (absPath.includes("jobs/backups")) {
          throw new Error("protected_path: jobs/backups");
        }
      },
    };

    // Happy path: creates nested folder, copies part + manifest at mode 0600.
    const written = await writeExportToWorkspaceFolder(
      { exportId: ready.id, workspaceId: "ws-1", folder: "exports/dec8" },
      fileWriterDeps,
    );
    expect(written.files.length).toBeGreaterThanOrEqual(2);
    for (const rel of written.files) {
      const full = path.join(workspaceRoot, rel);
      expect(existsSync(full)).toBe(true);
      expect(lstatSync(full).mode & 0o777).toBe(EXPORT_FILE_MODE);
    }

    // Re-writing into the same folder refuses and names the conflicting `export-<id>-*` file.
    await expect(
      writeExportToWorkspaceFolder({ exportId: ready.id, workspaceId: "ws-1", folder: "exports/dec8" }, fileWriterDeps),
    ).rejects.toThrow(new RegExp(`export-${ready.id}-`, "u"));

    // Traversal and absolute paths refused.
    for (const bad of ["../escape", "/etc", "a/../../escape"]) {
      await expect(
        writeExportToWorkspaceFolder({ exportId: ready.id, workspaceId: "ws-1", folder: bad }, fileWriterDeps),
      ).rejects.toBeInstanceOf(ExportFileWriteError);
    }

    // Symlinked folder refused.
    const outside = path.join(root, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(workspaceRoot, "link-out"));
    await expect(
      writeExportToWorkspaceFolder({ exportId: ready.id, workspaceId: "ws-1", folder: "link-out" }, fileWriterDeps),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    await expect(
      writeExportToWorkspaceFolder({ exportId: ready.id, workspaceId: "ws-1", folder: "link-out/sub" }, fileWriterDeps),
    ).rejects.toMatchObject({ code: "unsafe_path" });

    // Protected path refused (both injected guard and real createAgentProtectedPathPolicy against <stateDir>/jobs/backups).
    await expect(
      writeExportToWorkspaceFolder({ exportId: ready.id, workspaceId: "ws-1", folder: "jobs/backups" }, fileWriterDeps),
    ).rejects.toMatchObject({ code: "protected_path" });
    const realBackupsRoot = path.join(process.env.PLAYER_ONE_STATE_DIR!, "jobs");
    mkdirSync(path.join(realBackupsRoot, "backups"), { recursive: true });
    await expect(
      writeExportToWorkspaceFolder(
        { exportId: ready.id, workspaceId: "ws-state", folder: "backups" },
        { resolveWorkspaceRoot: async () => realBackupsRoot },
      ),
    ).rejects.toMatchObject({ code: "protected_path" });

    // Clean up chmod so tmp rmSync succeeds.
    chmodSync(path.join(workspaceRoot, "exports/dec8"), 0o700);
  });

  it("backup_export_discard revokes move code, deletes parts and row, audits actor, and returns not_found for unknown id", async () => {
    const ready = await seedReadyExport("expdisc1234567890abcde", false);
    const revoke = vi.fn(async () => undefined);
    const deps: AgentExportRunDeps = {
      moveSource: () => ({
        availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
        issueForActor: vi.fn(),
        revoke,
      }),
    };
    const res = await discardAgentExport({ id: ready.id, actor: "agent:main" }, deps);
    expect(res).toEqual({ ok: true, exportId: ready.id, status: "discarded", moveRevoked: true });
    expect(revoke).toHaveBeenCalledWith(ready.id, "agent:main");
    expect(getExport(ready.id)).toBeNull();
    expect(existsSync(preparedSetDir(ready.id))).toBe(false);
    expect(
      listAudit(20).some(
        (row) => row.action === "export.delete" && row.targetId === ready.id && row.actor === "agent:main",
      ),
    ).toBe(true);

    // Discarding an export whose end notice has not been sent delivers a discarded backup-job notice to startedBySessionKey.
    const notices: Array<{ sessionKey: string; text: string }> = [];
    resetBackupJobNoticeCacheForTests();
    installBackupJobNoticeDeliver(async (params) => {
      notices.push({
        sessionKey: params.sessionKey,
        text: params.input.kind === "system" ? params.input.text : "",
      });
      return { deliveryId: `del-${notices.length}`, status: "queued" };
    });
    const building = createExport({
      id: "expdiscnotice123456789",
      createdBy: "agent:main",
      selection: { agents: "all" },
      scope: { kind: "instance" },
      flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false }, // secret-scan-ok: boolean flag
      startedBySessionKey: "agent:main:main",
    });
    const discNoticeRes = await discardAgentExport({ id: building.id, actor: "agent:main" }, deps);
    expect(discNoticeRes).toEqual({ ok: true, exportId: building.id, status: "discarded", moveRevoked: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(notices).toHaveLength(1);
    expect(notices[0].sessionKey).toBe("agent:main:main");
    expect(notices[0].text).toContain(building.id);
    expect(notices[0].text).toContain("discarded");

    const missing = await discardAgentExport({ id: "does-not-exist", actor: "agent:main" }, deps);
    expect(missing).toMatchObject({ ok: false, code: "not_found" });
  });

  it("allows a real operator turn with no injected turnGateDeps and refuses remote or missing origin", async () => {
    const ready = await seedReadyExport("exprealturn1234567890a", false);
    const realOperatorCtx: ExportToolContext = {
      agentId: "main",
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
      platformVersion: "test-sha",
    };

    // Real exportTurnRefusal with NO turnGateDeps injected passes on a real operator turn...
    expect(exportTurnRefusal(realOperatorCtx)).toBeNull();
    // ...and refuses remote origin and missing origin with no injected deps.
    expect(
      exportTurnRefusal({
        ...realOperatorCtx,
        operatorDeviceTurn: {
          sessionKey: "agent:main:main",
          agentId: "main",
          origin: { origin: "remote", passedOn: false },
        },
      }),
    ).not.toBeNull();
    expect(
      exportTurnRefusal({
        ...realOperatorCtx,
        operatorDeviceTurn: { sessionKey: "agent:main:main", agentId: "main" },
      }),
    ).not.toBeNull();

    // Calling the real tool with NO turnGateDeps executes through the real gate.
    const discardTool = createBackupExportDiscardTool(realOperatorCtx);
    const res = await discardTool.execute("tc-real-ok", { id: ready.id });
    expect(res.details).toMatchObject({ exportId: ready.id, status: "discarded" });
    expect(getExport(ready.id)).toBeNull();
  });

  it("for:file without secrets still mints a Vault unlock code and writes encrypted .age parts; refuses unencrypted exportId and inaccessible workspaces", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_SENTINEL);
    const startBackupFn = vi.fn(async (params) => {
      // Even when includeSecrets is false, agent for:"file" ALWAYS encrypts with a minted Vault passphrase.
      expect(params.flags.includeSecrets).toBe(false);
      expect(params.passphrase).toBe(PASSPHRASE_SENTINEL);
      expect(params.allowRollingWindow).toBe(false);
      const ready = await seedReadyExport("expfilenosec1234567890", false, true);
      queueMicrotask(() => params.onComplete?.(ready));
      return { exportId: ready.id, mode: null };
    });

    const fileWriterDeps = {
      resolveWorkspaceRoot: async (id: string) => (id === "ws-1" ? workspaceRoot : null),
      assertNotProtected: async () => undefined,
    };

    const outcome = await startAgentExport(
      {
        scope: "full",
        includeSecrets: false,
        for: "file",
        workspaceId: "ws-1",
        folder: "exports/no-secrets",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        vault: { agentId: "main", sessionKey: "agent:main:main", projectId: "proj-1" },
      },
      {
        vault: {
          getVault: async () => vaultService,
          resolveInstanceName: async () => "host.example.com",
          resolveSessionProjectId: () => "proj-1",
          now: () => Date.UTC(2026, 11, 8, 10, 0, 0),
        },
        fileWriter: fileWriterDeps,
        startBackupFn,
      },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.includesSecrets).toBe(false);
    expect(outcome.encrypted).toBe(true);
    expect(outcome.unlockCode?.vaultRef).toMatch(/^vault:\{.+\}$/u);
    expect(outcome.unlockCode?.title).toBe("host.example.com backup unlock code (2026-12-08 10:00)");
    expect(JSON.stringify(outcome)).not.toContain(PASSPHRASE_SENTINEL);

    await new Promise((resolve) => setTimeout(resolve, 20));
    await waitForAgentExportDelivery(outcome.exportId);

    const rec = getExport(outcome.exportId);
    expect(rec?.agentDelivery?.state).toBe("ready");
    const writtenFiles = rec?.agentDelivery?.writtenFiles ?? [];
    expect(writtenFiles.some((f) => f.endsWith(".zip.age"))).toBe(true);
    expect(writtenFiles.some((f) => f.endsWith(".zip"))).toBe(false);

    // exportId of an unencrypted ready export with for:"file" is refused with encrypted_required.
    const plain = await seedReadyExport("expplain1234567890abcd", false, false);
    const refusedPlain = await startAgentExport(
      {
        exportId: plain.id,
        includeSecrets: false,
        for: "file",
        workspaceId: "ws-1",
        folder: "exports/plain-attempt",
        actor: "agent:main",
        sessionKey: "agent:main:main",
      },
      { fileWriter: fileWriterDeps },
    );
    expect(refusedPlain).toMatchObject({ ok: false, code: "encrypted_required" });
    expect(existsSync(path.join(workspaceRoot, "exports/plain-attempt"))).toBe(false);

    // Real workspace write-access check (no resolveWorkspaceRoot override): refuses another agent's workspace.
    const otherWsDir = path.join(root, "other-agent-ws");
    mkdirSync(otherWsDir, { recursive: true });
    const nowIso = new Date().toISOString();
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces
           (id, slug, name, description, localPath, isDefault, isManual, agentId, kind, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, 'agent', ?, ?)`,
      )
      .run("ws-other-agent", "other-agent", "Other Agent", "", otherWsDir, "other-agent", nowIso, nowIso);

    const refusedInaccessible = await startAgentExport({
      scope: "full",
      includeSecrets: false,
      for: "file",
      workspaceId: "ws-other-agent",
      folder: "exports/denied",
      actor: "agent:main",
      sessionKey: "agent:main:main",
      workspaceCaller: { agentId: "main", sessionKey: "agent:main:main", sandboxed: false },
    });
    expect(refusedInaccessible).toMatchObject({ ok: false, code: "workspace_inaccessible" });
    expect(existsSync(path.join(otherWsDir, "exports/denied"))).toBe(false);
  });

  it("does not reuse a ready export packed on another build, or one with no recorded build", async () => {
    const issueForActor = vi.fn(async ({ exportId }: { exportId: string }) => ({
      exportId,
      code: MOVE_CODE_SENTINEL,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }));
    const reuse = (exportId: string) =>
      startAgentExport(
        { exportId, includeSecrets: true, for: "move", actor: "agent:main", sessionKey: "agent:main:main" },
        {
          moveSource: () => ({
            availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
            issueForActor,
            revoke: vi.fn(),
          }),
        },
      );
    const older = await seedReadyExport("expolderbuild1234567890", true, true, "0.0.0-a2a.b42ba742a");
    const unrecorded = await seedReadyExport("expnobuild1234567890a", true, true, null);
    for (const rec of [older, unrecorded]) {
      const outcome = await reuse(rec.id);
      expect(outcome).toMatchObject({ ok: false, code: "built_on_other_version" });
      expect(outcome.ok ? "" : outcome.message).toContain("fresh export");
    }
    expect(issueForActor).not.toHaveBeenCalled();
  });
});
