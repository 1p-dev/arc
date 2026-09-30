import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEasyConfigHome } from "../canon/paths.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../easy-db/orchestration-store.js";
import { getEndpointById } from "../infra/webhook-endpoints.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { VERSION } from "../version.js";
import { listAudit } from "./audit.js";
import { applyPendingRestore } from "./boot-restore.js";
import type { FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  PENDING_RESTORE_JOURNAL_PATH,
  restoreStagingDir,
  type ImportResolutionV7,
  type InstanceBundle,
  type PendingRestoreJournal,
} from "./full-contracts.js";
import {
  INSTANCE_ENTITY_KEY,
  planImportV7,
  settledBackgroundWork,
  startApply,
  startPreview,
} from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { flowArchiveSegment } from "./pack.js";
import { getImport, updateImportStatus } from "./registry.js";
import { mergeStagedConfigKeys } from "./restore-config-merge.js";
import { goLive } from "./restore-golive.js";
import { reconcileRestoreAfterBoot, settleInterruptedImports } from "./restore-reconcile.js";
import { buildImportStatusResponse } from "./restore-state.js";
import { configureScheduledTaskAdapter, type PortableScheduledTask } from "./scheduled-task-adapter.js";
import { ZipPartWriter } from "./zip-stream.js";

// The imports whose passphrase was forgotten, through to the real registry.
const forgotten = vi.hoisted(() => [] as string[]);
vi.mock("./import-unlock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./import-unlock.js")>();
  return {
    ...actual,
    forgetImportUnlock: (importId: string) => {
      forgotten.push(importId);
      actual.forgetImportUnlock(importId);
    },
  };
});

// Background preview and apply of a full restore, end to end in one process:
// both RPCs return at once and report through backup.import.status; the apply
// keeps its one transaction and undo; a full restore stages the `instance`
// part, holds what could start, writes the journal and asks for the restart;
// the boot step and the reconcile finish it; Go live releases the hold. An
// instance in use refuses the `instance` part and merges the rest.

const quiet = { info: () => {}, warn: () => {} };
const at = () => new Date("2026-09-30T12:00:00.000Z");

let tmp: string;
let savedEnv: Record<string, string | undefined>;
let jobs: Map<string, PortableScheduledTask>;

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

const WEBHOOK_ROW = {
  id: "whk_1",
  name: "orders",
  kind: "flow",
  target: "{}",
  source: "flow",
  owner: null,
  creator: null,
  auth: '{"mode":"path"}',
  enabled: 1,
  oneShot: 0,
  contentTypes: "[]",
  maxBytes: 1048576,
  ipAllowlist: null,
  createdAt: 1,
  expiresAt: null,
  revokedAt: null,
  revokedReason: null,
  lastFiredAt: null,
  fireCount: 0,
  lastError: null,
};

