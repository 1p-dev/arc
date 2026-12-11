// Tests for step 5 of agent-backup-move (`06-pull-and-stage.md`, D-1207):
// - Call-time inside-turn gate on `import_pull` (hosted, remote, passed-on,
//   channel-stranger, harness session/agent, sandboxed, non-owner all refused;
//   real positive case with zero injected deps)
// - Inside-turn gate on `import_unlock` when confirming an awaiting pull
//   (hosted-origin turn refused, pull stays `awaitingConfirmation`, nothing unlocked)
// - Typed move code and Vault `codeRef` via real `VaultService.resolveForBackupMoveCode`,
//   grepping move code and unlock canaries out of tool results, logs, backup audit,
//   and Vault audit
// - Refusals before import exists (`invalid_code`, `own_code`, `unreachable`,
//   `already_claimed`, `vault_ref_refused`) leave zero import rows and zero staging dirs
// - Second puller with the same code is refused (`already_claimed`), leaving nothing behind
// - Whole-set retention on the old Arc (parts remain on disk until done or discarded)
// - Merge by pull: full backup into an Arc in use stages as a merge; instance-only
//   archive into an Arc in use is refused with `not_fresh` and discarded; spoofed listing
//   claiming mergeable counts whose verified manifest is instance-only is still refused
//   at plan/apply on a used Arc (`not_fresh` / `instance_not_applied`)
// - Encrypted pull: missing `unlock` keeps pull in `awaitingConfirmation` (zero parts
//   fetched) with `import_unlock` remedy + single-claim warning, then `import_unlock`
//   confirms; wrong `unlock` fetches zero parts, counts against per-import try limit,
//   and `import_cancel` discards `awaitingConfirmation`; hard refusal cleans up via
//   `discardImport` (blanks signingKey/claim, deletes staging)
// - Page `backup.import.cancel` (`discardImport` without `onlyWhenIdle`) on awaiting
//   and moving pulls still cancels and blanks keys
// - `startedBySessionKey` persisted on `backup_imports`; `pullRemedy` names no page

