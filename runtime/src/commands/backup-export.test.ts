// Tests for the host CLI backup export commands (`1p backup export | export status | move-code`)
// and their Vault-only gateway RPCs (`backup.export.hostStart`, `backup.move.issueToVault`).
//
// Proves:
// - `backup.export.hostStart` and `backup.move.issueToVault` refuse every non-localHostOperator
//   connection (browser, remote, token-only, app, non-admin).
// - `backup.export.start` and `backup.move.issue` still enforce reauth untouched.
// - `backup.export.status` omits serve links/tokens on `localHostOperator` connections.
// - `hostStart` with `for: "file"` and `includeSecrets: false` still encrypts parts (`.zip.age`)
//   with an operator-owned Vault passphrase (option (i)), and returns zero serve links/tokens.
// - Vault unavailable refuses with `vault_unavailable` (no fallback to plaintext or raw code files).
// - `--out` directory guard enforces 0700 owner-only perms, rejects symlinks, protected paths and
//   existing files (`O_EXCL`), and creates part files with mode 0600.
// - CLI stdout, stderr, `--json` and error output never carry any passphrase, move code or `/__files__/` link.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXPORT_FILE_MODE,
  EXPORT_OUT_DIR_MODE,
  validateAndPinHostOutDir,
  writeExportToHostOutDir,
} from "../backup/agent-tools/export-file-writer.js";
import * as exportRun from "../backup/agent-tools/export-run.js";
import {
  hostIssueMoveCodeToVault,
  hostStartExport,
  waitForAgentExportDelivery,
} from "../backup/agent-tools/export-run.js";
import type { ManifestSummaryV7 } from "../backup/full-contracts.js";
import { registerBackupGatewayMethods, type GatewayApi } from "../backup/gateway.js";
import { beginPreparedSet, finishPreparedSet, preparedSetDir, registerFinalizedPart } from "../backup/prepared-set.js";
import {
  NO_SIGN_IN_REVEAL_MESSAGE,
  SIGN_IN_REQUIRED_REVEAL_MESSAGE,
  verifySignedInAdminBrowser,
  type BrowserRevealClient,
} from "../backup/reauth.js";
import { createExport, getExport, markExportReady } from "../backup/registry.js";
import { resetRevealRefusalAuditLimiterForTests, REVEAL_REFUSAL_AUDIT_WINDOW_MS } from "../backup/reveal-audit.js";
import type { PlayerOneConfig } from "../config/config.js";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import type { RuntimeEnv } from "../runtime.js";
import * as vaultGenerate from "../vault/generate.js";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import * as vaultRuntime from "../vault/runtime.js";
import { VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import { VERSION } from "../version.js";
import { backupExportCommand, backupExportStatusCommand, backupMoveCodeCommand } from "./backup-export.js";

const PASSPHRASE_SENTINEL = "CLI_CANARY_PASSPHRASE_7766554433"; // secret-scan-ok: deterministic test canary
const MOVE_CODE_SENTINEL = "player-one-move-1.CLI_CANARY_MOVECODE_99887766"; // secret-scan-ok: deterministic test canary

function makeRuntimeCapture(): { runtime: RuntimeEnv; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const runtime = {
    log: (...args: unknown[]) => stdout.push(args.map(String).join(" ")),
    error: (...args: unknown[]) => stderr.push(args.map(String).join(" ")),
    exit: (code: number) => {
      throw new Error(`exit:${code}`);
    },
  } as unknown as RuntimeEnv;
  return { runtime, stdout, stderr };
}

async function seedReadyEncryptedExport(exportId: string, packedOn: string | null = VERSION): Promise<void> {
  createExport({
    id: exportId,
    createdBy: "client:cli",
    selection: { agents: "all" },
    scope: { kind: "instance" },
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false }, // secret-scan-ok: boolean flag
  });
  beginPreparedSet({
    exportId,
    mode: "wholeSet",
    encrypted: true,
    ttlMs: 24 * 60 * 60 * 1000,
    summary: packedOn === null ? null : ({ sourceRuntimeVersion: packedOn } as ManifestSummaryV7),
  });
  const dir = preparedSetDir(exportId);
  mkdirSync(dir, { recursive: true });
  const filename = `export-${exportId}-part-001.zip.age`;
  const partPath = path.join(dir, filename);
  writeFileSync(partPath, Buffer.from("age-encrypted-bytes-for-host-out"));
  await registerFinalizedPart(exportId, {
    partNumber: 1,
    path: partPath,
    filename,
    bytes: 32,
    sha256: "b".repeat(64),
  });
  await finishPreparedSet({
    exportId,
    manifest: { exportId, parts: [{ partNumber: 1, filename }] },
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  });
  markExportReady(exportId, 1, 32, Date.now() + 24 * 60 * 60 * 1000);
}