/** Writes a one-part schema 6 archive into the import's staging dir: a scheduled task and, optionally, the `instance` entity. */
async function stageArchive(
  importId: string,
  options: { withInstance?: boolean; tamperLogo?: boolean } = {},
): Promise<void> {
  const files: Array<[string, string]> = [];
  const task = JSON.stringify({
    job: { id: "task-1", name: "Morning summary", enabled: true, agentId: "main" },
    requiresDeliveryReconnect: false,
  });
  const taskPath = `scheduledTasks/${flowArchiveSegment("task-1")}/task.json`;
  files.push([taskPath, task]);
  const entities: Array<Record<string, unknown>> = [
    {
      type: "scheduledTask",
      id: "task-1",
      name: "Morning summary",
      path: taskPath,
      sha256: sha(task),
      bytes: task.length,
      deps: [],
      partNumber: 1,
    },
  ];
  if (options.withInstance !== false) {
    const logo = "restored logo";
    const config = JSON.stringify({ channels: { telegram: { botToken: "__REDACTED__" } }, ui: { theme: "dark" } });
    const webhooks = `${JSON.stringify(WEBHOOK_ROW)}\n`;
    const bundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: VERSION,
      sourceRoots: { state: "/data/state", home: "/home/node/.openclaw", cfg: "state" },
      includesSecrets: false,
      configKeys: ["channels", "ui"],
      files: [
        {
          censusKey: "path:state:branding",
          root: "state",
          path: "branding/logo.txt",
          archivePath: "instance/files/state/branding/logo.txt",
          bytes: logo.length,
          sha256: sha(logo),
          mode: null,
          secret: false,
        },
      ],
      databases: [],
      rows: [
        {
          censusKey: "table:orchestration.db:webhook_endpoints",
          database: "orchestration.db",
          table: "webhook_endpoints",
          archivePath: "instance/rows/orchestration.db/webhook_endpoints.jsonl",
          columns: Object.keys(WEBHOOK_ROW),
          rowCount: 1,
          sha256: sha(webhooks),
          filter: null,
          secret: false,
        },
      ],
      vault: null,
      omitted: {
        vaultItems: [{ id: "v1", title: "Stripe key", kind: "api-key" }],
        secretStores: ["table:easy.db:api_keys"],
      },
      unclassified: [],
    };
    const bundleJson = JSON.stringify(bundle);
    files.push(
      [INSTANCE_ARCHIVE_PATHS.primary, bundleJson],
      [INSTANCE_ARCHIVE_PATHS.config, config],
      ["instance/files/state/branding/logo.txt", options.tamperLogo ? "tampered" : logo],
      ["instance/rows/orchestration.db/webhook_endpoints.jsonl", webhooks],
    );
    entities.push({
      type: "instance",
      id: "instance",
      name: "This instance",
      path: INSTANCE_ARCHIVE_PATHS.primary,
      sha256: sha(bundleJson),
      bytes: bundleJson.length,
      deps: [],
      partNumber: 1,
    });
  }
  const manifest = {
    schemaVersion: 6,
    exportId: "exp1",
    partNumber: 1,
    partCount: 1,
    platformVersion: VERSION,
    createdAt: "2026-09-30T09:00:00.000Z",
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    scope: { kind: "allProjects" },
    projects: [],
    memberships: [],
    foldSourceConnections: [],
    globalLinks: [],
    entities,
    parts: [],
  };
  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "exp1" });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
}

function world(options: { inUse?: boolean } = {}): Partial<FreshCheckSources> {
  return {
    listCandidates: async (type) => (options.inUse && type === "chat" ? [{ id: "c1", name: "Quarterly plan" }] : []),
    workspaceFacts: () => new Map(),
    projects: () => [{ id: DEFAULT_PROJECT_ID, name: "Default" }],
    channels: () => undefined,
    providerAccountIds: async () => [],
    apiKeys: () => [],
    vaultItems: async () => [],
  };
}

const previewOptions = (inUse = false) => ({
  freshSources: world({ inUse }),
  runtimeVersion: VERSION,
  oldestMigrationRelease: null,
});

const everything: ImportResolutionV7 = {
  missingDeps: "abort",
  defaultCollision: "skip",
  selection: { mode: "all", except: [] },
};

function stateDir(): string {
  return process.env.EASY_STATE_DIR!;
}

async function previewed(
  options: { withInstance?: boolean; tamperLogo?: boolean; inUse?: boolean } = {},
): Promise<string> {
  const rec = createImportRecord("operator");
  await stageArchive(rec.id, options);
  startPreview(rec.id, previewOptions(options.inUse));
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");
  return rec.id;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-bg-"));
  savedEnv = { EASY_STATE_DIR: process.env.EASY_STATE_DIR, EASY_HOME: process.env.EASY_HOME };
  process.env.EASY_STATE_DIR = join(tmp, "state");
  process.env.EASY_HOME = join(tmp, "home");
  mkdirSync(process.env.EASY_STATE_DIR, { recursive: true });
  mkdirSync(resolveEasyConfigHome(), { recursive: true });
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  jobs = new Map();
  configureScheduledTaskAdapter({
    list: async () => [...jobs.values()],
    getJob: (id) => jobs.get(id),
    restorePortable: async (job) => {
      jobs.set(job.id, structuredClone(job));
      return job;
    },
    remove: async (id) => ({ removed: jobs.delete(id) }),
  });
});