import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import archiver from "archiver";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneConfigHome } from "../../canon/paths.js";
import type { SharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import { composeInstanceTransferPorts } from "../../instance-transfer-host/dispatch.js";
import { createInstanceTransfer, type InstanceTransferPorts } from "../../instance-transfer/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { createVaultAgentContext } from "../../vault/access.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import { VERSION } from "../../version.js";
import { listAudit } from "../audit.js";
import {
  BACKUP_SCHEMA_VERSION_V7,
  formatPartFileName,
  formatPreparedSetManifestFileName,
  INSTANCE_ARCHIVE_PATHS,
  INSTANCE_ENTITY_TYPE,
  MOVE_LISTING_ROUTE_PREFIX,
  type AuditActionV7,
  type ExportStatusResponse,
  type ManifestSummaryV7,
  type PreparedPartStatus,
} from "../full-contracts.js";
import { settledBackgroundWork, startPreview, planImportV7 } from "../import-background.js";
import { discardImport } from "../import-discard.js";
import { importStagingPath } from "../import-staging-dir.js";
import {
  admitStagingBytes,
  checkImportFits,
  createImportRecord,
  pullPartialsDir,
  stageReceivedPart,
  stagingFreeBytes,
} from "../import-staging.js";
import { forgetImportUnlock, isImportUnlocked } from "../import-unlock.js";
import { installBackupJobNoticeDeliver, resetBackupJobNoticeCacheForTests } from "../job-notice.js";
import { createBackupMove, resetBackupMoveForTests, type BackupMove } from "../move/consumer.js";
import type { BackupMoveDeps, PreparedSetEvent } from "../move/deps.js";
import { createBackupMoveListingHttpHandler } from "../move/listing-route.js";
import { getPull } from "../move/store.js";
import { isInstanceOnlySummary } from "../move/target.js";
import { BackupPassphrase, createAgeEncryptStream, parseAgeHeader } from "../part-encryption.js";
import { getImport, listImports } from "../registry.js";
import { readRestoreState } from "../restore-state.js";
import { configureScheduledTaskAdapter } from "../scheduled-task-adapter.js";
import { pullTurnRefusal } from "./backup-turn-gate.js";
import { planWithLiveDependencies } from "./import-plan-run.js";
import { pullRemedy } from "./import-pull-run.js";
import {
  createImportCancelTool,
  createImportPullTool,
  createImportUnlockTool,
  type ImportToolContext,
} from "./import-tools.js";
import { unlockForAgent } from "./import-unlock-run.js";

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

const EXPORT_ID = "step5pull1";
const UNLOCK_CANARY = "CANARY_UNLOCK_STEP5_88776655"; // secret-scan-ok: deterministic test canary
const WRONG_UNLOCK = "CANARY_WRONG_UNLOCK_STEP5_11"; // secret-scan-ok: deterministic test canary
const SIDE_TICK_MS = 60 * 60 * 1000;

const MERGEABLE_SUMMARY: ManifestSummaryV7 = {
  sourceRuntimeVersion: VERSION,
  sourceInstanceLabel: "Old Arc",
  counts: { scheduledTask: 1, instance: 1 },
  restoredBytes: 1024,
  hasInstanceEntity: true,
  includesSecrets: false, // secret-scan-ok: boolean flag
  encrypted: false,
};

const INSTANCE_ONLY_SUMMARY: ManifestSummaryV7 = {
  sourceRuntimeVersion: VERSION,
  sourceInstanceLabel: "Old Arc",
  counts: { instance: 1 },
  restoredBytes: 1024,
  hasInstanceEntity: true,
  includesSecrets: false, // secret-scan-ok: boolean flag
  encrypted: false,
};

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function buildArchivePartBuffer(options: {
  exportId: string;
  instanceOnly?: boolean;
  passphrase?: string;
}): Promise<{ buffer: Buffer; manifest: Record<string, unknown> }> {
  const tmpFile = path.join(os.tmpdir(), `step5-part-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  try {
    const archive = archiver("zip", { zlib: { level: 1 } });
    const out = fs.createWriteStream(tmpFile);
    const done = options.passphrase
      ? pipeline(archive, await createAgeEncryptStream(BackupPassphrase.from(options.passphrase), { logN: 10 }), out)
      : pipeline(archive, out);

    archive.append(
      JSON.stringify({
        v: 1,
        schemaVersion: BACKUP_SCHEMA_VERSION_V7,
        exportId: options.exportId,
        partNumber: 1,
        createdAt: new Date().toISOString(),
      }),
      { name: "part.json", store: true },
    );

    const entities: Array<Record<string, unknown>> = [];
    if (!options.instanceOnly) {
      const taskBody = JSON.stringify({
        job: { id: "task-1", name: "Daily digest", enabled: false, agentId: "main" },
        requiresDeliveryReconnect: false,
      });
      const taskPath = "scheduledTasks/task-1/task.json";
      archive.append(taskBody, { name: taskPath });
      entities.push({
        type: "scheduledTask",
        id: "task-1",
        name: "Daily digest",
        path: taskPath,
        sha256: sha256(taskBody),
        bytes: Buffer.byteLength(taskBody),
        deps: [],
        partNumber: 1,
      });
    }

    const configJson = JSON.stringify({ ui: { theme: "dark" } });
    const instanceBundle = JSON.stringify({
      bundleVersion: 1,
      sourceRuntimeVersion: VERSION,
      sourceRoots: { state: "/data/state", home: "/home/node/.1p", cfg: "state" },
      includesSecrets: false, // secret-scan-ok: boolean flag
      configKeys: ["ui"],
      files: [],
      databases: [],
      rows: [],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    });
    archive.append(configJson, { name: INSTANCE_ARCHIVE_PATHS.config });
    archive.append(instanceBundle, { name: INSTANCE_ARCHIVE_PATHS.primary });
    entities.push({
      type: INSTANCE_ENTITY_TYPE,
      id: INSTANCE_ENTITY_TYPE,
      name: "Instance settings",
      path: INSTANCE_ARCHIVE_PATHS.primary,
      sha256: sha256(instanceBundle),
      bytes: Buffer.byteLength(instanceBundle),
      deps: [],
      partNumber: 1,
    });

    const masterManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION_V7,
      exportId: options.exportId,
      createdAt: new Date().toISOString(),
      createdBy: {},
      platformVersion: VERSION,
      scope: { kind: "instance" },
      selection: { agents: "all" },
      flags: { includeSecrets: false, includeWorkspaceFiles: true, includeDependencies: true }, // secret-scan-ok: boolean flag
      partNumber: 1,
      partCount: 1,
      parts: [],
      projects: [],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [],
      entities,
      summary: options.instanceOnly ? INSTANCE_ONLY_SUMMARY : MERGEABLE_SUMMARY,
    };
    archive.append(JSON.stringify(masterManifest), { name: "manifest.json" });
    await archive.finalize();
    await done;
    return { buffer: await fsp.readFile(tmpFile), manifest: masterManifest };
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

async function until(
  label: string,
  check: () => boolean | Promise<boolean>,
  step: () => Promise<void>,
  limitMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await step();
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForPullDone(
  label: string,
  pair: {
    old: { move: BackupMove };
    next: { move: BackupMove };
    confirmed: number[];
  },
  importId: string,
  expectedConfirmed = 1,
): Promise<void> {
  await until(
    label,
    async () =>
      pair.next.move.puller.status(importId)?.state === "pulled" &&
      pair.confirmed.length === expectedConfirmed &&
      (await pair.old.move.source.status(EXPORT_ID))?.state === "done",
    pair.next.move.tick,
  );
}

describe("step 5 agent import_pull", () => {
  let root: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  const savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  const savedHomeDir = process.env.PLAYER_ONE_HOME;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    logged.length = 0;
    cleanups.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), "step5-pull-test-"));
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

    const keyProvider = new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 9) },
      protection: "memory",
    });
    vaultStore = new VaultStore({ dbPath: path.join(root, "vault.db"), keyProvider });
    vaultService = new VaultService({ store: vaultStore });
    await vaultService.initialize();
  });

  afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
      await cleanup();
    }
    resetBackupMoveForTests();
    configureScheduledTaskAdapter(null);
    vi.restoreAllMocks();
    vaultStore.close();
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

  async function createMovePair(options: {
    parts: Buffer[];
    manifest?: Record<string, unknown>;
    encrypted?: boolean;
    summary?: Partial<ManifestSummaryV7>;
    fresh?: boolean;
    fitBytes?: number;
  }) {
    const encrypted = options.encrypted === true;
    const clock = { now: Date.now() };
    const sourceDir = await fsp.mkdtemp(path.join(root, "source-parts-"));
    const listeners = new Set<(event: PreparedSetEvent) => void>();
    const parts: PreparedPartStatus[] = [];
    const confirmed: number[] = [];

    for (let i = 0; i < options.parts.length; i++) {
      const partNumber = i + 1;
      const filename = formatPartFileName(EXPORT_ID, partNumber, encrypted);
      await fsp.writeFile(path.join(sourceDir, filename), options.parts[i]);
      parts.push({
        partNumber,
        filename,
        bytes: options.parts[i].length,
        sha256: sha256(options.parts[i]),
        state: "ready",
        downloadUrl: null,
      });
    }
    const manifestName = formatPreparedSetManifestFileName(EXPORT_ID, encrypted);
    const manifestPayload = encrypted
      ? options.parts[0] // sealed manifest is not read by staging; encrypted bytes suffice
      : JSON.stringify({
          ...(options.manifest ?? {
            schemaVersion: BACKUP_SCHEMA_VERSION_V7,
            exportId: EXPORT_ID,
            partNumber: 1,
            partCount: parts.length,
            entities: [],
          }),
          parts: parts.map((p) => ({
            partNumber: p.partNumber,
            filename: p.filename,
            bytes: p.bytes,
            sha256: p.sha256,
          })),
        });
    await fsp.writeFile(path.join(sourceDir, manifestName), manifestPayload);

    const openFile = async (filename: string) => {
      const full = path.join(sourceDir, filename);
      try {
        const handle = await fsp.open(full, "r");
        const bytes = (await handle.stat()).size;
        return { handle, filename, bytes, sha256: "" };
      } catch {
        return null;
      }
    };

    const summary: ManifestSummaryV7 = { ...MERGEABLE_SUMMARY, encrypted, ...options.summary };
    const preparedSet: BackupMoveDeps["preparedSet"] = {
      preparedSetStatus: async (exportId): Promise<ExportStatusResponse | null> =>
        exportId !== EXPORT_ID
          ? null
          : {
              exportId,
              status: "ready",
              mode: "wholeSet",
              phase: "done",
              progress: { entitiesDone: 1, entitiesTotal: 1 },
              parts: parts.map((p) => ({ ...p })),
              manifestUrl: null,
              expiresAt: null,
              skipped: [],
              skippedCount: 0,
              warnings: [],
              warningCount: 0,
              error: null,
            },
      preparedSetSummary: (exportId) => (exportId === EXPORT_ID ? summary : null),
      openPreparedPart: (_exportId, n) => openFile(formatPartFileName(EXPORT_ID, n, encrypted)),
      openPreparedSetManifest: () => openFile(manifestName),
      subscribePreparedSet: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async confirmPartDelivered(_exportId, n) {
        // Whole set: mark moved, NEVER delete the part on disk.
        confirmed.push(n);
        const p = parts.find((entry) => entry.partNumber === n);
        if (p) {
          p.state = "moved";
        }
      },
      prepareFullBackup: async () => ({ exportId: EXPORT_ID }),
    };

    const startInstance = async (name: string, depsOverride: Partial<BackupMoveDeps>) => {
      const instRoot = await fsp.mkdtemp(path.join(root, `inst-${name}-`));
      const db = new DatabaseSync(path.join(instRoot, "1p.db"));
      db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
      migratePlayerOneDb(db);
      const tempRoot = path.join(instRoot, "temp");
      await fsp.mkdir(tempRoot, { mode: 0o700 });
      const audit: Array<{ action: AuditActionV7; details: Record<string, unknown> | undefined }> = [];

      const fullDeps: BackupMoveDeps = {
        preparedSet: depsOverride.preparedSet ?? preparedSet,
        staging: depsOverride.staging ?? {
          createPullImport: async (actor, source, opts) => ({
            importId: createImportRecord(actor, source, opts).id,
          }),
          admitStagingBytes,
          stageReceivedPart: async (importId, receivedPath, nameHint) => {
            const staged = await stageReceivedPart(importId, receivedPath, nameHint);
            return staged.ok
              ? { ok: true, filename: staged.filename }
              : { ok: false, code: staged.code, message: staged.message };
          },
          checkImportFits:
            options.fitBytes !== undefined
              ? async (bytes) => (bytes <= options.fitBytes! ? { ok: true } : { ok: false, detail: "no room" })
              : checkImportFits,
          stagingFreeBytes: options.fitBytes !== undefined ? async () => options.fitBytes! : stagingFreeBytes,
          pullPartialsDir,
        },
        verifyReauth: async () => ({ ok: true, userId: "operator" }),
        actorOf: async () => "operator",
        readAgeHeaderBase64: async (handle) => {
          const buf = Buffer.alloc(64 * 1024 + 1);
          const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
          try {
            return parseAgeHeader(buf.subarray(0, bytesRead)).bytes.toString("base64");
          } catch {
            return null;
          }
        },
        isImportUnlocked: async (importId) => isImportUnlocked(importId),
        freshCheck: async () =>
          options.fresh === false
            ? {
                fresh: false,
                checkedAt: new Date().toISOString(),
                findings: [{ area: { kind: "entity", entityType: "chat" }, count: 3, examples: ["Main"] }],
              }
            : { fresh: true, checkedAt: new Date().toISOString() },
        replacedBuiltIns: async () => ({ agents: [], memorySpaces: [], contactLists: [], workspaces: [] }),
        audit: (_actor, action, _target, details) => audit.push({ action, details }),
      };

      let shared!: SharedInstanceTransfer;
      const move = createBackupMove({
        shared: () => shared,
        deps: () => fullDeps,
        now: () => clock.now,
        tickMs: SIDE_TICK_MS,
      });
      const listing = createBackupMoveListingHttpHandler(() => move);
      let component: ReturnType<typeof createInstanceTransfer> | undefined;
      const server: Server = createServer((req, res) => {
        void (async () => {
          if (req.url?.startsWith(MOVE_LISTING_ROUTE_PREFIX)) {
            return listing(req, res);
          }
          return (await component?.handleRequest(req, res)) ?? false;
        })().then((handled) => {
          if (!handled) {
            res.writeHead(404).end();
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const peerId = `${name}-peer-step5`;

      const primary: InstanceTransferPorts = {
        localPeerId: () => peerId,
        publicBaseUrl: () => origin,
        verifyRequest: async () => ({ ok: false }),
        signedFetch: async () => {
          throw new Error("primary signedFetch unused");
        },
        mayServe: async () => false,
        openSource: async () => ({ ok: false, reason: "content_missing" }),
        admitStorage: async () => ({ ok: false, reason: "storage_refused" }),
        publish: async () => ({ ok: false, reason: "destination_unavailable" }),
        onEvent: () => {},
      };
      component = createInstanceTransfer(
        composeInstanceTransferPorts(primary, () => [move.consumer]),
        {
          db,
          tempRoot,
          allowLoopbackHttp: true,
        },
      );
      shared = {
        component,
        localPeerId: peerId,
        publicBaseUrl: () => origin,
        allowLoopbackHttp: true,
      };
      move.consumer.bind?.(shared);

      cleanups.push(async () => {
        move.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      });

      return { move, shared, origin, peerId, audit };
    };

    const old = await startInstance("old", { preparedSet });
    const next = await startInstance("new", {});
    const onDisk = () => fs.readdirSync(sourceDir).filter((name) => name.includes("-part-"));
    return { old, next, confirmed, onDisk, clock };
  }

  function ownerCtx(move: BackupMove, overrides: Partial<ImportToolContext> = {}): ImportToolContext {
    return {
      agentId: "main",
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
      platformVersion: VERSION,
      vault: {
        agentId: "main",
        sessionKey: "agent:main:main",
        senderIsOwner: true,
      },
      turnGateDeps: {
        hasLocalPrincipal: () => true,
        resolveHarnessId: () => undefined,
        resolveDeviceDenial: () => undefined,
      },
      pullDeps: {
        puller: move.puller,
        resolveMoveCode: async (vault, itemId) => {
          const ctx = createVaultAgentContext(vault, {
            consumer: "backup-move-code",
            purpose: "pull a backup by move code",
          });
          return await vaultService.resolveForBackupMoveCode(ctx, itemId);
        },
        unlockAgent: async (params) =>
          await unlockForAgent(params, {
            resolveVaultItem: async (vault, itemId) => {
              const ctx = createVaultAgentContext(vault, {
                consumer: "backup-unlock",
                purpose: "unlock an encrypted backup import",
              });
              return await vaultService.resolveForBackupUnlock(ctx, itemId);
            },
          }),
      },
      unlockStagedDeps: {
        puller: move.puller,
      },
      ...overrides,
    };
  }

  async function storeVaultItem(secret: string, grantAgentId?: string): Promise<string> {
    const operatorCtx = {
      principalType: "operator" as const,
      principalId: "operator",
      operator: true,
      consumer: "test",
      purpose: "test",
    };
    const item = await vaultService.createItem(operatorCtx, {
      metadata: { kind: "api-key", title: "Test secret", tags: [], aliases: [] },
      material: Buffer.from(secret, "utf8"),
      accessMode: "operator-managed",
      initialAccess: "none",
    });
    if (grantAgentId) {
      await vaultService.grantItem(operatorCtx, {
        itemId: item.id,
        principalType: "agent",
        principalId: grantAgentId,
        projectId: null,
        actions: ["use"],
      });
    }
    return item.id;
  }

  it("enforces the inside-turn gate on import_pull: refuses hosted, remote, passed-on, harness, sandboxed; allows real operator turn with zero injected deps", async () => {
    const part = await buildArchivePartBuffer({ exportId: EXPORT_ID });
    const { next } = await createMovePair({ parts: [part.buffer], manifest: part.manifest });

    // Real positive case through the REAL gate with NO injected deps.
    const realAllowed = pullTurnRefusal({
      agentId: "main",
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
    });
    expect(realAllowed).toBeNull();

    // Real gate refuses hosted/remote origin, passed-on turn, and ACP harness session without injected device denial.
    const realRemote = pullTurnRefusal({
      agentId: "main",
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { origin: "remote", passedOn: false },
      },
    });
    expect(realRemote?.code).toBe("operator_only");

    const realPassedOn = pullTurnRefusal({
      agentId: "main",
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { passedOn: true },
      },
    });
    expect(realPassedOn?.code).toBe("operator_only");

    const realHarnessSession = pullTurnRefusal({
      agentId: "main",
      sessionKey: "agent:main:acp:harness-1",
      senderIsOwner: true,
      operatorDeviceTurn: {
        sessionKey: "agent:main:acp:harness-1",
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
    });
    expect(realHarnessSession?.code).toBe("operator_only");

    const refusedCases: Array<[string, ImportToolContext]> = [
      [
        "hosted-chat",
        ownerCtx(next.move, {
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => "hosted-chat",
          },
        }),
      ],
      [
        "passed-on",
        ownerCtx(next.move, {
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => "passed-on",
          },
        }),
      ],
      [
        "harness-agent",
        ownerCtx(next.move, {
          agentId: "claude",
          turnGateDeps: {
            hasLocalPrincipal: () => true,
            resolveHarnessId: () => "claude",
            resolveDeviceDenial: () => undefined,
          },
        }),
      ],
      [
        "sandboxed-agent",
        ownerCtx(next.move, {
          turnGateDeps: {
            hasLocalPrincipal: () => false,
            resolveHarnessId: () => undefined,
            resolveDeviceDenial: () => undefined,
          },
        }),
      ],
      ["non-owner", ownerCtx(next.move, { senderIsOwner: false })],
    ];

    for (const [label, ctx] of refusedCases) {
      const res = await createImportPullTool(ctx).execute("tc-gate", { code: "player-one-move-1.anything" });
      expect(JSON.stringify(res), label).toContain('"status":"error"');
      expect(JSON.stringify(res), label).not.toContain("player-one-move-1.anything");
    }
    expect(listImports()).toEqual([]);
  });

  it("pulls by typed code and by Vault codeRef, persists startedBySessionKey, keeps parts on old Arc (wholeSet), and leaks zero secrets", async () => {
    // 1) Typed move code + typed unlock code on an encrypted backup
    const encPart = await buildArchivePartBuffer({ exportId: EXPORT_ID, passphrase: UNLOCK_CANARY });
    const pair1 = await createMovePair({ parts: [encPart.buffer], encrypted: true, fresh: false });
    const issued1 = await pair1.old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });

    const pullTool1 = createImportPullTool(ownerCtx(pair1.next.move));
    const res1 = await pullTool1.execute("tc-typed", {
      code: issued1.code,
      unlock: { code: UNLOCK_CANARY },
    });
    const payload1 = (res1.details ?? {}) as Record<string, unknown>;
    expect(payload1.importId).toEqual(expect.any(String));
    const importId1 = String(payload1.importId);
    expect(getImport(importId1)?.startedBySessionKey).toBe("agent:main:main");
    // Typed move code writes no moveCodeVaultItemId.
    expect(readRestoreState(getImport(importId1)!).moveCodeVaultItemId).toBeUndefined();

    await waitForPullDone("pull 1 to finish and confirm", pair1, importId1);
    expect(pair1.confirmed).toEqual([1]);
    // Old Arc keeps every part on disk (wholeSet, not deleted on delivery).
    expect(pair1.onDisk()).toEqual([formatPartFileName(EXPORT_ID, 1, true)]);

    // 2) Vault codeRef + Vault unlock ref via real VaultService
    const pair2 = await createMovePair({ parts: [encPart.buffer], encrypted: true, fresh: false });
    const issued2 = await pair2.old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });
    const moveItemId = await storeVaultItem(issued2.code, "main");
    const unlockItemId = await storeVaultItem(UNLOCK_CANARY, "main");
    const ungrantedMoveId = await storeVaultItem(issued2.code); // no grant

    // Missing grant -> vault_ref_refused, leaves zero imports/staging behind
    const importsBeforeDenied = listImports().length;
    const denied = await createImportPullTool(ownerCtx(pair2.next.move)).execute("tc-denied", {
      codeRef: `vault:{${ungrantedMoveId}}`,
    });
    expect(JSON.stringify(denied)).toContain("vault_ref_refused");
    expect(listImports().length).toBe(importsBeforeDenied);

    // Granted Vault refs -> pulls cleanly into an Arc in use (merge by pull!)
    const res2 = await createImportPullTool(ownerCtx(pair2.next.move)).execute("tc-vault", {
      codeRef: `vault:{${moveItemId}}`,
      unlock: { vaultRef: `vault:{${unlockItemId}}` },
    });
    const payload2 = (res2.details ?? {}) as Record<string, unknown>;
    expect(payload2.importId).toEqual(expect.any(String));
    expect(payload2.codeWith).toBe("the Vault item");
    const importId2 = String(payload2.importId);
    // Vault move-code pull records the exact Vault item id server-side on the import row.
    expect(readRestoreState(getImport(importId2)!).moveCodeVaultItemId).toBe(moveItemId);

    await waitForPullDone("pull 2 to finish and confirm", pair2, importId2);
    expect(pair2.confirmed).toEqual([1]);
    expect(getImport(importId2)?.status).toBe("staged");

    // Grep BOTH move codes and unlock canary out of tool results, logs, backup audit, and Vault audit!
    const vaultAudit = vaultStore.listAudit(50);
    expect(vaultAudit.some((row) => row.action === "backup_move_code" && row.outcome === "allowed")).toBe(true);
    expect(vaultAudit.some((row) => row.action === "backup_move_code" && row.outcome === "denied")).toBe(true);
    const everything = JSON.stringify([res1, res2, denied, logged, listAudit(100, 0), vaultAudit]);
    expect(everything).not.toContain(issued1.code);
    expect(everything).not.toContain(issued2.code);
    expect(everything).not.toContain(UNLOCK_CANARY);

    forgetImportUnlock(importId1);
    forgetImportUnlock(importId2);
  });

  it("refuses a second puller with already_claimed and leaves no import row or staging dir on pre-claim refusals", async () => {
    const part = await buildArchivePartBuffer({ exportId: EXPORT_ID });
    const pair = await createMovePair({ parts: [part.buffer], manifest: part.manifest, fresh: false });
    const { old, next } = pair;
    const issued = await old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });

    // Pre-claim refusals: invalid_code, own_code -> zero import rows created
    const badCode = "player-one-move-1.NOT_VALID_CANARY_XYZ";
    const badRes = await createImportPullTool(ownerCtx(next.move)).execute("tc-bad", { code: badCode });
    expect(JSON.stringify(badRes)).toContain("invalid_code");
    expect(JSON.stringify(badRes)).not.toContain(badCode);
    expect(listImports()).toEqual([]);

    const ownRes = await createImportPullTool(ownerCtx(old.move)).execute("tc-own", { code: issued.code });
    expect(JSON.stringify(ownRes)).toContain("own_code");
    expect(JSON.stringify(ownRes)).not.toContain(issued.code);
    expect(listImports()).toEqual([]);

    // First puller claims the code
    const first = await createImportPullTool(ownerCtx(next.move)).execute("tc-first", { code: issued.code });
    const firstId = String((first.details as Record<string, unknown>).importId);
    expect(getImport(firstId)).not.toBeNull();
    const countAfterFirst = listImports().length;

    // Second puller with the SAME code -> already_claimed, zero new import or staging dir
    const second = await createImportPullTool(ownerCtx(next.move)).execute("tc-second", { code: issued.code });
    expect(JSON.stringify(second)).toContain("already_claimed");
    expect(JSON.stringify(second)).not.toContain(issued.code);
    expect(listImports().length).toBe(countAfterFirst);

    // Let the first pull finish and deliver its source receipts before afterEach tears down servers and DBs.
    await waitForPullDone("claimed pull to finish and confirm", pair, firstId);
  });

  it("refuses an instance-only archive on a used Arc with not_fresh and cleans up via discardImport, and blocks a spoofed listing at plan/apply", async () => {
    // 1) Honest instance-only summary on a used Arc -> refused at preflight and discarded
    expect(isInstanceOnlySummary(INSTANCE_ONLY_SUMMARY)).toBe(true);
    expect(isInstanceOnlySummary(MERGEABLE_SUMMARY)).toBe(false);

    const instanceOnlyPart = await buildArchivePartBuffer({ exportId: EXPORT_ID, instanceOnly: true });
    const pair1 = await createMovePair({
      parts: [instanceOnlyPart.buffer],
      manifest: instanceOnlyPart.manifest,
      summary: INSTANCE_ONLY_SUMMARY,
      fresh: false,
    });
    const issued1 = await pair1.old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });

    const refused = await createImportPullTool(ownerCtx(pair1.next.move)).execute("tc-inst-only", {
      code: issued1.code,
    });
    expect(JSON.stringify(refused)).toContain("not_fresh");
    expect(JSON.stringify(refused)).toContain('"discarded":true');
    const [discardedRec] = listImports();
    expect(discardedRec).toBeDefined();
    expect(discardedRec.status).toBe("cancelled");
    expect(fs.existsSync(importStagingPath(discardedRec.id))).toBe(false);
    expect(getPull(discardedRec.id)?.signingKey).toBe("");
    expect(getPull(discardedRec.id)?.claim).toBe("");

    // 2) Apply-side proof: spoofed listing claims mergeable counts, but verified manifest is instance-only!
    const pair2 = await createMovePair({
      parts: [instanceOnlyPart.buffer],
      manifest: instanceOnlyPart.manifest,
      summary: MERGEABLE_SUMMARY, // spoofed by old Arc!
      fresh: false,
    });
    const issued2 = await pair2.old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });
    const pulled = await createImportPullTool(ownerCtx(pair2.next.move)).execute("tc-spoofed", {
      code: issued2.code,
    });
    const spoofedId = String((pulled.details as Record<string, unknown>).importId);
    await waitForPullDone("spoofed pull to finish and confirm", pair2, spoofedId);
    expect(pair2.confirmed).toEqual([1]);

    // Run real preview on the verified staged zip against a used Arc (`fresh: false`)
    const usedArcFreshSources = {
      listCandidates: async (type: string) => (type === "chat" ? [{ id: "c1", name: "Existing chat" }] : []),
      workspaceFacts: () => new Map(),
      projects: () => [],
      channels: () => undefined,
      providerAccountIds: async () => [],
      apiKeys: () => [],
      vaultItems: async () => [],
      hostedSites: () => [],
      dynamicTools: async () => [],
      installedHooks: () => [],
      installedPlugins: () => [],
      a2aPairings: () => [],
      webhookEndpoints: () => [],
      phoneLines: () => [],
      teamChat: () => [],
      modelRouting: () => [],
      providerConnections: () => [],
      teams: () => [],
    };
    startPreview(spoofedId, {
      freshSources: usedArcFreshSources,
      runtimeVersion: VERSION,
      oldestMigrationRelease: null,
    });
    await settledBackgroundWork(spoofedId);
    expect(getImport(spoofedId)?.status, getImport(spoofedId)?.error ?? "").toBe("previewed");

    // Full restore via planImportV7 is blocked by not_fresh (instanceOnly)
    expect(() =>
      planImportV7(spoofedId, {
        defaultCollision: "overwrite",
        collisionExceptions: {},
        selection: { mode: "all", except: [] },
        missingDeps: "skip",
      }),
    ).toThrow(/not_fresh/);

    // Agent merge plan excludes `instance` so zero entities are created/overwritten, and explicitly selecting `instance` is refused!
    await expect(
      planWithLiveDependencies(
        spoofedId,
        {
          collisions: "skip",
          select: [`${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_TYPE}`],
        },
        { freshSources: usedArcFreshSources },
      ),
    ).rejects.toThrow(/instance/);
    const mergePlan = await planWithLiveDependencies(
      spoofedId,
      { collisions: "skip" },
      { freshSources: usedArcFreshSources },
    );
    expect(mergePlan.plan.counts.create).toBe(0);
    expect(mergePlan.plan.counts.overwrite).toBe(0);
  });

  it("handles passphrase_required without wasting the claim, enforces pullTurnRefusal on import_unlock for awaiting pulls, counts wrong tries, and cleans up on hard failure or cancel", async () => {
    const encPart = await buildArchivePartBuffer({ exportId: EXPORT_ID, passphrase: UNLOCK_CANARY });
    const pair = await createMovePair({ parts: [encPart.buffer], encrypted: true, fresh: false });
    const { old, next, confirmed } = pair;
    const issued = await old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });

    // 1) Missing unlock -> stays awaitingConfirmation, zero parts fetched, tells user about spent claim
    const ctx = ownerCtx(next.move);
    const waiting = await createImportPullTool(ctx).execute("tc-no-unlock", { code: issued.code });
    const waitingDetails = (waiting.details ?? {}) as Record<string, unknown>;
    expect(waitingDetails.status).toBe("passphrase_required");
    expect(waitingDetails.pullState).toBe("awaitingConfirmation");
    expect(String(waitingDetails.next)).toContain("import_unlock");
    expect(String(waitingDetails.next)).toContain("new move code");
    const importId = String(waitingDetails.importId);
    expect(confirmed).toEqual([]);
    expect(next.move.puller.status(importId)?.state).toBe("awaitingConfirmation");

    // 2) Hosted-origin turn calling import_unlock on awaiting pull -> refused BEFORE unlock/confirm!
    const hostedUnlock = await createImportUnlockTool(
      ownerCtx(next.move, {
        turnGateDeps: {
          hasLocalPrincipal: () => true,
          resolveHarnessId: () => undefined,
          resolveDeviceDenial: () => "hosted-chat",
        },
      }),
    ).execute("tc-hosted-unlock", { importId, unlock: { code: UNLOCK_CANARY } });
    expect(JSON.stringify(hostedUnlock)).toContain("operator_only");
    expect(isImportUnlocked(importId)).toBe(false);
    expect(next.move.puller.status(importId)?.state).toBe("awaitingConfirmation");
    expect(confirmed).toEqual([]);

    // 3) Wrong unlock leaves zero parts fetched and counts against the per-import try limit
    const wrong1 = await createImportUnlockTool(ctx).execute("tc-wrong-1", {
      importId,
      unlock: { code: WRONG_UNLOCK },
    });
    expect(JSON.stringify(wrong1)).toContain("does not open this backup");
    expect(JSON.stringify(wrong1)).not.toContain(WRONG_UNLOCK);
    expect(confirmed).toEqual([]);
    expect(next.move.puller.status(importId)?.state).toBe("awaitingConfirmation");

    // 4) Right unlock confirms the pull and parts move!
    const unlocked = await createImportUnlockTool(ctx).execute("tc-right", {
      importId,
      unlock: { code: UNLOCK_CANARY },
    });
    const unlockedDetails = (unlocked.details ?? {}) as Record<string, unknown>;
    expect(unlockedDetails.importId).toBe(importId);
    expect(JSON.stringify(unlocked)).not.toContain(UNLOCK_CANARY);
    await waitForPullDone("unlocked pull to finish and confirm", pair, importId);
    expect(confirmed).toEqual([1]);
    forgetImportUnlock(importId);

    // 5) Rate limit: 10 wrong unlock tries on an awaiting pull trigger too_many_attempts with zero parts fetched
    const pairLimit = await createMovePair({ parts: [encPart.buffer], encrypted: true, fresh: false });
    const issuedLimit = await pairLimit.old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });
    const limitCtx = ownerCtx(pairLimit.next.move);
    const limitRes = await createImportPullTool(limitCtx).execute("tc-lim-0", {
      code: issuedLimit.code,
      unlock: { code: WRONG_UNLOCK },
    });
    const limitImportId = String((limitRes.details as Record<string, unknown>).importId);
    expect((limitRes.details as Record<string, unknown>).status).toBe("passphrase_required");
    expect(pairLimit.confirmed).toEqual([]);

    let lastReply = "";
    for (let i = 0; i < 10; i++) {
      const attempt = await createImportUnlockTool(limitCtx).execute(`tc-lim-${i + 1}`, {
        importId: limitImportId,
        unlock: { code: WRONG_UNLOCK },
      });
      lastReply = JSON.stringify(attempt);
    }
    expect(lastReply).toContain("Wait 15 minutes");
    expect(pairLimit.confirmed).toEqual([]);

    // 6) import_cancel discards awaitingConfirmation cleanly (blanks signingKey/claim, deletes staging, and delivers #1106 end notice to startedBySessionKey)
    const notices: Array<{ sessionKey: string; text: string }> = [];
    resetBackupJobNoticeCacheForTests();
    installBackupJobNoticeDeliver(async (params) => {
      notices.push({
        sessionKey: params.sessionKey,
        text: params.input.kind === "system" ? params.input.text : "",
      });
      return { deliveryId: `del-${notices.length}`, status: "queued" };
    });
    try {
      const cancelRes = await createImportCancelTool(limitCtx).execute("tc-cancel-awaiting", {
        importId: limitImportId,
      });
      expect(JSON.stringify(cancelRes)).toContain('"status":"cancelled"');
      await until(
        "discarded end-of-job notice delivered",
        () => notices.length === 1,
        async () => undefined,
      );
      expect(notices[0].sessionKey).toBe("agent:main:main");
      expect(notices[0].text).toContain(limitImportId);
      expect(notices[0].text).toContain("discarded");
      expect(getImport(limitImportId)?.status).toBe("cancelled");
      expect(getImport(limitImportId)?.startedBySessionKey).toBe("agent:main:main");
      expect(getImport(limitImportId)?.endNoticeSentAt).toEqual(expect.any(Number));
      expect(fs.existsSync(importStagingPath(limitImportId))).toBe(false);
      expect(getPull(limitImportId)?.signingKey).toBe("");
      expect(getPull(limitImportId)?.claim).toBe("");
    } finally {
      installBackupJobNoticeDeliver(undefined);
    }

    // 7) Page cancel (discardImport without onlyWhenIdle) on awaiting pull also blanks key & claim
    const pairPage = await createMovePair({ parts: [encPart.buffer], encrypted: true, fresh: false });
    const issuedPage = await pairPage.old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });
    const startedPage = await pairPage.next.move.puller.startForActor({ code: issuedPage.code, actor: "operator" });
    const pageCancel = await discardImport({ importId: startedPage.importId, actor: "operator" });
    expect(pageCancel).toEqual({ ok: true });
    expect(getPull(startedPage.importId)?.signingKey).toBe("");
    expect(getPull(startedPage.importId)?.claim).toBe("");

    // 8) Hard refusal (wont_fit) cleans up through discardImport
    const pairFit = await createMovePair({ parts: [encPart.buffer], encrypted: false, fitBytes: 10, fresh: false });
    const issuedFit = await pairFit.old.move.source.issueForActor({ exportId: EXPORT_ID, actor: "agent:main" });
    const wontFit = await createImportPullTool(ownerCtx(pairFit.next.move)).execute("tc-fit", {
      code: issuedFit.code,
    });
    expect(JSON.stringify(wontFit)).toContain("wont_fit");
    expect(JSON.stringify(wontFit)).toContain('"discarded":true');
    expect(JSON.stringify(wontFit)).toContain("new move code");
    expect(JSON.stringify(wontFit)).toContain("backup_export");
    const fitRec = listImports().find(
      (r) => r.id !== importId && r.id !== limitImportId && r.id !== startedPage.importId,
    );
    expect(fitRec?.status).toBe("cancelled");
    expect(fs.existsSync(importStagingPath(fitRec!.id))).toBe(false);
  });

  it("remedies and descriptions never point at a page or leak secrets", () => {
    const codes = [
      "move_code_invalid",
      "vault_ref_invalid",
      "vault_ref_refused",
      "invalid_code",
      "expired",
      "revoked",
      "already_claimed",
      "own_code",
      "unreachable",
      "part_too_large",
      "too_new",
      "wont_fit",
      "check_failed",
      "not_fresh",
      "passphrase_required",
      "pull_failed",
    ];
    for (const code of codes) {
      const remedy = pullRemedy(code);
      expect(remedy, code).not.toMatch(/page|\/|http/i);
      expect(remedy, code).toMatch(/import_pull|import_unlock|import_archive|backup_export|backup_status|fresh Arc/);
    }
    // Any post-claim discarded refusal tells the agent the single-claim move code is spent and to get a new one.
    for (const code of ["wont_fit", "check_failed", "too_new", "unreachable", "pull_failed", "failed"]) {
      const remedy = pullRemedy(code, { discarded: true });
      expect(remedy, `${code} (discarded)`).not.toMatch(/page|\/|http/i);
      expect(remedy, `${code} (discarded)`).toContain("new move code");
      expect(remedy, `${code} (discarded)`).toMatch(/backup_export.*for: 'move'/);
    }
    const tool = createImportPullTool({ agentId: "main", sessionKey: "agent:main:main", platformVersion: VERSION });
    const meta = JSON.stringify([tool.description, tool.parameters]);
    expect(meta).toMatch(/[Nn]ever echoed/);
    expect(meta).not.toMatch(/\bpage\b/i);
  });
});