describe("host CLI backup export and Vault-only gateway RPCs", () => {
  let root: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;

  beforeEach(async () => {
    resetRevealRefusalAuditLimiterForTests();
    root = mkdtempSync(path.join(tmpdir(), "backup-cli-export-"));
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetRevealRefusalAuditLimiterForTests();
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

  it("refuses backup.export.hostStart and backup.move.issueToVault for non-localHostOperator clients and strips status links for host CLI", async () => {
    const handlers = new Map<string, Parameters<GatewayApi["registerGatewayMethod"]>[1]>();
    registerBackupGatewayMethods(
      {
        registerGatewayMethod: (name, handler) => {
          handlers.set(name, handler);
        },
      },
      { platformVersion: "test-sha" },
    );

    const invoke = async (method: string, params: Record<string, unknown>, client: unknown) => {
      let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } | undefined;
      await handlers.get(method)!({
        params,
        client: client as Parameters<Parameters<GatewayApi["registerGatewayMethod"]>[1]>[0]["client"],
        respond: (ok, payload, error) => {
          result = { ok, payload, error };
        },
      });
      return result!;
    };

    const nonLocalClients = [
      null,
      { connect: { scopes: ["operator.admin"] } },
      { connect: { scopes: ["operator.write"] }, internal: { localHostOperator: true } },
      { connect: { scopes: ["operator.admin"] }, internal: { localHostOperator: false } },
    ];
    for (const client of nonLocalClients) {
      const r1 = await invoke("backup.export.hostStart", { for: "move", includeSecrets: true }, client);
      expect(r1.ok).toBe(false);
      expect(r1.error?.code).toBe("reauth_unavailable");

      const r2 = await invoke("backup.move.issueToVault", { exportId: "exp1" }, client);
      expect(r2.ok).toBe(false);
      expect(r2.error?.code).toBe("reauth_unavailable");
    }

    // Existing browser RPC backup.export.start STILL demands reauth even on a localHostOperator connection.
    const browserStart = await invoke(
      "backup.export.start",
      {
        scope: { kind: "instance" },
        flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: true },
      },
      { connect: { scopes: ["operator.admin"] }, internal: { localHostOperator: true } },
    );
    expect(browserStart.ok).toBe(false);
    expect(browserStart.error?.code).toBe("reauth_required");

    // backup.export.status omits serve tokens and download URLs for localHostOperator connections.
    await seedReadyEncryptedExport("expstatus1234567890abc");
    const statusForHost = await invoke(
      "backup.export.status",
      { exportId: "expstatus1234567890abc" },
      { connect: { scopes: ["operator.admin"] }, internal: { localHostOperator: true } },
    );
    expect(statusForHost.ok).toBe(true);
    const serialized = JSON.stringify(statusForHost.payload);
    expect(serialized).not.toContain("/__files__/");
    const parts = (statusForHost.payload as { parts: Array<{ serveToken: string; downloadUrl: string | null }> }).parts;
    expect(parts.every((p) => p.serveToken === "" && p.downloadUrl === null)).toBe(true);
  });

  it("hostStart with for:file and includeSecrets:false still encrypts with a minted operator Vault passphrase and returns zero links", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_SENTINEL);
    const outDir = path.join(root, "host-out-dir");
    mkdirSync(outDir, { mode: EXPORT_OUT_DIR_MODE });

    const startBackupFn = vi.fn(async (params) => {
      // Even without includeSecrets, hostStart --for file ALWAYS encrypts with the Vault-minted passphrase!
      expect(params.passphrase).toBe(PASSPHRASE_SENTINEL);
      expect(params.allowRollingWindow).toBe(false);
      await seedReadyEncryptedExport("exphostfile1234567890a");
      const ready = getExport("exphostfile1234567890a")!;
      queueMicrotask(() => params.onComplete?.(ready));
      return { exportId: ready.id, mode: null };
    });

    const outcome = await hostStartExport(
      {
        actor: "client:cli",
        for: "file",
        includeSecrets: false,
        outDir,
      },
      {
        vault: {
          getVault: async () => vaultService,
          resolveInstanceName: async () => "host.example.com",
        },
        fileWriter: {
          assertNotProtected: async () => undefined,
        },
        startBackupFn,
      },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.encrypted).toBe(true);
    expect(outcome.unlockCode?.vaultRef).toMatch(/^vault:\{.+\}$/u);
    expect(JSON.stringify(outcome)).not.toContain(PASSPHRASE_SENTINEL);
    expect(JSON.stringify(outcome)).not.toContain("/__files__/");

    await new Promise((resolve) => setTimeout(resolve, 20));
    await waitForAgentExportDelivery(outcome.exportId);

    const writtenPart = path.join(outDir, `export-${outcome.exportId}-part-001.zip.age`);
    expect(existsSync(writtenPart)).toBe(true);
    expect(lstatSync(writtenPart).mode & 0o777).toBe(EXPORT_FILE_MODE);
  });

  it("hostStart with for:move and includeSecrets:false still encrypts parts (.zip.age), even when read from a second non-CLI admin client", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_SENTINEL);
    const startBackupFn = vi.fn(async (params) => {
      expect(params.passphrase).toBe(PASSPHRASE_SENTINEL);
      expect(params.allowRollingWindow).toBe(false);
      await seedReadyEncryptedExport("exphostmove1234567890a");
      return { exportId: "exphostmove1234567890a", mode: null };
    });

    const outcome = await hostStartExport(
      {
        actor: "client:cli",
        for: "move",
        includeSecrets: false,
      },
      {
        vault: {
          getVault: async () => vaultService,
          resolveInstanceName: async () => "host.example.com",
        },
        moveSource: () => ({
          availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
          issueForActor: vi.fn(),
          revoke: vi.fn(),
        }),
        startBackupFn,
      },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.encrypted).toBe(true);
    expect(outcome.unlockCode?.vaultRef).toMatch(/^vault:\{.+\}$/u);

    // Even a second non-CLI admin connection reading backup.export.status only sees encrypted .zip.age parts.
    const handlers = new Map<string, Parameters<GatewayApi["registerGatewayMethod"]>[1]>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => void handlers.set(name, handler) },
      { platformVersion: "test-sha" },
    );
    let statusResult: { ok: boolean; payload?: unknown } | undefined;
    await handlers.get("backup.export.status")!({
      params: { exportId: outcome.exportId },
      client: { connect: { scopes: ["operator.admin"] } } as never,
      respond: (ok, payload) => {
        statusResult = { ok, payload };
      },
    });
    expect(statusResult?.ok).toBe(true);
    const parts = (statusResult?.payload as { parts?: Array<{ filename: string }> } | undefined)?.parts ?? [];
    expect(parts.length).toBeGreaterThan(0);
    expect(parts.every((part) => part.filename.endsWith(".zip.age"))).toBe(true);
    expect(JSON.stringify(statusResult?.payload)).not.toContain(PASSPHRASE_SENTINEL);
  });

  it("refuses hostStart and hostIssueMoveCodeToVault when Vault is unavailable", async () => {
    const unavailableVault = {
      getVault: async () => {
        throw new Error("vault_missing");
      },
      resolveInstanceName: async () => "host.example.com",
    };
    const r1 = await hostStartExport(
      { actor: "client:cli", for: "move", includeSecrets: true },
      {
        vault: unavailableVault,
        moveSource: () => ({
          availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
          issueForActor: vi.fn(),
          revoke: vi.fn(),
        }),
      },
    );
    expect(r1).toMatchObject({ ok: false, code: "vault_unavailable" });

    await seedReadyEncryptedExport("expmovevault1234567890");
    const r2 = await hostIssueMoveCodeToVault(
      { actor: "client:cli", exportId: "expmovevault1234567890" },
      {
        vault: unavailableVault,
        moveSource: () => ({
          availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
          issueForActor: async () => ({
            exportId: "expmovevault1234567890",
            code: MOVE_CODE_SENTINEL,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          revoke: vi.fn(),
        }),
      },
    );
    expect(r2).toMatchObject({ ok: false, code: "vault_unavailable" });
    expect(JSON.stringify(r2)).not.toContain(MOVE_CODE_SENTINEL);
  });

  it("mints no move code for an export packed on another build, or with none recorded", async () => {
    await seedReadyEncryptedExport("expoldbuild1234567890", "0.0.0-a2a.b42ba742a");
    await seedReadyEncryptedExport("expnobuild12345678901", null);
    const issueForActor = vi.fn();
    for (const exportId of ["expoldbuild1234567890", "expnobuild12345678901"]) {
      const refused = await hostIssueMoveCodeToVault(
        { actor: "client:cli", exportId },
        {
          moveSource: () => ({
            availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
            issueForActor,
            revoke: vi.fn(),
          }),
        },
      );
      expect(refused).toMatchObject({ ok: false, code: "built_on_other_version" });
    }
    expect(issueForActor).not.toHaveBeenCalled();
  });

  it("enforces 0700 dir, no symlinks, O_EXCL existing-file refusal and 0600 file modes on --out", async () => {
    // Group/world-accessible dir refused.
    const looseDir = path.join(root, "loose-dir");
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    await expect(
      validateAndPinHostOutDir(looseDir, { createMissing: false }, { assertNotProtected: async () => undefined }),
    ).rejects.toMatchObject({ code: "unsafe_permissions" });

    // Symlink dir refused.
    const targetDir = path.join(root, "real-0700");
    mkdirSync(targetDir, { mode: 0o700 });
    const linkDir = path.join(root, "link-out-dir");
    symlinkSync(targetDir, linkDir);
    await expect(
      validateAndPinHostOutDir(linkDir, { createMissing: false }, { assertNotProtected: async () => undefined }),
    ).rejects.toMatchObject({ code: "unsafe_path" });

    // Missing dir created with mode 0700, parts written with mode 0600, second write refused (O_EXCL).
    await seedReadyEncryptedExport("expoutmode1234567890ab");
    const freshOut = path.join(root, "fresh-out");
    const written = await writeExportToHostOutDir(
      { exportId: "expoutmode1234567890ab", outDir: freshOut },
      { assertNotProtected: async () => undefined },
    );
    expect(lstatSync(freshOut).mode & 0o777).toBe(EXPORT_OUT_DIR_MODE);
    for (const file of written.files) {
      expect(lstatSync(path.join(freshOut, file)).mode & 0o777).toBe(EXPORT_FILE_MODE);
    }
    await expect(
      writeExportToHostOutDir(
        { exportId: "expoutmode1234567890ab", outDir: freshOut },
        { assertNotProtected: async () => undefined },
      ),
    ).rejects.toMatchObject({ code: "file_exists" });
  });

  it("CLI commands never print secret values or serve links to stdout, stderr, --json or errors", async () => {
    const fakeConfig = {} as PlayerOneConfig;
    const { runtime, stdout, stderr } = makeRuntimeCapture();
    const deps = {
      loadConfig: () => fakeConfig,
      askGateway: vi.fn(async (req: { method: string; params?: unknown }) => {
        if (req.method === "backup.export.hostStart") {
          return {
            exportId: "expcli1",
            status: "building",
            for: "move",
            mode: "wholeSet",
            includesSecrets: true, // secret-scan-ok: boolean flag
            encrypted: true,
            unlockCode: { vaultRef: "vault:{u-1}", title: "host.example.com backup unlock code (2026-12-08)" },
            // Even if a buggy server somehow leaked a link/token field, CLI projection drops it.
            downloadUrl: "/__files__/leaked-token/part-001.zip.age",
          };
        }
        if (req.method === "backup.export.status") {
          return {
            phase: "done",
            mode: "wholeSet",
            partsOffered: 1,
            parts: [
              { partNumber: 1, state: "ready", serveToken: "leaked-tok", downloadUrl: "/__files__/leaked-tok/p1" },
            ],
            export: {
              status: "ready",
              partCount: 1,
              flags: { includeSecrets: true }, // secret-scan-ok: boolean flag
              agentDelivery: {
                target: "move",
                state: "ready",
                unlockCodeRef: "vault:{u-1}",
                unlockCodeTitle: "host.example.com backup unlock code (2026-12-08)",
                moveCodeRef: "vault:{m-1}",
                moveCodeTitle: "host.example.com move code (2026-12-08)",
                moveCodeExpiresAt: "2026-12-08T11:00:00.000Z",
              },
            },
          };
        }
        if (req.method === "backup.move.issueToVault") {
          return {
            exportId: "expcli1",
            moveCode: {
              vaultRef: "vault:{m-2}",
              title: "host.example.com move code (2026-12-08)",
              expiresAt: "2026-12-08T11:30:00.000Z",
            },
          };
        }
        throw new Error(`unexpected method ${req.method}`);
      }),
      pollIntervalMs: 5,
    };

    await backupExportCommand(runtime, { secrets: true, for: "move", wait: true }, deps);
    await backupExportCommand(runtime, { secrets: true, for: "move", wait: true, json: true }, deps);
    await backupExportStatusCommand(runtime, { exportId: "expcli1", json: true }, deps);
    await backupMoveCodeCommand(runtime, { exportId: "expcli1", json: true }, deps);

    // Invalid CLI flags refused cleanly.
    await expect(backupExportCommand(runtime, { for: "other" }, deps)).rejects.toThrow(/--for must be/u);
    await expect(backupExportCommand(runtime, { for: "move", out: "/tmp/x" }, deps)).rejects.toThrow(/--out is only/u);
    await expect(backupExportCommand(runtime, { for: "file" }, deps)).rejects.toThrow(/--out <dir> is required/u);

    // Gateway error carrying a move code or file link is scrubbed before throwing.
    await expect(
      backupMoveCodeCommand(
        runtime,
        { exportId: "expcli1" },
        {
          loadConfig: () => fakeConfig,
          askGateway: async () => {
            throw new Error(`failed with ${MOVE_CODE_SENTINEL} and /__files__/secret-tok/file`);
          },
        },
      ),
    ).rejects.toThrow(/__REDACTED__/u);
    try {
      await backupMoveCodeCommand(
        runtime,
        { exportId: "expcli1" },
        {
          loadConfig: () => fakeConfig,
          askGateway: async () => {
            throw new Error(`failed with ${MOVE_CODE_SENTINEL} and /__files__/secret-tok/file`);
          },
        },
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).not.toContain(MOVE_CODE_SENTINEL);
      expect(msg).not.toContain("secret-tok");
    }

    const allOutput = [...stdout, ...stderr].join("\n");
    expect(allOutput).not.toContain(PASSPHRASE_SENTINEL);
    expect(allOutput).not.toContain(MOVE_CODE_SENTINEL);
    expect(allOutput).not.toContain("/__files__/");
    expect(allOutput).not.toContain("leaked-tok");
    expect(allOutput).toContain("host.example.com backup unlock code (2026-12-08)");
    expect(allOutput).toContain("host.example.com move code (2026-12-08)");
  });

  it("backup.move.issueToVault derives the audit actor via actorOf(client, connection), preferring principal id over declared client id", async () => {
    const handlers = new Map<string, Parameters<GatewayApi["registerGatewayMethod"]>[1]>();
    registerBackupGatewayMethods(
      {
        registerGatewayMethod: (name, handler) => {
          handlers.set(name, handler);
        },
      },
      { platformVersion: "test-sha" },
    );
    const spy = vi.spyOn(exportRun, "hostIssueMoveCodeToVault").mockResolvedValue({
      ok: true,
      exportId: "expactor1",
      moveCode: {
        vaultRef: "vault:{m-actor}",
        title: "host.example.com move code (2026-12-08)",
        expiresAt: "2026-12-08T11:30:00.000Z",
      },
    });
    let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } | undefined;
    await handlers.get("backup.move.issueToVault")!({
      params: { exportId: "expactor1" },
      connection: { principal: { id: "user-operator-1" } },
      client: {
        connect: { scopes: ["operator.admin"], client: { id: "spoofed-cli-id" } },
        internal: { localHostOperator: true },
      } as Parameters<Parameters<GatewayApi["registerGatewayMethod"]>[1]>[0]["client"],
      respond: (ok, payload, error) => {
        result = { ok, payload, error };
      },
    });
    expect(result?.ok).toBe(true);
    expect(spy).toHaveBeenCalledWith({ actor: "user-operator-1", exportId: "expactor1" });
  });

  it("backup.export.revealCode allows only a signed-in admin browser device session and refuses all 6 non-browser marks, missing/non-admin sessions, and no-sign-in Arcs", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_SENTINEL);
    vi.spyOn(vaultRuntime, "getVaultService").mockResolvedValue(vaultService);

    // Mint unlock code via hostStart and move code via issueToVault — both land with zero grants and are revealable to the operator browser.
    const outDir = path.join(root, "reveal-host-out");
    mkdirSync(outDir, { mode: EXPORT_OUT_DIR_MODE });
    const started = await hostStartExport(
      { actor: "client:cli", for: "file", includeSecrets: true, outDir },
      {
        vault: { getVault: async () => vaultService, resolveInstanceName: async () => "host.example.com" },
        fileWriter: { assertNotProtected: async () => undefined },
        startBackupFn: async () => {
          await seedReadyEncryptedExport("expreveal1234567890abc");
          return { exportId: "expreveal1234567890abc", mode: null };
        },
      },
    );
    expect(started.ok).toBe(true);
    if (!started.ok || !started.unlockCode) {
      throw new Error("expected hostStart unlockCode");
    }
    const unlockItemId = started.unlockCode.vaultRef.slice("vault:{".length, -1);
    expect(vaultStore.listGrants(unlockItemId)).toEqual([]);

    const issuedMove = await hostIssueMoveCodeToVault(
      { actor: "client:cli", exportId: "expreveal1234567890abc" },
      {
        vault: { getVault: async () => vaultService, resolveInstanceName: async () => "host.example.com" },
        moveSource: () => ({
          availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
          issueForActor: async ({ exportId }) => ({
            exportId,
            code: MOVE_CODE_SENTINEL,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          revoke: vi.fn(),
        }),
      },
    );
    expect(issuedMove.ok).toBe(true);
    if (!issuedMove.ok) {
      throw new Error("expected hostIssueMoveCodeToVault ok");
    }
    const moveItemId = issuedMove.moveCode.vaultRef.slice("vault:{".length, -1);
    expect(vaultStore.listGrants(moveItemId)).toEqual([]);

    const ordinaryItem = await vaultService.createItem(
      {
        principalType: "operator",
        principalId: "admin-1",
        consumer: "test",
        purpose: "ordinary secret",
        operator: true,
      },
      {
        metadata: { kind: "password", title: "Ordinary Password", tags: [], aliases: [] },
        material: Buffer.from("ordinary-pass"),
      },
    );

    const adminUser = { id: "admin-1", username: "admin", role: "admin", isSeedUser: false } as PlayerOneAuthUser;
    const seedUser = { id: "seed-1", username: "owner", role: "member", isSeedUser: true } as PlayerOneAuthUser;
    const memberUser = { id: "member-1", username: "member", role: "member", isSeedUser: false } as PlayerOneAuthUser;
    const fakeAuth = {
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "browser-admin-dev"
          ? adminUser
          : deviceId === "browser-seed-dev"
            ? seedUser
            : deviceId === "browser-member-dev"
              ? memberUser
              : null,
    } as unknown as PlayerOneAuthService;

    const handlers = new Map<string, Parameters<GatewayApi["registerGatewayMethod"]>[1]>();
    registerBackupGatewayMethods(
      {
        registerGatewayMethod: (name, handler) => {
          handlers.set(name, handler);
        },
      },
      { platformVersion: "test-sha" },
    );
    const invokeReveal = async (itemId: string, client: BrowserRevealClient | null) => {
      let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } | undefined;
      await handlers.get("backup.export.revealCode")!({
        params: { itemId },
        client: client as Parameters<Parameters<GatewayApi["registerGatewayMethod"]>[1]>[0]["client"],
        respond: (ok, payload, error) => {
          result = { ok, payload, error };
        },
      });
      return result!;
    };

    try {
      // 1) Arc with no sign-in refuses with exact plain message.
      setProcessPlayerOneAuthServiceForTest(undefined);
      const noAuthRes = await invokeReveal(unlockItemId, {
        connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
      });
      expect(noAuthRes).toEqual({
        ok: false,
        payload: undefined,
        error: { code: "sign_in_required", message: NO_SIGN_IN_REVEAL_MESSAGE },
      });

      setProcessPlayerOneAuthServiceForTest(fakeAuth);

      // 2) Missing operator.admin scope refused.
      const noAdminScope = await invokeReveal(unlockItemId, {
        connect: { scopes: ["operator.read"], device: { id: "browser-admin-dev" } },
      });
      expect(noAdminScope.ok).toBe(false);
      expect(noAdminScope.error?.code).toBe("INVALID_REQUEST");

      // 3) No device on connection (token-only), device with no session, and non-admin user all refused.
      const noDevice = await invokeReveal(unlockItemId, { connect: { scopes: ["operator.admin"] } });
      expect(noDevice.ok).toBe(false);
      expect(noDevice.error).toEqual({ code: "sign_in_required", message: SIGN_IN_REQUIRED_REVEAL_MESSAGE });

      const unknownDevice = await invokeReveal(unlockItemId, {
        connect: { scopes: ["operator.admin"], device: { id: "unpaired-device" } },
      });
      expect(unknownDevice.ok).toBe(false);
      expect(unknownDevice.error).toEqual({ code: "sign_in_required", message: SIGN_IN_REQUIRED_REVEAL_MESSAGE });

      const nonAdmin = await invokeReveal(unlockItemId, {
        connect: { scopes: ["operator.admin"], device: { id: "browser-member-dev" } },
      });
      expect(nonAdmin.ok).toBe(false);
      expect(nonAdmin.error?.code).toBe("browser_operator_required");

      // 4) Each of the 6 internal marks is refused even if paired with an admin device id.
      const markedClients: Array<[string, BrowserRevealClient]> = [
        [
          "localHostOperator (CLI stand-in)",
          {
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { localHostOperator: true },
          },
        ],
        [
          "localRuntimeCapability",
          {
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { localRuntimeCapability: { scope: "host" } },
          },
        ],
        [
          "app",
          {
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { app: { id: "app-1", actsAsOwner: true } },
          },
        ],
        [
          "apiKeyCaller",
          {
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { apiKeyCaller: { keyId: "k-1" } },
          },
        ],
        [
          "platformToken",
          {
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { platformToken: { subject: "admin-1" } },
          },
        ],
        [
          "platformCaller",
          {
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { platformCaller: { actor: "product:x" } },
          },
        ],
      ];
      for (const [label, client] of markedClients) {
        expect(verifySignedInAdminBrowser({ client, service: fakeAuth }).ok, label).toBe(false);
        const res = await invokeReveal(unlockItemId, client);
        expect(res.ok, label).toBe(false);
        expect(res.error?.code, label).toBe("browser_operator_required");
      }

      // 5) Signed-in admin browser session (both admin role and seed user) reveals unlock and move codes — and ONLY `{ value }`.
      const adminBrowser: BrowserRevealClient = {
        connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
      };
      const revealedUnlock = await invokeReveal(unlockItemId, adminBrowser);
      expect(revealedUnlock).toEqual({ ok: true, payload: { value: PASSPHRASE_SENTINEL }, error: undefined });

      const seedBrowser: BrowserRevealClient = {
        connect: { scopes: ["operator.admin"], device: { id: "browser-seed-dev" } },
      };
      const revealedMove = await invokeReveal(moveItemId, seedBrowser);
      expect(revealedMove).toEqual({ ok: true, payload: { value: MOVE_CODE_SENTINEL }, error: undefined });

      // 6) Non-backup Vault item is refused even for a valid signed-in admin browser.
      const refusedOrdinary = await invokeReveal(ordinaryItem.id, adminBrowser);
      expect(refusedOrdinary.ok).toBe(false);
      expect(refusedOrdinary.error?.code).toBe("not_backup_code");
      expect(JSON.stringify(refusedOrdinary)).not.toContain("ordinary-pass");

      // 7) Canary grep: neither secret appears in Vault audit.
      const vaultAuditText = JSON.stringify(vaultStore.listAudit(200));
      expect(vaultAuditText).toContain("backup_code_reveal");
      expect(vaultAuditText).not.toContain(PASSPHRASE_SENTINEL);
      expect(vaultAuditText).not.toContain(MOVE_CODE_SENTINEL);
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
    }
  });

  it("audits every refused backup.export.revealCode kind with exact code, sanitized item id, actor, rate cap, and leaves the allowed path unchanged", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_SENTINEL);
    vi.spyOn(vaultRuntime, "getVaultService").mockResolvedValue(vaultService);
    vi.spyOn(vaultRuntime, "getOpenVaultServiceForMasking").mockReturnValue(vaultService);

    const minted = await vaultService.mintBackupPassphrase(
      {
        principalType: "operator",
        principalId: "admin-1",
        consumer: "test",
        purpose: "seed backup unlock code",
        operator: true,
      },
      { title: "Unlock code (test)", exportId: "expaudit1234567890" },
    );
    minted.material.fill(0);
    const unlockItemId = minted.item.id;

    const adminUser = { id: "admin-1", username: "admin", role: "admin", isSeedUser: false } as PlayerOneAuthUser;
    const memberUser = { id: "member-1", username: "member", role: "member", isSeedUser: false } as PlayerOneAuthUser;
    const fakeAuth = {
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "browser-admin-dev" ? adminUser : deviceId === "browser-member-dev" ? memberUser : null,
    } as unknown as PlayerOneAuthService;

    const handlers = new Map<string, Parameters<GatewayApi["registerGatewayMethod"]>[1]>();
    registerBackupGatewayMethods(
      {
        registerGatewayMethod: (name, handler) => {
          handlers.set(name, handler);
        },
      },
      { platformVersion: "test-sha" },
    );

    const invokeReveal = async (itemId: unknown, client: BrowserRevealClient | null) => {
      let result: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } | undefined;
      await handlers.get("backup.export.revealCode")!({
        params: itemId === undefined ? {} : { itemId },
        client: client as Parameters<Parameters<GatewayApi["registerGatewayMethod"]>[1]>[0]["client"],
        respond: (ok, payload, error) => {
          result = { ok, payload, error };
        },
      });
      return result!;
    };

    const revealRows = () => vaultStore.listAudit(500).filter((row) => row.action === "backup_code_reveal");

    try {
      // 1) No sign-in service -> 1 denied row with sign_in_required & actor no-sign-in.
      setProcessPlayerOneAuthServiceForTest(undefined);
      const noSignIn = await invokeReveal(unlockItemId, {
        connId: "c-no-signin",
        connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
      });
      expect(noSignIn.error).toEqual({ code: "sign_in_required", message: NO_SIGN_IN_REVEAL_MESSAGE });
      expect(revealRows()).toHaveLength(1);
      expect(revealRows()[0]).toMatchObject({
        outcome: "denied",
        detailCode: "sign_in_required",
        itemId: unlockItemId,
        principalType: "integration",
        principalId: "no-sign-in",
        consumer: "backup-code-reveal",
      });

      setProcessPlayerOneAuthServiceForTest(fakeAuth);

      // 2) holdsAdmin missing admin scope -> 1 denied row with INVALID_REQUEST & signed-in actor.
      const missingAdmin = await invokeReveal(unlockItemId, {
        connId: "c-no-scope",
        connect: { scopes: ["operator.read"], device: { id: "browser-admin-dev" } },
      });
      expect(missingAdmin.error?.code).toBe("INVALID_REQUEST");
      expect(revealRows()).toHaveLength(2);
      expect(revealRows()[0]).toMatchObject({
        outcome: "denied",
        detailCode: "INVALID_REQUEST",
        itemId: unlockItemId,
        principalType: "operator",
        principalId: "admin-1",
      });

      // 3) No device (token-only) -> 1 denied row with sign_in_required & token-connection.
      const noDevice = await invokeReveal(unlockItemId, {
        connId: "c-no-device",
        connect: { scopes: ["operator.admin"] },
      });
      expect(noDevice.error).toEqual({ code: "sign_in_required", message: SIGN_IN_REQUIRED_REVEAL_MESSAGE });
      expect(revealRows()).toHaveLength(3);
      expect(revealRows()[0]).toMatchObject({
        outcome: "denied",
        detailCode: "sign_in_required",
        itemId: unlockItemId,
        principalType: "integration",
        principalId: "token-connection",
      });

      // 4) Unpaired device -> 1 denied row with sign_in_required & unsigned-device.
      const unpaired = await invokeReveal(unlockItemId, {
        connId: "c-unpaired",
        connect: { scopes: ["operator.admin"], device: { id: "unpaired-dev" } },
      });
      expect(unpaired.error).toEqual({ code: "sign_in_required", message: SIGN_IN_REQUIRED_REVEAL_MESSAGE });
      expect(revealRows()).toHaveLength(4);
      expect(revealRows()[0]).toMatchObject({
        outcome: "denied",
        detailCode: "sign_in_required",
        itemId: unlockItemId,
        principalType: "integration",
        principalId: "unsigned-device",
      });

      // 5) Signed-in non-admin user -> 1 denied row with browser_operator_required & operator:member-1.
      const nonAdmin = await invokeReveal(unlockItemId, {
        connId: "c-member",
        connect: { scopes: ["operator.admin"], device: { id: "browser-member-dev" } },
      });
      expect(nonAdmin.error?.code).toBe("browser_operator_required");
      expect(revealRows()).toHaveLength(5);
      expect(revealRows()[0]).toMatchObject({
        outcome: "denied",
        detailCode: "browser_operator_required",
        itemId: unlockItemId,
        principalType: "operator",
        principalId: "member-1",
      });

      // 6) Each of the 6 non-browser internal marks -> 1 denied row each with its connection kind.
      const markedCases: Array<[string, BrowserRevealClient]> = [
        [
          "local-host-operator",
          {
            connId: "c-cli",
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { localHostOperator: true },
          },
        ],
        [
          "local-runtime-capability",
          {
            connId: "c-local-cap",
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { localRuntimeCapability: { scope: "host" } },
          },
        ],
        [
          "arc-app",
          {
            connId: "c-app",
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { app: { id: "app-1", actsAsOwner: true } },
          },
        ],
        [
          "api-key",
          {
            connId: "c-apikey",
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { apiKeyCaller: { keyId: "k-1" } },
          },
        ],
        [
          "platform-token",
          {
            connId: "c-ptok",
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { platformToken: { subject: "admin-1" } },
          },
        ],
        [
          "platform-caller",
          {
            connId: "c-pcall",
            connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
            internal: { platformCaller: { actor: "product:x" } },
          },
        ],
      ];
      let expectedCount = 5;
      for (const [expectedPrincipalId, client] of markedCases) {
        const res = await invokeReveal(unlockItemId, client);
        expect(res.ok, expectedPrincipalId).toBe(false);
        expect(res.error?.code, expectedPrincipalId).toBe("browser_operator_required");
        expectedCount += 1;
        expect(revealRows(), expectedPrincipalId).toHaveLength(expectedCount);
        expect(revealRows()[0], expectedPrincipalId).toMatchObject({
          outcome: "denied",
          detailCode: "browser_operator_required",
          itemId: unlockItemId,
          principalType: "integration",
          principalId: expectedPrincipalId,
        });
      }

      // 7) Missing itemId -> 1 denied row with invalid_request & itemId undefined.
      const missingId = await invokeReveal("   ", {
        connId: "c-missing-id",
        connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
      });
      expect(missingId.ok).toBe(false);
      expect(missingId.error?.code).toBe("invalid_request");
      expectedCount += 1;
      expect(revealRows()).toHaveLength(expectedCount);
      expect(revealRows()[0]).toMatchObject({
        outcome: "denied",
        detailCode: "invalid_request",
        itemId: undefined,
        principalType: "operator",
        principalId: "admin-1",
      });

      // 8) Hostile itemId and mistakenly passed passphrase are never echoed into vault_audit.
      const hostileClient: BrowserRevealClient = {
        connId: "c-hostile",
        connect: { scopes: ["operator.admin"] },
        internal: { localHostOperator: true },
      };
      const hostileRes = await invokeReveal(`<script>${PASSPHRASE_SENTINEL}</script>`, hostileClient);
      expect(hostileRes.ok).toBe(false);
      expectedCount += 1;
      expect(revealRows()).toHaveLength(expectedCount);
      expect(revealRows()[0]).toMatchObject({
        outcome: "denied",
        detailCode: "browser_operator_required",
        itemId: undefined,
        principalType: "integration",
        principalId: "local-host-operator",
      });

      // 9) Repeated identical refusals from one connection are capped to 1 per minute, then reopen after 1 minute.
      vi.useFakeTimers();
      vi.setSystemTime(Date.now());
      const floodClient: BrowserRevealClient = {
        connId: "c-flood",
        connect: { scopes: ["operator.admin"] },
        internal: { app: { id: "stray-app" } },
      };
      for (let i = 0; i < 10; i += 1) {
        const res = await invokeReveal(unlockItemId, floodClient);
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe("browser_operator_required");
      }
      expectedCount += 1;
      expect(revealRows()).toHaveLength(expectedCount);

      vi.advanceTimersByTime(REVEAL_REFUSAL_AUDIT_WINDOW_MS);
      const afterWindow = await invokeReveal(unlockItemId, floodClient);
      expect(afterWindow.ok).toBe(false);
      expectedCount += 1;
      expect(revealRows()).toHaveLength(expectedCount);
      vi.useRealTimers();

      // 10) Allowed reveal still succeeds and writes its single `allowed` row, unchanged.
      const allowed = await invokeReveal(unlockItemId, {
        connId: "c-allowed",
        connect: { scopes: ["operator.admin"], device: { id: "browser-admin-dev" } },
      });
      expect(allowed).toEqual({ ok: true, payload: { value: PASSPHRASE_SENTINEL }, error: undefined });
      expectedCount += 1;
      expect(revealRows()).toHaveLength(expectedCount);
      expect(revealRows()[0]).toMatchObject({
        outcome: "allowed",
        detailCode: undefined,
        itemId: unlockItemId,
        principalType: "operator",
        principalId: "admin-1",
        consumer: "backup-code-reveal",
      });

      // 11) Zero secret values or hostile strings anywhere in vault_audit.
      const allAuditText = JSON.stringify(vaultStore.listAudit(500));
      expect(allAuditText).not.toContain(PASSPHRASE_SENTINEL);
      expect(allAuditText).not.toContain(MOVE_CODE_SENTINEL);
      expect(allAuditText).not.toContain("<script>");

      // 12) A failed audit write inside the handler never alters the refusal or throws.
      vi.spyOn(vaultRuntime, "getOpenVaultServiceForMasking").mockImplementation(() => {
        throw new Error("vault offline");
      });
      vi.spyOn(vaultRuntime, "getOpenVaultStoreForMaintenance").mockImplementation(() => {
        throw new Error("store offline");
      });
      const failedAuditRes = await invokeReveal(unlockItemId, {
        connId: "c-audit-err",
        connect: { scopes: ["operator.admin"] },
      });
      expect(failedAuditRes).toEqual({
        ok: false,
        payload: undefined,
        error: { code: "sign_in_required", message: SIGN_IN_REQUIRED_REVEAL_MESSAGE },
      });
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
    }
  });

  it("distinguishes no-sign-in Arc from missing device id and unsigned-in device in verifySignedInAdminBrowser", () => {
    const authService = {
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "signed-in-admin" ? { id: "u-admin", username: "admin", role: "admin", isSeedUser: false } : null,
    } as unknown as PlayerOneAuthService;

    // 1) No auth service on this Arc -> NO_SIGN_IN_REVEAL_MESSAGE.
    expect(
      verifySignedInAdminBrowser({
        client: { connect: { scopes: ["operator.admin"], device: { id: "any-device" } } },
        service: null,
      }),
    ).toEqual({
      ok: false,
      code: "sign_in_required",
      message: NO_SIGN_IN_REVEAL_MESSAGE,
    });

    // 2) Auth service exists, but connection has no device id -> browser sign-in prompt.
    expect(
      verifySignedInAdminBrowser({
        client: { connect: { scopes: ["operator.admin"] } },
        service: authService,
      }),
    ).toEqual({
      ok: false,
      code: "sign_in_required",
      message: "Sign in as an administrator in the browser to view this backup code.",
    });

    // 3) Auth service exists, device id present, but no signed-in user for that device -> browser sign-in prompt.
    expect(
      verifySignedInAdminBrowser({
        client: { connect: { scopes: ["operator.admin"], device: { id: "unsigned-device" } } },
        service: authService,
      }),
    ).toEqual({
      ok: false,
      code: "sign_in_required",
      message: "Sign in as an administrator in the browser to view this backup code.",
    });
  });

  it("keeps readBackupCodeForOperator and backup.export.revealCode unreachable from agent tools and plugin-sdk", () => {
    const collectTs = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectTs(full));
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          files.push(full);
        }
      }
      return files;
    };
    const runtimeSrc = path.resolve(import.meta.dirname, "..");
    const restrictedDirs = [
      path.join(runtimeSrc, "agents", "tools"),
      path.join(runtimeSrc, "plugin-sdk"),
      path.join(runtimeSrc, "backup", "agent-tools"),
    ];
    for (const dir of restrictedDirs) {
      for (const file of collectTs(dir)) {
        const text = readFileSync(file, "utf8");
        expect(text, `${file} must not reference readBackupCodeForOperator`).not.toContain("readBackupCodeForOperator");
        expect(text, `${file} must not reference backup.export.revealCode`).not.toContain("backup.export.revealCode");
      }
    }
  });
});