afterEach(() => {
  configureScheduledTaskAdapter(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("background preview", () => {
  it("returns at once and lands the summary in backup.import.status", async () => {
    const rec = createImportRecord("operator");
    await stageArchive(rec.id);
    startPreview(rec.id, previewOptions());
    // Returned before any work: the status says so.
    expect(await buildImportStatusResponse(getImport(rec.id)!)).toMatchObject({
      status: "previewing",
      phase: "previewing",
      preview: null,
    });
    await settledBackgroundWork(rec.id);
    const status = await buildImportStatusResponse(getImport(rec.id)!);
    expect(status.status).toBe("previewed");
    expect(status.preview).toMatchObject({
      fullRestore: true,
      fresh: { fresh: true },
      blockers: [],
      counts: { new: 2, collision: 0, missingDep: 0 },
    });
    expect(status.preview?.summary.hasInstanceEntity).toBe(true);
  });

  it("refuses an upload that is not complete, synchronously", async () => {
    const rec = createImportRecord("operator");
    expect(() => startPreview(rec.id, previewOptions())).toThrow("import not staged");
  });

  it("names what makes an instance in use, and only the instance part is blocked", async () => {
    const id = await previewed({ inUse: true });
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview!;
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual(["not_fresh"]);
    expect(preview.fresh).toMatchObject({
      fresh: false,
      findings: [{ area: { kind: "entity", entityType: "chat" }, count: 1 }],
    });
    expect(() => planImportV7(id, everything)).toThrow("the restore is blocked: not_fresh");
  });
});

describe("background apply of a full restore", () => {
  it("stages, holds, writes the journal and asks for the restart; the boot step, reconcile and Go live finish it", async () => {
    const id = await previewed();
    const plan = planImportV7(id, everything);
    expect(plan.counts).toMatchObject({ create: 2, overwrite: 0, keep: 0, skip: 0 });

    const requestRestart = vi.fn(async () => "restarting" as const);
    startApply(
      id,
      { resolution: everything, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart, now: at },
    );
    // Returned at once: the apply is under way, not done.
    expect((await buildImportStatusResponse(getImport(id)!)).phase).toBe("applying");
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    await settledBackgroundWork(id);

    const status = await buildImportStatusResponse(getImport(id)!);
    expect(status.status).toBe("awaiting_restart");
    expect(status.phase).toBe("restarting");
    expect(requestRestart).toHaveBeenCalledWith(id);
    // Every part has been read: the passphrase, if any, is forgotten.
    expect(forgotten).toContain(id);
    // What could start arrived disabled, and the hold lists exactly it.
    expect(jobs.get("task-1")?.enabled).toBe(false);
    expect(status.hold?.items).toEqual([
      { kind: "scheduledTask", id: "task-1" },
      { kind: "channelAccount", channel: "telegram", accountId: "default" },
      { kind: "webhook", id: "whk_1" },
    ]);
    expect(status.checklist.map((item) => item.kind)).toEqual([
      "goLive",
      "reenterVaultItem",
      "reconnectChannel",
      "reissueApiKey",
      "reindexing",
    ]);
    expect(listAudit(10, 0, { action: "import.restart", targetId: id })).toHaveLength(1);

    const journal = JSON.parse(
      readFileSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH), "utf-8"),
    ) as PendingRestoreJournal;
    expect(journal.steps.map((step) => step.kind)).toEqual([
      "moveFile",
      "mergeConfig",
      "insertRows",
      "clearMigrationMarkers",
    ]);
    const staged = join(stateDir(), restoreStagingDir(id));
    expect(readFileSync(join(staged, "files/state/branding/logo.txt"), "utf-8")).toBe("restored logo");
    // The staged webhook row is the held copy.
    expect(
      JSON.parse(readFileSync(join(staged, "rows/orchestration.db/webhook_endpoints.jsonl"), "utf-8")).enabled,
    ).toBe(0);

    // The restart: the boot step puts the instance part in place.
    const liveConfig: Record<string, unknown> = { gateway: { port: 18789 } };
    const outcome = await applyPendingRestore({
      runtimeVersion: VERSION,
      oldestMigrationRelease: async () => null,
      mergeConfig: async (stagedConfig, keys) => mergeStagedConfigKeys(liveConfig, stagedConfig, keys),
      log: quiet,
    });
    expect(outcome?.ok, JSON.stringify(outcome?.failedSteps)).toBe(true);
    expect(readFileSync(join(stateDir(), "branding/logo.txt"), "utf-8")).toBe("restored logo");
    expect(liveConfig).toEqual({
      gateway: { port: 18789 },
      // The redacted token was dropped, not written as the sentinel; the account is held.
      channels: { telegram: { enabled: false } },
      ui: { theme: "dark" },
    });
    expect(getEndpointById("whk_1")?.enabled).toBe(false);

    // After boot: the import is recorded and the rebuilds start.
    const reindexChatSearch = vi.fn(async () => {});
    const reconciled = await reconcileRestoreAfterBoot({ reindexChatSearch, foldConfigured: async () => false });
    await reconciled?.rebuilds;
    expect(reindexChatSearch).toHaveBeenCalledOnce();
    const after = await buildImportStatusResponse(getImport(id)!);
    expect(after.status).toBe("applied");
    expect(after.phase).toBe("done");
    expect(after.checklist.find((item) => item.kind === "reindexing")?.done).toBe(true);

    // Go live enables exactly what was held.
    const enableChannelAccounts = vi.fn(async () => {});
    const live = await goLive(id, "operator", { enableChannelAccounts }, at);
    expect(live.enabled).toHaveLength(3);
    expect(live.enabled).toEqual(expect.arrayContaining(status.hold?.items ?? []));
    expect(enableChannelAccounts).toHaveBeenCalledWith([{ channel: "telegram", accountId: "default" }]);
    expect(jobs.get("task-1")?.enabled).toBe(true);
    expect(getEndpointById("whk_1")?.enabled).toBe(true);
  });

  it("merges the rest of a full backup into an instance in use when Import chosen items leaves the instance part out", async () => {
    const id = await previewed({ inUse: true });
    const chosen: ImportResolutionV7 = { ...everything, selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] } };
    const plan = planImportV7(id, chosen);
    expect(plan.counts.create).toBe(1);
    const requestRestart = vi.fn(async () => "restarting" as const);
    startApply(id, { resolution: chosen, planDigest: plan.planDigest }, { requestRestart });
    await settledBackgroundWork(id);
    expect(getImport(id)?.status).toBe("applied");
    expect(requestRestart).not.toHaveBeenCalled();
    // A merge is not held: the task arrives as the source had it.
    expect(jobs.get("task-1")?.enabled).toBe(true);
    expect((await buildImportStatusResponse(getImport(id)!)).hold).toBeNull();
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(stateDir(), restoreStagingDir(id)))).toBe(false);
  });

  it("refuses a plan digest that no longer matches the target", async () => {
    const id = await previewed();
    planImportV7(id, everything);
    expect(() => startApply(id, { resolution: everything, planDigest: "stale" })).toThrow("rebuild the import plan");
    // Still previewed: the import keeps its passphrase for the next try.
    expect(forgotten).not.toContain(id);
  });

  it("rolls the whole apply back when a staged file fails its checksum: no journal, no staging, no task", async () => {
    const id = await previewed({ tamperLogo: true });
    const plan = planImportV7(id, everything);
    const requestRestart = vi.fn(async () => "restarting" as const);
    startApply(id, { resolution: everything, planDigest: plan.planDigest }, { requestRestart });
    await settledBackgroundWork(id);
    const rec = getImport(id)!;
    expect(rec.status).toBe("failed");
    expect(rec.error).toContain("does not match its checksum");
    expect(forgotten).toContain(id);
    expect(requestRestart).not.toHaveBeenCalled();
    expect(jobs.has("task-1")).toBe(false);
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(stateDir(), restoreStagingDir(id)))).toBe(false);
  });
});

describe("imports a restart cut short", () => {
  it("are settled at boot: a preview can run again, an apply needs attention", () => {
    const previewing = createImportRecord("operator");
    const applying = createImportRecord("operator");
    updateImportStatus(previewing.id, "previewing");
    updateImportStatus(applying.id, "applying");
    expect(settleInterruptedImports()).toBe(2);
    expect(getImport(previewing.id)?.status).toBe("staged");
    expect(getImport(applying.id)?.status).toBe("needs_attention");
    // Sanity: the store the reconcile wrote to is the test's own.
    expect(getOrchestrationDb()).toBeDefined();
  });
});
