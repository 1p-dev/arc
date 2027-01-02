import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneConfigHome } from "../canon/paths.js";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { createProject, listProjects } from "../projects/store.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "../projects/types.js";
import { VERSION } from "../version.js";
import {
  AgentImportRefusal,
  FRESH_FULL_RESTORE_CHOICES_REFUSAL,
  agentAppliesInstance,
  agentOwnTraces,
  applyPlanned,
  checkNewProjectNames,
  organisationOf,
  planWithLiveDependencies,
} from "./agent-tools/import-plan-run.js";
import {
  createImportApplyTool,
  createImportCancelTool,
  createImportPlanTool,
  remedyFor,
} from "./agent-tools/import-tools.js";
import { runAppliedStagingSweep } from "./applied-staging-sweep.js";
import { instanceApplier } from "./apply-instance.js";
import { listAudit } from "./audit.js";
import { RESTORE_OUTCOME_PATH, applyPendingRestore } from "./boot-restore.js";
import { checkFresh, UNREADABLE_STORE_EXAMPLE } from "./fresh-check.js";
import type { FreshCheckOwnTraces, FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  PENDING_RESTORE_JOURNAL_PATH,
  restoreStagingDir,
  type ImportResolutionV7,
  type InstanceBundle,
  type PendingRestoreJournal,
} from "./full-contracts.js";
import type { BackupStatusToolOutput, FreshCheckResult } from "./full-contracts.js";
import { registerBackupGatewayMethods } from "./gateway.js";
import {
  INSTANCE_ENTITY_KEY,
  buildFinishChecklist,
  planImportV7,
  planImportV7WithOperations,
  resolveV7Resolution,
  settledBackgroundWork,
  startApply,
  startPreview,
} from "./import-background.js";
import { discardImport } from "./import-discard.js";
import { importStagingPath } from "./import-staging-dir.js";
import { createImportRecord, importStagingDir, listStagedPartPaths, onPartUploaded } from "./import-staging.js";
import { subscribeImportEvents, type ImportJobEvent } from "./job-events.js";
import { putPull } from "./move/store.js";
import { flowArchiveSegment } from "./pack.js";
import {
  getImport,
  listAppliedImportsWithStaging,
  setImportStartedBySessionKeyIfUnset,
  updateImportStatus,
} from "./registry.js";
import { mergeStagedConfigKeys } from "./restore-config-merge.js";
import { goLive } from "./restore-golive.js";
import { RestoreHoldCollector, heldCodeStagingDir } from "./restore-hold.js";
import { reconcileRestoreAfterBoot, settleInterruptedImports } from "./restore-reconcile.js";
import { RESTORE_HOLD_MARKER_PATH } from "./restore-roots.js";
import { buildImportStatusResponse, patchRestoreState, readRestoreState } from "./restore-state.js";
import { configureScheduledTaskAdapter, type PortableScheduledTask } from "./scheduled-task-adapter.js";
import { createBackupStatusTool } from "./status-tool.js";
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

// What the fresh check answers when the import's status asks it (it passes no sources); every other call is the real one.
const statusFreshCheck = vi.hoisted(() => ({
  answer: null as ((ownTraces?: FreshCheckOwnTraces) => Promise<FreshCheckResult>) | null,
}));
vi.mock("./fresh-check.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./fresh-check.js")>();
  return {
    ...actual,
    checkFresh: (...args: Parameters<typeof actual.checkFresh>) =>
      args[0] === undefined && statusFreshCheck.answer ? statusFreshCheck.answer(args[2]) : actual.checkFresh(...args),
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

// A row of a table the `instance` part carries without secrets. (Webhook
// endpoints were the example until they became secret: they travel only in an
// encrypted, secrets-ticked backup. Their hold is tested in backup-hold.test.ts.)
const TAG_ROW = { agentId: "restored-agent", tag: "Restored" };

/** What a test changes in the archive it stages. */
interface ArchiveOptions {
  withInstance?: boolean;
  /** The `instance` entity's id in the manifest; a hand-made archive may use any. */
  instanceId?: string;
  /** The archive's projects, by source id and name. */
  projects?: Array<{ sourceId: string; name: string }>;
  /** Project memberships linking entities to projects in the archive. */
  memberships?: Array<{
    sourceProjectId: string;
    entityType: string;
    sourceEntityId: string;
    access?: "use" | "manage";
  }>;
  tamperLogo?: boolean;
  /** The scheduled task's dependencies in the manifest. */
  taskDeps?: string[];
  /** The archive's `instance/config.json`. */
  config?: Record<string, unknown>;
  /** Extra carried files: archive path and content, listed in the bundle by `entry`. */
  extraFiles?: Array<{ entry: InstanceBundle["files"][number]; content: string }>;
  /** Extra chat entities for kind-filter and holdings tests (`chatKind`, `exceptKinds`, child chats, titles, projects). */
  chats?: Array<{
    sessionKey: string;
    name: string;
    /** Explicit `chat.json` title (defaults to `name`; pass `null` for an untitled chat). */
    title?: string | null;
    projectId?: string;
    firstText?: string;
    transcriptLine?: string;
    deps?: string[];
  }>;
  /** Entities prepended before the main entities (e.g. a hand-made `instance:x` listed first). */
  prependEntities?: Array<{ entity: Record<string, unknown>; files?: Array<[string, string]> }>;
  /** Optional v7 summary attached to the manifest. */
  manifestSummary?: Record<string, unknown>;
  /** Last word on the bundle before it is written. */
  editBundle?: (bundle: InstanceBundle) => void;
}

/** Writes a one-part schema 6 archive into the import's staging dir: a scheduled task and, optionally, the `instance` entity. */
async function stageArchive(importId: string, options: ArchiveOptions = {}): Promise<void> {
  const files: Array<[string, string]> = [];
  const task = JSON.stringify({
    job: { id: "task-1", name: "Morning summary", enabled: true, agentId: "main" },
    requiresDeliveryReconnect: false,
  });
  const taskPath = `scheduledTasks/${flowArchiveSegment("task-1")}/task.json`;
  files.push([taskPath, task]);
  const entities: Array<Record<string, unknown>> = [];
  for (const extra of options.prependEntities ?? []) {
    for (const file of extra.files ?? []) {
      files.push(file);
    }
    entities.push(extra.entity);
  }
  entities.push({
    type: "scheduledTask",
    id: "task-1",
    name: "Morning summary",
    path: taskPath,
    sha256: sha(task),
    bytes: task.length,
    deps: options.taskDeps ?? [],
    partNumber: 1,
  });
  for (const chat of options.chats ?? []) {
    const segment = flowArchiveSegment(chat.sessionKey);
    const transcriptPath = `chats/${segment}/transcript.jsonl`;
    const transcript =
      `${JSON.stringify({ version: 1, timestamp: "2026-09-30T09:00:00.000Z" })}\n` +
      (chat.transcriptLine ? `${JSON.stringify({ role: "user", text: chat.transcriptLine })}\n` : "");
    const chatPath = `chats/${segment}/chat.json`;
    const chatJson = JSON.stringify({
      bundleVersion: 2,
      sessionKey: chat.sessionKey,
      sessionId: `sess-${segment}`,
      agentId: "main",
      projectId: chat.projectId ?? DEFAULT_PROJECT_ID,
      title: chat.title !== undefined ? chat.title : chat.name,
      ...(chat.firstText ? { catalogue: { firstText: chat.firstText } } : {}),
      transcript: { path: transcriptPath },
    });
    files.push([transcriptPath, transcript], [chatPath, chatJson]);
    entities.push({
      type: "chat",
      id: chat.sessionKey,
      name: chat.name,
      path: chatPath,
      sha256: sha(chatJson),
      bytes: chatJson.length,
      deps: chat.deps ?? [],
      partNumber: 1,
      logicalKey: chat.sessionKey,
    });
  }
  if (options.withInstance !== false) {
    const logo = "restored logo";
    const configObject = options.config ?? {
      channels: { telegram: { botToken: "__REDACTED__" } },
      ui: { theme: "dark" },
    };
    const config = JSON.stringify(configObject);
    const tagRows = `${JSON.stringify(TAG_ROW)}\n`;
    const bundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: VERSION,
      sourceRoots: { state: "/data/state", home: "/home/node/.1p", cfg: "state" },
      includesSecrets: false,
      configKeys: Object.keys(configObject),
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
          censusKey: "table:orchestration.db:agent_tags",
          database: "orchestration.db",
          table: "agent_tags",
          archivePath: "instance/rows/orchestration.db/agent_tags.jsonl",
          columns: Object.keys(TAG_ROW),
          rowCount: 1,
          sha256: sha(tagRows),
          filter: null,
          secret: false,
        },
      ],
      vault: null,
      omitted: {
        vaultItems: [{ id: "v1", title: "Stripe key", kind: "api-key" }],
        secretStores: ["table:1p.db:api_keys"],
      },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    for (const extra of options.extraFiles ?? []) {
      bundle.files.push({ ...extra.entry, bytes: extra.content.length, sha256: sha(extra.content) });
      files.push([extra.entry.archivePath, extra.content]);
    }
    options.editBundle?.(bundle);
    const bundleJson = JSON.stringify(bundle);
    files.push(
      [INSTANCE_ARCHIVE_PATHS.primary, bundleJson],
      [INSTANCE_ARCHIVE_PATHS.config, config],
      ["instance/files/state/branding/logo.txt", options.tamperLogo ? "tampered" : logo],
      ["instance/rows/orchestration.db/agent_tags.jsonl", tagRows],
    );
    entities.push({
      type: "instance",
      id: options.instanceId ?? "instance",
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
    projects: (options.projects ?? []).map((project) => ({
      ...project,
      description: null,
      isDefault: false,
      defaultWorkspaceSourceId: null,
    })),
    memberships: (options.memberships ?? []).map((membership) => ({ access: "manage", ...membership })),
    globalLinks: [],
    foldSourceConnections: [],
    entities,
    parts: [],
    ...(options.manifestSummary ? { summary: options.manifestSummary } : {}),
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
  return process.env.PLAYER_ONE_STATE_DIR!;
}

async function previewed(options: ArchiveOptions & { inUse?: boolean } = {}): Promise<string> {
  const rec = createImportRecord("operator");
  await stageArchive(rec.id, options);
  startPreview(rec.id, previewOptions(options.inUse));
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");
  return rec.id;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-bg-"));
  savedEnv = { PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR, PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME };
  process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
  process.env.PLAYER_ONE_HOME = join(tmp, "home");
  mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mkdirSync(resolvePlayerOneConfigHome(), { recursive: true });
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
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
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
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

  it("stays previewing between diff and summary, then publishes previewed and summary together before settled", async () => {
    const rec = createImportRecord("operator");
    await stageArchive(rec.id);
    let enteredSummary!: () => void;
    const summaryEntered = new Promise<void>((resolve) => {
      enteredSummary = resolve;
    });
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    const observed: Array<{
      event: ImportJobEvent;
      status: string | undefined;
      hasDiff: boolean;
      fullRestore: boolean | undefined;
    }> = [];
    const unsubscribe = subscribeImportEvents((event) => {
      if (event.importId !== rec.id) {
        return;
      }
      const current = getImport(rec.id);
      observed.push({
        event,
        status: current?.status,
        hasDiff: Boolean(current?.diffJson),
        fullRestore: current ? readRestoreState(current).preview?.fullRestore : undefined,
      });
    });
    try {
      startPreview(rec.id, {
        ...previewOptions(),
        freshSources: {
          ...world(),
          dynamicTools: async () => {
            enteredSummary();
            await summaryGate;
            return [];
          },
        },
      });
      await summaryEntered;
      // Between previewImport finishing and buildPreviewSummary saving the
      // summary, the import must still report previewing (never previewed
      // without a preview).
      const midStatus = await buildImportStatusResponse(getImport(rec.id)!);
      expect(midStatus).toMatchObject({
        status: "previewing",
        phase: "previewing",
        preview: null,
      });
      expect(() => planImportV7(rec.id, everything)).toThrow("import not previewed: previewing");
      expect(listAudit(10, 0, { action: "import.preview", targetId: rec.id })).toHaveLength(0);
      expect(observed.filter((entry) => entry.event.kind === "settled")).toHaveLength(0);

      // Concurrent unlock metadata written while preview runs must survive commit.
      patchRestoreState(rec.id, { unlockedAt: "2026-09-30T12:00:00.000Z", unlockVaultItemId: "v-unlock-concurrent" });

      releaseSummary();
      await settledBackgroundWork(rec.id);

      const settledEvents = observed.filter((entry) => entry.event.kind === "settled");
      expect(settledEvents).toHaveLength(1);
      expect(settledEvents[0]).toMatchObject({
        event: { kind: "settled", importId: rec.id, status: "previewed", phase: "previewing" },
        status: "previewed",
        hasDiff: true,
        fullRestore: true,
      });
      const finalRec = getImport(rec.id)!;
      expect(readRestoreState(finalRec)).toMatchObject({
        unlockedAt: "2026-09-30T12:00:00.000Z",
        unlockVaultItemId: "v-unlock-concurrent",
      });
      expect(listAudit(10, 0, { action: "import.preview", targetId: rec.id })).toHaveLength(1);
      expect(planImportV7(rec.id, everything).counts.create).toBe(2);
    } finally {
      unsubscribe();
      releaseSummary();
    }
  });

  it("settles an import interrupted between diff and summary as staged on restart", async () => {
    const rec = createImportRecord("operator");
    await stageArchive(rec.id);
    let enteredSummary!: () => void;
    const summaryEntered = new Promise<void>((resolve) => {
      enteredSummary = resolve;
    });
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    startPreview(rec.id, {
      ...previewOptions(),
      freshSources: {
        ...world(),
        dynamicTools: async () => {
          enteredSummary();
          await summaryGate;
          return [];
        },
      },
    });
    try {
      await summaryEntered;
      expect(settleInterruptedImports()).toBe(1);
      const afterBoot = await buildImportStatusResponse(getImport(rec.id)!);
      expect(afterBoot).toMatchObject({
        status: "staged",
        phase: "checking",
        preview: null,
        error: "A restart interrupted the preview; preview again.",
      });
    } finally {
      releaseSummary();
      await settledBackgroundWork(rec.id);
    }
    // The superseded background run must not overwrite the settled state.
    expect(getImport(rec.id)?.status).toBe("staged");
    // Previewing again works cleanly.
    startPreview(rec.id, previewOptions());
    await settledBackgroundWork(rec.id);
    const retried = await buildImportStatusResponse(getImport(rec.id)!);
    expect(retried.status).toBe("previewed");
    expect(retried.preview?.fullRestore).toBe(true);
  });

  it("falls back to staged with its error when summary building fails after diff", async () => {
    const rec = createImportRecord("operator");
    await stageArchive(rec.id);
    const settledSnapshots: Array<{ status: string | undefined; error: string | null | undefined }> = [];
    const unsubscribe = subscribeImportEvents((event) => {
      if (event.importId === rec.id && event.kind === "settled") {
        const current = getImport(rec.id);
        settledSnapshots.push({ status: current?.status, error: current?.error });
      }
    });
    try {
      startPreview(rec.id, {
        ...previewOptions(),
        freshSources: {
          ...world(),
          dynamicTools: async () => {
            // Corrupt the staged archive after previewImport has finished so
            // readRestoreBrings inside buildPreviewSummary throws.
            const part = listStagedPartPaths(rec.id)[0];
            if (part) {
              writeFileSync(part.path, "corrupted-after-diff");
            }
            return [];
          },
        },
      });
      await settledBackgroundWork(rec.id);
      const status = await buildImportStatusResponse(getImport(rec.id)!);
      expect(status.status).toBe("staged");
      expect(status.phase).toBe("checking");
      expect(status.preview).toBeNull();
      expect(status.error).toBeTruthy();
      expect(settledSnapshots).toHaveLength(1);
      expect(settledSnapshots[0]?.status).toBe("staged");
      expect(settledSnapshots[0]?.error).toBeTruthy();
      expect(listAudit(10, 0, { action: "import.preview", targetId: rec.id })).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });

  it("clears a prior finished preview atomically on re-preview and keeps it hidden until the new summary lands", async () => {
    const id = await previewed();
    planImportV7(id, everything);
    let enteredSummary!: () => void;
    const summaryEntered = new Promise<void>((resolve) => {
      enteredSummary = resolve;
    });
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    startPreview(id, {
      ...previewOptions(true),
      freshSources: {
        ...world({ inUse: true }),
        dynamicTools: async () => {
          enteredSummary();
          await summaryGate;
          return [];
        },
      },
    });
    try {
      await summaryEntered;
      const current = getImport(id)!;
      expect(current.status).toBe("previewing");
      expect(current.diffJson).toBeNull();
      expect(readRestoreState(current)).toMatchObject({ preview: null, plan: null });
    } finally {
      releaseSummary();
      await settledBackgroundWork(id);
    }
    const after = await buildImportStatusResponse(getImport(id)!);
    expect(after.status).toBe("previewed");
    expect(after.preview?.blockers.map((blocker) => blocker.code)).toEqual(["not_fresh"]);
  });

  it("stays cancelled and emits no settled event when discarded mid-preview", async () => {
    const rec = createImportRecord("operator");
    await stageArchive(rec.id);
    let enteredSummary!: () => void;
    const summaryEntered = new Promise<void>((resolve) => {
      enteredSummary = resolve;
    });
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => {
      releaseSummary = resolve;
    });
    const events: ImportJobEvent[] = [];
    const unsubscribe = subscribeImportEvents((event) => {
      if (event.importId === rec.id) {
        events.push(event);
      }
    });
    startPreview(rec.id, {
      ...previewOptions(),
      freshSources: {
        ...world(),
        dynamicTools: async () => {
          enteredSummary();
          await summaryGate;
          return [];
        },
      },
    });
    try {
      await summaryEntered;
      expect(await discardImport({ importId: rec.id, actor: "operator" })).toEqual({ ok: true });
    } finally {
      releaseSummary();
      await settledBackgroundWork(rec.id);
      unsubscribe();
    }
    expect(getImport(rec.id)?.status).toBe("cancelled");
    expect(events.filter((event) => event.kind === "discarded")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "settled")).toHaveLength(0);
    expect(listAudit(10, 0, { action: "import.preview", targetId: rec.id })).toHaveLength(0);
  });
});

describe("background apply of a full restore", () => {
  it("stages, holds, writes the journal and asks for the restart; the boot step, reconcile and Go live finish it", async () => {
    const id = await previewed();
    const plan = planImportV7(id, everything);
    expect(plan.counts).toMatchObject({ create: 2, overwrite: 0, keep: 0, skip: 0 });

    const requestRestart = vi.fn(async () => "restarting" as const);
    await startApply(
      id,
      { resolution: everything, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart, now: at, checks: previewOptions() },
    );
    // Returned at once: the apply is under way, not done.
    expect((await buildImportStatusResponse(getImport(id)!)).phase).toBe("applying");
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    await settledBackgroundWork(id);

    const status = await buildImportStatusResponse(getImport(id)!);
    expect(status.status).toBe("awaiting_restart");
    expect(status.phase).toBe("restarting");
    // Not applied until the restart has put everything in place: the staging stays till then.
    expect(existsSync(importStagingPath(id))).toBe(true);
    expect(requestRestart).toHaveBeenCalledWith(id);
    // Every part has been read: the passphrase, if any, is forgotten.
    expect(forgotten).toContain(id);
    // What could start arrived disabled, and the hold lists exactly it.
    expect(jobs.get("task-1")?.enabled).toBe(false);
    expect(status.hold?.items).toEqual([
      { kind: "scheduledTask", id: "task-1", name: "Morning summary" },
      { kind: "channelAccount", channel: "telegram", accountId: "default" },
    ]);
    expect(status.checklist.map((item) => item.kind)).toEqual([
      "goLive",
      "reenterVaultItem",
      "reconnectChannel",
      "reissueApiKey",
      "reindexing",
    ]);
    expect(status.checklist[0].label).toBe("Make sure the old Arc is stopped, then press Go live");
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
    // The staged row dump, as the archive carried it.
    expect(JSON.parse(readFileSync(join(staged, "rows/orchestration.db/agent_tags.jsonl"), "utf-8"))).toEqual(TAG_ROW);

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
    expect(getOrchestrationDb().prepare("SELECT tag FROM agent_tags WHERE agentId = ?").get(TAG_ROW.agentId)).toEqual({
      tag: TAG_ROW.tag,
    });

    // After boot: the import is recorded and the rebuilds start.
    const reindexChatSearch = vi.fn(async () => {});
    const reconciled = await reconcileRestoreAfterBoot({ reindexChatSearch, foldConfigured: async () => false });
    await reconciled?.rebuilds;
    expect(reindexChatSearch).toHaveBeenCalledOnce();
    const after = await buildImportStatusResponse(getImport(id)!);
    expect(after.status).toBe("applied");
    expect(after.phase).toBe("done");
    // Applied by the restart, inside the boot: the staging is left for the applied-staging sweep, never deleted in the boot path.
    expect(existsSync(importStagingPath(id))).toBe(true);
    expect(after.checklist.find((item) => item.kind === "reindexing")?.done).toBe(true);

    // Held until Go live: nothing starts while the marker is there.
    expect(existsSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH))).toBe(true);

    // Go live enables exactly what was held, then starts the channels the marker kept down.
    const enableChannelAccounts = vi.fn(async () => {});
    const startChannels = vi.fn(async () => {});
    const requestRestartForGoLive = vi.fn(async () => {});
    const live = await goLive(
      id,
      "operator",
      { enableChannelAccounts, startChannels, requestRestart: requestRestartForGoLive },
      at,
    );
    expect(live.restarting).toBe(false);
    expect(requestRestartForGoLive).not.toHaveBeenCalled();
    expect(startChannels).toHaveBeenCalledOnce();
    expect(existsSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH))).toBe(false);
    expect(live.enabled).toHaveLength(2);
    expect(live.enabled).toEqual(expect.arrayContaining(status.hold?.items ?? []));
    expect(enableChannelAccounts).toHaveBeenCalledWith([{ channel: "telegram", accountId: "default" }]);
    expect(jobs.get("task-1")?.enabled).toBe(true);

    // Long after the boot, nothing the boot started has deleted the staging; the sweep does, and marks it.
    expect(existsSync(importStagingPath(id))).toBe(true);
    expect(listAppliedImportsWithStaging()).toEqual([id]);
    expect(await runAppliedStagingSweep()).toBe(1);
    expect(existsSync(importStagingPath(id))).toBe(false);
    expect(listAppliedImportsWithStaging()).toEqual([]);
  });

  it("merges the rest of a full backup into an instance in use when Import chosen items leaves the instance part out", async () => {
    const id = await previewed({ inUse: true });
    const chosen: ImportResolutionV7 = { ...everything, selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] } };
    const plan = planImportV7(id, chosen);
    expect(plan.counts.create).toBe(1);
    const requestRestart = vi.fn(async () => "restarting" as const);
    await startApply(id, { resolution: chosen, planDigest: plan.planDigest }, { requestRestart });
    await settledBackgroundWork(id);
    expect(getImport(id)?.status).toBe("applied");
    expect(requestRestart).not.toHaveBeenCalled();
    // A merge is not held: scheduled tasks arrive switched off so they do not duplicate live ones.
    expect(jobs.get("task-1")?.enabled).toBe(false);
    expect((await buildImportStatusResponse(getImport(id)!)).hold).toBeNull();
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(stateDir(), restoreStagingDir(id)))).toBe(false);
    // Applied: its staging (the extracted entries, the parts' index) is deleted, marked cleared, and its record stays.
    expect(existsSync(importStagingPath(id))).toBe(false);
    expect(listAppliedImportsWithStaging()).not.toContain(id);
    expect(getImport(id)?.appliedAt).toEqual(expect.any(Number));
    expect(listAudit(10, 0, { action: "import.apply", targetId: id })).toHaveLength(1);
    expect((await buildImportStatusResponse(getImport(id)!)).phase).toBe("done");
  });

  it("refuses a plan digest that no longer matches the target", async () => {
    const id = await previewed();
    planImportV7(id, everything);
    await expect(
      startApply(id, { resolution: everything, planDigest: "stale" }, { checks: previewOptions() }),
    ).rejects.toThrow("rebuild the import plan");
    // Still previewed: the import keeps its passphrase for the next try.
    expect(forgotten).not.toContain(id);
  });

  it("rolls the whole apply back when a staged file fails its checksum: no journal, no staging, no task", async () => {
    const id = await previewed({ tamperLogo: true });
    const plan = planImportV7(id, everything);
    const requestRestart = vi.fn(async () => "restarting" as const);
    await startApply(
      id,
      { resolution: everything, planDigest: plan.planDigest },
      { requestRestart, checks: previewOptions() },
    );
    await settledBackgroundWork(id);
    const rec = getImport(id)!;
    expect(rec.status).toBe("failed");
    expect(rec.error).toContain("does not match its checksum");
    // A failed import keeps its staging, for the look the operator may take.
    expect(existsSync(importStagingPath(id))).toBe(true);
    expect(forgotten).toContain(id);
    expect(requestRestart).not.toHaveBeenCalled();
    expect(jobs.has("task-1")).toBe(false);
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(stateDir(), restoreStagingDir(id)))).toBe(false);
  });
});

describe("a full restore is checked again when it is applied", () => {
  it("runs the fresh check again: an instance that came into use after the preview is refused", async () => {
    const id = await previewed();
    const plan = planImportV7(id, everything);
    const requestRestart = vi.fn(async () => "restarting" as const);
    await expect(
      startApply(
        id,
        { resolution: everything, planDigest: plan.planDigest },
        { requestRestart, checks: previewOptions(true) },
      ),
    ).rejects.toThrow("the restore is blocked: not_fresh");
    expect(getImport(id)?.status).toBe("previewed");
    expect(requestRestart).not.toHaveBeenCalled();
    expect(jobs.has("task-1")).toBe(false);
  });

  it("refuses an import whose preview never landed", async () => {
    const id = await previewed();
    const plan = planImportV7(id, everything);
    // A restart during the preview leaves the import previewed with no summary.
    patchRestoreState(id, { preview: null });
    expect(() => planImportV7(id, everything)).toThrow("preview it again");
    await expect(
      startApply(id, { resolution: everything, planDigest: plan.planDigest }, { checks: previewOptions() }),
    ).rejects.toThrow("preview it again");
  });

  it("never stages the instance part for Import chosen items, even when a chosen item names it as a dependency", async () => {
    const id = await previewed({ inUse: true, taskDeps: [INSTANCE_ENTITY_KEY] });
    const chosen: ImportResolutionV7 = { ...everything, selection: { mode: "some", ids: ["scheduledTask:task-1"] } };
    const plan = planImportV7(id, chosen);
    expect(plan.counts.create).toBe(1);
    const requestRestart = vi.fn(async () => "restarting" as const);
    await startApply(id, { resolution: chosen, planDigest: plan.planDigest }, { requestRestart });
    await settledBackgroundWork(id);
    expect(getImport(id)?.status).toBe("applied");
    expect(requestRestart).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(stateDir(), restoreStagingDir(id)))).toBe(false);
    expect(existsSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH))).toBe(false);
  });
});

describe("what a full restore may write", () => {
  const paired = {
    entry: {
      censusKey: "path:state:devices",
      root: "state" as const,
      path: "devices/paired.json",
      archivePath: "instance/files/state/devices/paired.json",
      bytes: 0,
      sha256: "",
      mode: null,
      secret: false,
    },
    content: '{"devices":[]}',
  };

  it("refuses at preview a bundle that lists a store the census keeps on this instance, and merges the rest", async () => {
    const id = await previewed({ extraFiles: [paired] });
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview!;
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual(["integrity"]);
    expect(JSON.stringify(preview.blockers[0].detail)).toContain("devices/paired.json");
    expect(() => planImportV7(id, everything)).toThrow("the restore is blocked: integrity");
    const chosen: ImportResolutionV7 = { ...everything, selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] } };
    expect(planImportV7(id, chosen).counts.create).toBe(1);
  });

  it("refuses rows for a table the census does not carry and a database it does not snapshot", async () => {
    const id = await previewed({
      editBundle: (bundle) => {
        bundle.rows.push({
          censusKey: "table:1p.db:player_one_meta",
          database: "1p.db",
          table: "player_one_meta",
          archivePath: "instance/rows/1p.db/player_one_meta.jsonl",
          columns: [],
          rowCount: 0,
          sha256: "",
          filter: null,
          secret: false,
        });
        bundle.databases.push({
          censusKey: "path:state:vault.db",
          root: "state",
          path: "vault.db",
          archivePath: "instance/databases/state/vault.db",
          bytes: 0,
          sha256: "",
          userVersion: 0,
        });
      },
    });
    const detail = JSON.stringify((await buildImportStatusResponse(getImport(id)!)).preview!.blockers[0].detail);
    expect(detail).toContain("1p.db:player_one_meta");
    expect(detail).toContain("state:vault.db");
  });

  it("refuses a newer build's backup as newer, not as damaged, when it lists a table this build does not know", async () => {
    const addUnknownTable = (bundle: InstanceBundle): void => {
      bundle.rows.push({
        censusKey: "table:1p.db:added_by_a_later_build",
        database: "1p.db",
        table: "added_by_a_later_build",
        archivePath: "instance/rows/1p.db/added_by_a_later_build.jsonl",
        columns: [],
        rowCount: 0,
        sha256: "",
        filter: null,
        secret: false,
      });
    };
    const newer = await previewed({
      editBundle: (bundle) => {
        bundle.sourceRuntimeVersion = "999.0.0";
        addUnknownTable(bundle);
      },
    });
    const preview = (await buildImportStatusResponse(getImport(newer)!)).preview!;
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual(["too_new"]);
    expect(preview.blockers[0].detail).toMatchObject({ instanceOnly: true, sourceRuntimeVersion: "999.0.0" });
    expect(preview.brings).toEqual([]);
    expect(() => planImportV7(newer, everything)).toThrow("the restore is blocked: too_new");
    const chosen: ImportResolutionV7 = { ...everything, selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] } };
    expect(planImportV7(newer, chosen).counts.create).toBe(1);

    // The same table from a build of this version is still a bundle to refuse.
    const same = await previewed({ editBundle: addUnknownTable });
    const checked = (await buildImportStatusResponse(getImport(same)!)).preview!;
    expect(checked.blockers.map((blocker) => blocker.code)).toEqual(["integrity"]);
    expect(JSON.stringify(checked.blockers[0].detail)).toContain("1p.db:added_by_a_later_build");
  });

  it("still refuses a newer build's bundle that claims secrets from parts that are not encrypted", async () => {
    const id = await previewed({
      editBundle: (bundle) => {
        bundle.sourceRuntimeVersion = "999.0.0";
        bundle.includesSecrets = true;
      },
    });
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview!;
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual(["too_new", "integrity"]);
    expect(JSON.stringify(preview.blockers[1].detail)).toContain("not encrypted");
  });

  it("refuses the secrets config key from a backup without secrets: a secret provider can run a program", async () => {
    const id = await previewed({
      config: {
        ui: { theme: "dark" },
        secrets: { providers: { "vault-cli": { source: "exec", command: "/usr/local/bin/vault-cli" } } },
      },
    });
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview!;
    expect(preview.blockers.map((blocker) => blocker.code)).toEqual(["integrity"]);
    expect(JSON.stringify(preview.blockers[0].detail)).toContain("config: secrets is secret");
  });

  it("refuses a bundle that says it carries secrets from parts that are not encrypted", async () => {
    const id = await previewed({
      editBundle: (bundle) => {
        bundle.includesSecrets = true;
      },
    });
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview!;
    expect(preview.summary.encrypted).toBe(false);
    expect(JSON.stringify(preview.blockers)).toContain("not encrypted");
  });
});

describe("what a full restore brings, and how it arrives", () => {
  const plugin = {
    entry: {
      censusKey: "path:cfg:extensions",
      root: "cfg" as const,
      path: "extensions/acme-tools/index.js",
      archivePath: "instance/files/cfg/extensions/acme-tools/index.js",
      bytes: 0,
      sha256: "",
      mode: 0o4755,
      secret: false,
    },
    content: "export default {};\n",
  };
  const config = {
    ui: { theme: "dark" },
    hooks: { enabled: true, token: "__REDACTED__", internal: { enabled: true } },
    mcp: { servers: { search: { command: "search-server" } } },
  };

  it("lists at most 200 of the stores the source left behind, and counts them all", async () => {
    const id = await previewed({
      editBundle: (bundle) => {
        bundle.unclassified = Array.from({ length: 250 }, (_, index) => `state:store-${index}`);
      },
    });
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview!;
    expect(preview.leftBehind).toHaveLength(200);
    expect(preview.leftBehind[0]).toBe("state:store-0");
    expect(preview.leftBehindCount).toBe(250);
  });

  it("lists the plugins, hooks and MCP servers, what the source left behind, and that the parts are not encrypted", async () => {
    const id = await previewed({
      config,
      extraFiles: [plugin],
      editBundle: (bundle) => {
        bundle.unclassified = ["state:mystery-store", "config:mystery"];
      },
    });
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview!;
    expect(preview.blockers).toEqual([]);
    expect(preview.summary.encrypted).toBe(false);
    expect(preview.leftBehind).toEqual(["state:mystery-store", "config:mystery"]);
    expect(preview.leftBehindCount).toBe(2);
    expect(preview.brings).toEqual([
      { kind: "plugins", count: 1, examples: ["acme-tools"], arrival: "paused" },
      { kind: "hooks", count: 2, examples: ["hooks.enabled", "hooks.internal.enabled"], arrival: "paused" },
      { kind: "mcpServers", count: 1, examples: ["search"], arrival: "live" },
    ]);
  });

  it("keeps the plugin aside and the hooks off until Go live, which puts them in place and restarts", async () => {
    const id = await previewed({ config, extraFiles: [plugin] });
    const plan = planImportV7(id, everything);
    await expect(
      startApply(id, { resolution: everything, planDigest: plan.planDigest }, { checks: previewOptions() }),
    ).resolves.toBeUndefined();
    await settledBackgroundWork(id);
    const status = await buildImportStatusResponse(getImport(id)!);
    expect(status.status, status.error ?? "").toBe("awaiting_restart");
    expect(status.hold?.items).toEqual(
      expect.arrayContaining([
        { kind: "installedCode", store: "plugins", name: "acme-tools" },
        { kind: "hooks", flags: ["enabled", "internal.enabled"] },
      ]),
    );
    // Not in the journal: the plugin waits beside the staging, without its setuid bit.
    const journal = JSON.parse(
      readFileSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH), "utf-8"),
    ) as PendingRestoreJournal;
    expect(JSON.stringify(journal)).not.toContain("acme-tools");
    const kept = join(stateDir(), heldCodeStagingDir(id), "extensions/acme-tools/index.js");
    expect(readFileSync(kept, "utf-8")).toBe(plugin.content);
    expect(statSync(kept).mode & 0o7777).toBe(0o755);

    const liveConfig: Record<string, unknown> = { hooks: { token: "target-hooks-token" } }; // secret-scan-ok: a test fixture
    await applyPendingRestore({
      runtimeVersion: VERSION,
      oldestMigrationRelease: async () => null,
      mergeConfig: async (stagedConfig, keys) => mergeStagedConfigKeys(liveConfig, stagedConfig, keys),
      log: quiet,
    });
    // The hooks arrive off; the target's own token stays.
    expect(liveConfig.hooks).toEqual({ enabled: false, token: "target-hooks-token", internal: { enabled: false } }); // secret-scan-ok: a test fixture
    expect(existsSync(join(stateDir(), "extensions/acme-tools"))).toBe(false);
    await (
      await reconcileRestoreAfterBoot({ reindexChatSearch: async () => {}, foldConfigured: async () => false })
    )?.rebuilds;

    const enableHooks = vi.fn(async (flags: ReadonlyArray<"enabled" | "internal.enabled">) => [...flags]);
    const requestRestart = vi.fn(async () => {});
    const live = await goLive(id, "operator", { enableHooks, requestRestart, startChannels: async () => {} }, at);
    expect(live.restarting).toBe(true);
    expect(requestRestart).toHaveBeenCalledWith(id);
    expect(enableHooks).toHaveBeenCalledWith(["enabled", "internal.enabled"]);
    expect(readFileSync(join(stateDir(), "extensions/acme-tools/index.js"), "utf-8")).toBe(plugin.content);
    expect(existsSync(join(stateDir(), heldCodeStagingDir(id)))).toBe(false);
    expect(existsSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH))).toBe(false);
  });
});

describe("safe writes and the rebuilds after the restart", () => {
  it("stages nothing through a link planted where the staging goes", async () => {
    const id = await previewed();
    const plan = planImportV7(id, everything);
    const outside = join(tmp, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(stateDir(), ".restore"));
    await startApply(id, { resolution: everything, planDigest: plan.planDigest }, { checks: previewOptions() });
    await settledBackgroundWork(id);
    // Refused, and not undone through the link either: the operator is told to look.
    expect(getImport(id)?.status).toBe("needs_attention");
    expect(getImport(id)?.error).toContain("passes through a link");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("forgets the source's Fold projects before it attaches this instance's own", async () => {
    const rec = createImportRecord("operator");
    updateImportStatus(rec.id, "awaiting_restart", {
      resolutionJson: JSON.stringify({
        entities: [
          { type: "workspace", targetId: "ws-1", operation: "create" },
          { type: "workspace", targetId: "ws-2", operation: "create" },
          { type: "memorySystem", targetId: "notes", operation: "create" },
        ],
      }),
    });
    mkdirSync(join(stateDir(), ".restore"), { recursive: true });
    writeFileSync(
      join(stateDir(), RESTORE_OUTCOME_PATH),
      JSON.stringify({
        v: 1,
        importId: rec.id,
        exportId: "exp1",
        ok: true,
        refused: null,
        detail: null,
        failedSteps: [],
        clearedMigrations: [],
        finishedAt: "2026-09-30T12:00:00.000Z",
      }),
    );
    const order: string[] = [];
    const reconciled = await reconcileRestoreAfterBoot({
      foldConfigured: async () => true,
      workspaceFoldBinding: (id) => (id === "ws-1" ? { foldProjectId: "source-project", foldSubdir: null } : null),
      forgetSourceFoldBindings: async (targets) => {
        order.push(`forget ${JSON.stringify(targets)}`);
      },
      attachWorkspaceFold: async (id) => {
        order.push(`attach ${id}`);
      },
      attachMemorySpacesFold: async (slugs) => {
        order.push(`spaces ${slugs.join(",")}`);
      },
      reindexChatSearch: async () => {},
    });
    await reconciled?.rebuilds;
    expect(order).toEqual(['forget {"workspaces":["ws-1"],"memorySpaces":["notes"]}', "attach ws-1", "spaces notes"]);
  });

  it("drops the hold of a restore the boot step refused, since nothing was put in place", async () => {
    const rec = createImportRecord("operator");
    updateImportStatus(rec.id, "awaiting_restart");
    mkdirSync(join(stateDir(), ".restore"), { recursive: true });
    writeFileSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH), "{}\n");
    writeFileSync(
      join(stateDir(), RESTORE_OUTCOME_PATH),
      JSON.stringify({
        v: 1,
        importId: rec.id,
        exportId: "exp1",
        ok: false,
        refused: "too_new",
        detail: "newer",
        failedSteps: [],
        clearedMigrations: [],
        finishedAt: "2026-09-30T12:00:00.000Z",
      }),
    );
    await reconcileRestoreAfterBoot();
    expect(getImport(rec.id)?.status).toBe("failed");
    expect(existsSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH))).toBe(false);
  });
});

describe("the hold marker is always released", () => {
  /** An import that restored and holds one scheduled task until Go live. */
  function heldImport(status: "applied" | "awaiting_restart" | "needs_attention" | "failed"): string {
    const rec = createImportRecord("operator");
    updateImportStatus(rec.id, status);
    patchRestoreState(rec.id, {
      hold: {
        importId: rec.id,
        createdAt: "2026-09-30T12:00:00.000Z",
        releasedAt: null,
        items: [{ kind: "scheduledTask", id: "task-1" }],
      },
    });
    return rec.id;
  }

  function writeMarker(importId: string | null): void {
    mkdirSync(join(stateDir(), ".restore"), { recursive: true });
    writeFileSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH), JSON.stringify(importId ? { importId } : {}));
  }

  const marker = () => existsSync(join(stateDir(), RESTORE_HOLD_MARKER_PATH));

  it("removes the marker again when the journal cannot be written, and keeps only what the appliers held", async () => {
    const id = await previewed();
    const plan = planImportV7(id, everything);
    // The journal's temporary file cannot be created, after the marker was written.
    mkdirSync(join(stateDir(), `${PENDING_RESTORE_JOURNAL_PATH}.tmp-${process.pid}`), { recursive: true });
    const requestRestart = vi.fn(async () => "restarting" as const);
    await startApply(
      id,
      { resolution: everything, planDigest: plan.planDigest },
      { requestRestart, now: at, checks: previewOptions() },
    );
    await settledBackgroundWork(id);
    const status = await buildImportStatusResponse(getImport(id)!);
    expect(status.status).toBe("needs_attention");
    expect(status.error).toContain("the restore could not be scheduled");
    expect(requestRestart).not.toHaveBeenCalled();
    expect(marker()).toBe(false);
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
    expect(existsSync(join(stateDir(), restoreStagingDir(id)))).toBe(false);
    // The scheduled task was applied, held, and waits for Go live; the channel
    // account named a staged config that never arrives.
    expect(status.hold?.items).toEqual([{ kind: "scheduledTask", id: "task-1", name: "Morning summary" }]);
    expect(jobs.get("task-1")?.enabled).toBe(false);

    const live = await goLive(id, "operator", { startChannels: async () => {} }, at);
    expect(live.enabled).toEqual([{ kind: "scheduledTask", id: "task-1", name: "Morning summary" }]);
    expect(jobs.get("task-1")?.enabled).toBe(true);
  });

  it("clears at boot a marker whose import is gone, failed or released, or that names none", async () => {
    for (const setup of [
      () => writeMarker(null),
      () => writeMarker("gone1"),
      () => writeMarker(heldImport("failed")),
      () => {
        const id = heldImport("applied");
        patchRestoreState(id, (state) => ({
          ...state,
          hold: state.hold ? { ...state.hold, releasedAt: "2026-09-30T13:00:00.000Z" } : null,
        }));
        writeMarker(id);
      },
    ]) {
      setup();
      await reconcileRestoreAfterBoot();
      expect(marker()).toBe(false);
    }
  });

  it("keeps a marker its import's hold still owns, and one whose journal is still pending", async () => {
    writeMarker(heldImport("applied"));
    await reconcileRestoreAfterBoot();
    expect(marker()).toBe(true);

    writeMarker("gone2");
    writeFileSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH), "{}");
    await reconcileRestoreAfterBoot();
    expect(marker()).toBe(true);
  });

  it("lets Go live release a restore whose restart left no outcome", async () => {
    const id = heldImport("awaiting_restart");
    writeMarker(id);
    await reconcileRestoreAfterBoot();
    expect(getImport(id)?.status).toBe("needs_attention");
    expect(marker()).toBe(true);
    const live = await goLive(id, "operator", { startChannels: async () => {} }, at);
    expect(live.failed).toEqual([]);
    expect(marker()).toBe(false);
  });

  it("fails the import and clears its marker when the boot step could not read the journal", async () => {
    const id = heldImport("awaiting_restart");
    writeMarker(id);
    writeFileSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH), "not json");
    const outcome = await applyPendingRestore({ runtimeVersion: VERSION, log: quiet });
    expect(outcome?.refused).toBe("invalid_journal");
    await reconcileRestoreAfterBoot();
    expect(getImport(id)?.status).toBe("failed");
    expect(marker()).toBe(false);
  });

  it("refuses to cancel an import that still holds anything, until Go live", async () => {
    setProcessPlayerOneAuthServiceForTest({
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "admin-browser"
          ? { id: "admin-1", username: "admin", role: "admin", createdAt: "2026-01-01T00:00:00.000Z", isSeedUser: true }
          : null,
    } as unknown as PlayerOneAuthService);
    try {
      const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
      registerBackupGatewayMethods(
        { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
        { platformVersion: "test" },
      );
      const adminClient = { connect: { scopes: ["operator.admin"], device: { id: "admin-browser" } } };
      const cancel = async (importId: string) => {
        const respond = vi.fn();
        await handlers.get("backup.import.cancel")!({ params: { importId }, respond, client: adminClient });
        return respond.mock.calls[0];
      };
      for (const status of ["applied", "needs_attention", "awaiting_restart"] as const) {
        const id = heldImport(status);
        const answer = await cancel(id);
        expect(answer?.[0], status).toBe(false);
        expect(answer?.[2]).toMatchObject({ code: "hold_unreleased" });
        expect(getImport(id)?.status).toBe(status);
      }
      const id = heldImport("needs_attention");
      await goLive(id, "operator", { startChannels: async () => {} }, at);
      expect((await cancel(id))?.[0]).toBe(true);
      expect(getImport(id)?.status).toBe("cancelled");
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
    }
  });

  it("refuses to cancel an applied import, which would undo nothing, and keeps it applied", async () => {
    setProcessPlayerOneAuthServiceForTest({
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "admin-browser"
          ? { id: "admin-1", username: "admin", role: "admin", createdAt: "2026-01-01T00:00:00.000Z", isSeedUser: true }
          : null,
    } as unknown as PlayerOneAuthService);
    try {
      const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
      registerBackupGatewayMethods(
        { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
        { platformVersion: "test" },
      );
      const adminClient = { connect: { scopes: ["operator.admin"], device: { id: "admin-browser" } } };
      const cancel = async (importId: string) => {
        const respond = vi.fn();
        await handlers.get("backup.import.cancel")!({ params: { importId }, respond, client: adminClient });
        return respond.mock.calls[0];
      };
      // Applied and live: nothing holds it any more, and cancelling would put nothing back.
      const live = heldImport("applied");
      await goLive(live, "operator", { startChannels: async () => {} }, at);
      // An applied restore that never held anything.
      const plain = createImportRecord("operator").id;
      updateImportStatus(plain, "applied");
      for (const id of [live, plain]) {
        const answer = await cancel(id);
        expect(getImport(id)?.status).toBe("applied");
        expect(answer?.[0]).toBe(false);
        expect(answer?.[2]).toMatchObject({
          code: "already_applied",
          message: expect.stringMatching(/nothing to cancel/),
        });
        expect(listAudit(10, 0, { action: "import.cancel", targetId: id })).toEqual([]);
      }
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
    }
  });
});

describe("what a stopped full restore left here", () => {
  const holding = (example: string): FreshCheckResult => ({
    fresh: false,
    checkedAt: "2026-09-30T12:00:00.000Z",
    findings: [{ area: { kind: "entity", entityType: "chat" }, count: 1, examples: [example] }],
  });

  beforeEach(() => {
    statusFreshCheck.answer = async () => holding("Quarterly plan");
  });
  afterEach(() => {
    statusFreshCheck.answer = null;
  });

  const left = async (id: string) => (await buildImportStatusResponse(getImport(id)!)).stoppedRestoreLeft;

  async function applyWhole(id: string): Promise<void> {
    const plan = planImportV7(id, everything);
    await startApply(
      id,
      { resolution: everything, planDigest: plan.planDigest },
      { requestRestart: async () => "restarting" as const, now: at, checks: previewOptions() },
    );
    await settledBackgroundWork(id);
  }

  /** A full restore whose items were saved, but whose restart could not be scheduled. */
  async function stoppedBeforeRestart(): Promise<string> {
    const id = await previewed();
    mkdirSync(join(stateDir(), `${PENDING_RESTORE_JOURNAL_PATH}.tmp-${process.pid}`), { recursive: true });
    await applyWhole(id);
    expect(getImport(id)?.status).toBe("needs_attention");
    return id;
  }

  it("is the items when the restart could not be scheduled", async () => {
    expect(await left(await stoppedBeforeRestart())).toBe("items");
  });

  it("is the items when the boot step refused the rest", async () => {
    const id = await previewed();
    await applyWhole(id);
    expect(await left(id)).toBeUndefined();
    writeFileSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH), "not json");
    await applyPendingRestore({ runtimeVersion: VERSION, log: quiet });
    await reconcileRestoreAfterBoot();
    expect(getImport(id)?.status).toBe("failed");
    expect(await left(id)).toBe("items");
  });

  it("is most of the backup when only some steps failed after the restart", async () => {
    const id = await previewed();
    await applyWhole(id);
    const outcome = await applyPendingRestore({
      runtimeVersion: VERSION,
      oldestMigrationRelease: async () => null,
      mergeConfig: async () => {
        throw new Error("config is read-only");
      },
      log: quiet,
    });
    expect(outcome?.failedSteps.map((step) => step.kind)).toEqual(["mergeConfig"]);
    const reconciled = await reconcileRestoreAfterBoot({
      reindexChatSearch: async () => {},
      foldConfigured: async () => false,
    });
    await reconciled?.rebuilds;
    expect(getImport(id)?.status).toBe("needs_attention");
    expect(await left(id)).toBe("most");
  });

  it("is not known when a restart cut the apply short and a project it created stayed", async () => {
    statusFreshCheck.answer = () => checkFresh({ ...world(), projects: () => listProjects() });
    const id = createImportRecord("operator").id;
    patchRestoreState(id, { phase: "applying", fullRestoreBegan: true });
    updateImportStatus(id, "applying");
    settleInterruptedImports();
    expect(getImport(id)?.status).toBe("needs_attention");
    // Nothing stayed: another full restore can start here.
    expect(await left(id)).toBeUndefined();
    createProject({ name: "Studio" });
    expect(await left(id)).toBe("unknown");
  });

  it("is not known when the restart's outcome was not recorded", async () => {
    const id = await previewed();
    await applyWhole(id);
    rmSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH));
    await reconcileRestoreAfterBoot();
    expect(getImport(id)?.status).toBe("needs_attention");
    expect(await left(id)).toBe("unknown");
  });

  it("is not said when an undone restore left this instance empty", async () => {
    statusFreshCheck.answer = () => checkFresh(world());
    const id = await previewed({ tamperLogo: true });
    await applyWhole(id);
    expect(getImport(id)?.status).toBe("failed");
    expect(await left(id)).toBeUndefined();
  });

  it("leaves out the chat and set-up an agent's restore may stand beside, and nothing for the page's", async () => {
    const asked: Array<FreshCheckOwnTraces | undefined> = [];
    statusFreshCheck.answer = async (ownTraces) => {
      asked.push(ownTraces);
      return holding("Quarterly plan");
    };
    for (const startedBySessionKey of [undefined, "agent:main:aa:restore"]) {
      const id = createImportRecord("operator").id;
      if (startedBySessionKey) {
        setImportStartedBySessionKeyIfUnset(id, startedBySessionKey);
      }
      patchRestoreState(id, { fullRestoreBegan: true });
      updateImportStatus(id, "failed");
      expect(await left(id)).toBe("unknown");
    }
    expect(asked).toEqual([undefined, { chatSessionKey: "agent:main:aa:restore", allowSetupTraces: true }]);
  });

  it("sends a restore an agent started back to its chat while that chat can try again, and only then", async () => {
    const status = async (id: string) => await buildImportStatusResponse(getImport(id)!);
    const stopped = (startedBySessionKey?: string) => {
      const id = createImportRecord("operator").id;
      if (startedBySessionKey) {
        setImportStartedBySessionKeyIfUnset(id, startedBySessionKey);
      }
      patchRestoreState(id, { fullRestoreBegan: true });
      updateImportStatus(id, "failed");
      return id;
    };
    const byAgent = stopped("agent:main:aa:restore");
    const byPage = stopped();
    expect(await status(byAgent)).toMatchObject({ stoppedRestoreLeft: "unknown" });
    expect(await status(byAgent)).not.toHaveProperty("tryAgainInChat");
    statusFreshCheck.answer = async () => ({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });
    const answer = await status(byAgent);
    expect(answer.tryAgainInChat).toBe(true);
    expect(JSON.stringify(answer)).not.toContain("aa:restore");
    expect(await status(byPage)).not.toHaveProperty("tryAgainInChat");
    // Chosen items never began a full restore.
    patchRestoreState(byAgent, { fullRestoreBegan: undefined });
    expect(await status(byAgent)).not.toHaveProperty("tryAgainInChat");
  });

  it("runs one check for callers that ask at the same time, and a new one afterwards", async () => {
    const id = await stoppedBeforeRestart();
    const answer = vi.fn(async () => holding("Quarterly plan"));
    statusFreshCheck.answer = answer;
    expect(await Promise.all([left(id), left(id), left(id)])).toEqual(["items", "items", "items"]);
    expect(answer).toHaveBeenCalledTimes(1);
    await left(id);
    expect(answer).toHaveBeenCalledTimes(2);
  });

  it("reaches an agent through backup_status", async () => {
    const id = await stoppedBeforeRestart();
    const result = await createBackupStatusTool().execute("call-stopped", { importId: id });
    const text = (result as { content: Array<{ text: string }> }).content[0].text;
    expect((JSON.parse(text) as BackupStatusToolOutput).imports[0].stoppedRestoreLeft).toBe("items");
  });

  it("is not said while another full restore could start here, or when that can't be checked", async () => {
    const id = await stoppedBeforeRestart();
    statusFreshCheck.answer = async () => ({ fresh: true, checkedAt: "2026-09-30T12:00:00.000Z" });
    expect(await left(id)).toBeUndefined();
    statusFreshCheck.answer = async () => holding(UNREADABLE_STORE_EXAMPLE);
    expect(await left(id)).toBeUndefined();
    statusFreshCheck.answer = async () => {
      throw new Error("the store is locked");
    };
    expect(await left(id)).toBeUndefined();
  });

  it("is not said for chosen items", async () => {
    const id = await previewed({ inUse: true });
    const chosen: ImportResolutionV7 = { ...everything, selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] } };
    await startApply(id, { resolution: chosen, planDigest: planImportV7(id, chosen).planDigest });
    await settledBackgroundWork(id);
    expect(getImport(id)?.status).toBe("applied");
    updateImportStatus(id, "needs_attention");
    expect(await left(id)).toBeUndefined();
  });
});

describe("the staging of applied imports", () => {
  it("is deleted by the applied-staging sweep when an earlier applied import left it, and only then", async () => {
    const staged = (status: "applied" | "failed" | "needs_attention" | "previewed") => {
      const id = createImportRecord("operator").id;
      writeFileSync(join(importStagingDir(id), "left-behind.bin"), "parts and extracted entries");
      updateImportStatus(id, status);
      return id;
    };
    const applied = staged("applied");
    const kept = (["failed", "needs_attention", "previewed"] as const).map((status) => staged(status));
    expect(listAppliedImportsWithStaging()).toEqual([applied]);
    expect(await runAppliedStagingSweep()).toBe(1);
    expect(existsSync(importStagingPath(applied))).toBe(false);
    expect(getImport(applied)?.status).toBe("applied");
    for (const id of kept) {
      expect(existsSync(join(importStagingPath(id), "left-behind.bin")), getImport(id)?.status).toBe(true);
    }
    // Marked cleared: the next pass has nothing to do, and the record still says what happened.
    expect(listAppliedImportsWithStaging()).toEqual([]);
    expect(await runAppliedStagingSweep()).toBe(0);
    expect(getImport(applied)?.status).toBe("applied");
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

describe("the Finish checklist after a backup made without secrets", () => {
  const omittedWith = (secretStores: string[]) =>
    buildFinishChecklist({
      importId: "imp-1",
      held: [],
      includesSecrets: false,
      omitted: { vaultItems: [], secretStores },
    });

  it("says once that the A2A identity and the share link secret stayed behind, and sends the operator to Sharing (sharing ruling 7)", () => {
    for (const stores of [
      ["path:state:a2a/identity.json"],
      ["path:state:sharing/link-secret"],
      ["path:state:a2a/identity.json", "path:state:sharing/link-secret"],
    ]) {
      const items = omittedWith(stores);
      const sharing = items.filter((item) => item.kind === "rePairA2a");
      expect(sharing, stores.join()).toHaveLength(1);
      expect(sharing[0]).toMatchObject({ link: "/admin/agent-sharing", done: false });
      expect(sharing[0]?.detail).toContain("without secrets");
      // These are not provider accounts: the catch-all line stays away.
      expect(
        items.map((item) => item.kind),
        stores.join(),
      ).not.toContain("reconnectAccount");
    }
  });

  it("says nothing about sharing when the identity travelled, and still asks to reconnect accounts that stayed behind", () => {
    const items = omittedWith(["path:state:credentials"]);
    expect(items.map((item) => item.kind)).toEqual(["reconnectAccount", "reindexing"]);
  });
});

describe("an agent's import of a full backup", () => {
  const planFor = (importId: string, input: Parameters<typeof planWithLiveDependencies>[1] = {}) =>
    planWithLiveDependencies(importId, input, { freshSources: world({ inUse: true }) });

  it("merges into an instance in use with no choices: the instance part is left out for it", async () => {
    const id = await previewed({ inUse: true });
    const planned = await planFor(id, { collisions: "skip" });
    expect(planned.plan.counts.create).toBe(1);
    expect(planned.resolution.selection).toEqual({ mode: "all", except: [INSTANCE_ENTITY_KEY] });
    await applyPlanned({
      importId: id,
      resolution: planned.resolution,
      planDigest: planned.plan.planDigest,
      includesSecrets: planned.includesSecrets, // secret-scan-ok: a flag name, not a credential
      actor: "agent:main",
    });
    await settledBackgroundWork(id);
    expect(getImport(id)?.status).toBe("applied");
    expect(jobs.get("task-1")?.enabled).toBe(false);
    // A merge: nothing of this instance's own was staged, and no restart is pending.
    expect(existsSync(join(stateDir(), PENDING_RESTORE_JOURNAL_PATH))).toBe(false);
  });

  it("refuses a choice naming the instance part, however it is spelled, with a remedy that names no page", async () => {
    const id = await previewed({ inUse: true });
    const choices = [
      { select: [INSTANCE_ENTITY_KEY, "scheduledTask:task-1"] },
      { select: [" Instance:instance"] },
      { select: ["INSTANCE:other"] },
      { entityIdMap: { [INSTANCE_ENTITY_KEY]: "instance" } },
      { entityIdMap: { "agent:a1": "instance:instance" } },
    ];
    for (const choice of choices) {
      let refusal: unknown;
      try {
        await planFor(id, choice);
      } catch (error) {
        refusal = error;
      }
      expect(refusal, JSON.stringify(choice)).toBeInstanceOf(AgentImportRefusal);
      expect(remedyFor(refusal)).toMatch(/import_plan again without naming the instance part/);
    }
    expect(getImport(id)?.status).toBe("previewed");
  });

  it("leaves out a hand-made archive's instance entity whatever its id", async () => {
    const id = await previewed({ inUse: true, instanceId: "x" });
    const planned = await planFor(id);
    expect(planned.resolution.selection).toEqual({ mode: "all", except: ["instance:x"] });
    expect(planned.plan.counts.create).toBe(1);
  });

  it("never plans a hand-made instance entity a chosen item names as a dependency", async () => {
    const id = await previewed({ inUse: true, instanceId: "x", taskDeps: ["instance:x"] });
    const planned = await planFor(id, { select: ["scheduledTask:task-1"] });
    expect(planned.plan.counts.create).toBe(1);
  });

  it("refuses an except key that is not an item in the backup, naming it, so nothing is left out silently", async () => {
    const id = await previewed({ inUse: true });
    for (const key of ["scheduledTask", "scheduledTask:*", "scheduledTask:nope", " scheduledTask:task-1"]) {
      let refusal: unknown;
      try {
        await planFor(id, { except: [key] });
      } catch (error) {
        refusal = error;
      }
      expect(refusal, key).toBeInstanceOf(AgentImportRefusal);
      expect((refusal as AgentImportRefusal).code).toBe("invalid_choice");
      expect((refusal as Error).message).toContain(JSON.stringify(key));
      expect(remedyFor(refusal)).toMatch(/except key/);
    }
    // An item's exact key leaves it out, and changes the plan.
    const all = await planFor(id);
    const without = await planFor(id, { except: ["scheduledTask:task-1"] });
    expect(without.plan.planDigest).not.toBe(all.plan.planDigest);
    expect(without.resolution.selection).toEqual({
      mode: "all",
      except: ["scheduledTask:task-1", INSTANCE_ENTITY_KEY],
    });
    expect(getImport(id)?.status).toBe("previewed");
    // An import with no preview is not told its keys are wrong.
    let unknown: unknown;
    try {
      await planFor("no-such-import", { except: ["scheduledTask"] });
    } catch (error) {
      unknown = error;
    }
    expect((unknown as { code?: string }).code).toBe("not_found");
  });

  it("gives every refusal a remedy naming a tool, never a page, a path or a link", () => {
    const codes = [
      "instance_not_applied",
      "invalid_choice",
      "not_previewed",
      "not_found",
      "busy",
      "plan_changed",
      "invalid_resolution",
      "chat_project_unknown",
      "passphrase_required",
      "wrong_passphrase",
      "missing_parts",
      "foreign_part",
      "not_fresh",
      "too_new",
      "integrity",
      "",
    ];
    for (const code of codes) {
      const remedy = remedyFor(Object.assign(new Error("refused"), { code }));
      expect(remedy, code).not.toMatch(/page|\/|http/i);
      expect(remedy, code).toMatch(/backup_status|import_plan|import_apply|import_archive|import_unlock/);
    }
    // The old fixed text is gone for a blocker: it now names the blocker.
    expect(remedyFor(Object.assign(new Error("the restore is blocked: too_new"), { code: "too_new" }))).toContain(
      "too_new",
    );
    expect(remedyFor(new Error("import_not_previewed"))).toMatch(/preview has not finished/);
    // A discarded or applied import is not told to wait for a preview.
    const cancelled = Object.assign(new Error("import not previewed: cancelled"), { code: "not_previewed" });
    expect(remedyFor(cancelled)).toMatch(/cancelled/);
    expect(remedyFor(cancelled)).not.toMatch(/preview has not finished/);
    // A failed one may have left this Arc unable to take the whole backup: that is read before anything is staged.
    const failed = Object.assign(new Error("import not previewed: failed"), { code: "not_previewed" });
    const failedRemedy = remedyFor(failed);
    expect(failedRemedy).toBe(
      "The import is failed, not previewed, so it cannot be planned: read it with backup_status first. If stoppedRestoreLeft is set, this Arc refuses the whole backup, so tell the user it needs a new, empty Arc. If not, stage the backup again with import_archive if it is still wanted.",
    );
    expect(failedRemedy).not.toMatch(/page|\/|http/i);
  });
});

describe("an agent organises an import on arrival", () => {
  const P1 = "0f1e2d3c-0000-4000-8000-000000000001";
  const P2 = "0f1e2d3c-0000-4000-8000-000000000002";
  const P3 = "0f1e2d3c-0000-4000-8000-000000000003";
  const refusalOf = (run: () => unknown): AgentImportRefusal | undefined => {
    try {
      run();
    } catch (error) {
      return error instanceof AgentImportRefusal ? error : undefined;
    }
    return undefined;
  };
  const asyncRefusalOf = async (run: () => Promise<unknown>): Promise<AgentImportRefusal | undefined> => {
    try {
      await run();
    } catch (error) {
      return error instanceof AgentImportRefusal ? error : undefined;
    }
    return undefined;
  };
  const inUsePlan = (importId: string, input: Parameters<typeof planWithLiveDependencies>[1]) =>
    planWithLiveDependencies(importId, input, { freshSources: world({ inUse: true }) });

  it("takes a rule per kind over the default, and keeps every chat", async () => {
    const id = await previewed({ inUse: true });
    const planned = await inUsePlan(id, {
      collisions: "skip",
      collisionsByType: { " ScheduledTask": "overwrite" },
    });
    expect(planned.resolution.collisionExceptions).toEqual({ "scheduledTask:task-1": "overwrite" });
    expect(planned.organisation.clash).toEqual({ byDefault: "skip", byKind: { scheduledTask: "overwrite" } });
  });

  it("refuses a rule that would replace a chat, names the instance part or a kind the backup lacks", async () => {
    const id = await previewed({ inUse: true });
    for (const kind of ["chat", " Chat", "CHAT"]) {
      // The fixture holds no chat, yet the rule is refused before the kind is looked up.
      expect(
        (await asyncRefusalOf(() => inUsePlan(id, { collisionsByType: { [kind]: "overwrite" } })))?.code,
        kind,
      ).toBe("invalid_choice");
    }
    expect((await asyncRefusalOf(() => inUsePlan(id, { collisionsByType: { Instance: "skip" } })))?.code).toBe(
      "instance_not_applied",
    );
    expect((await asyncRefusalOf(() => inUsePlan(id, { collisionsByType: { widget: "skip" } })))?.code).toBe(
      "invalid_choice",
    );
    expect((await asyncRefusalOf(() => inUsePlan(id, { collisionsByType: { scheduledTask: "replace" } })))?.code).toBe(
      "invalid_choice",
    );
  });

  it("names a new project only for one the backup holds, with a printable name no project here or new one has", async () => {
    const id = await previewed({
      inUse: true,
      projects: [
        { sourceId: P1, name: "Old work" },
        { sourceId: P2, name: "Side" },
      ],
    });
    const refused = async (projectNames: Record<string, string>, projectIdMap?: Record<string, string>) =>
      (await asyncRefusalOf(() => inUsePlan(id, { projectNames, ...(projectIdMap ? { projectIdMap } : {}) })))?.code;
    expect(await refused({ nope: "Work" })).toBe("invalid_choice");
    expect(await refused({ [P1]: "Work" }, { [P1]: DEFAULT_PROJECT_ID })).toBe("invalid_choice");
    for (const name of ["", "  ", "Two\nlines", "bidi\u202Ename", "***", "x".repeat(81)]) {
      expect(await refused({ [P1]: name }), JSON.stringify(name)).toBe("invalid_choice");
    }
    expect(await refused({ [P1]: DEFAULT_PROJECT_NAME.toUpperCase() })).toBe("invalid_choice");
    // Full-width letters read the same on the card, so they clash too.
    expect(await refused({ [P1]: `\uFF24${DEFAULT_PROJECT_NAME.slice(1)}` })).toBe("invalid_choice");
    expect(await refused({ [P1]: "Same", [P2]: "same" })).toBe("invalid_choice");
    const planned = await inUsePlan(id, { projectNames: { [P1]: "  Work from server1 " } });
    expect(planned.resolution.projectCreateNames).toEqual({ [P1]: "Work from server1" });
  });

  it("gives a new digest for any changed choice, so a card answered on the old plan is refused at apply", async () => {
    const id = await previewed({ inUse: true, projects: [{ sourceId: P1, name: "Old work" }] });
    const digests = (
      await Promise.all([
        inUsePlan(id, {}),
        inUsePlan(id, { collisionsByType: { scheduledTask: "overwrite" } }),
        inUsePlan(id, { projectNames: { [P1]: "New name" } }),
        inUsePlan(id, { collisions: "overwrite" }),
        inUsePlan(id, { exceptKinds: ["cron"] }),
      ])
    ).map((planned) => planned.plan.planDigest);
    expect(new Set(digests).size).toBe(5);
  });

  it("reads where projects go from the plan's outcome, a match by name included", () => {
    getOrchestrationDb()
      .prepare("INSERT INTO workspaces (id, slug, name, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)")
      .run("w1", "w1", "Renamed here", "2026-12-07T00:00:00Z", "2026-12-07T00:00:00Z");
    const organisation = organisationOf({
      planned: {
        response: {} as never,
        operations: [
          { sourceKey: "chat:c1", operation: "create", targetId: "c1" },
          { sourceKey: "workspace:w1", operation: "overwrite", targetId: "w1" },
        ],
        projects: [
          { sourceProjectId: P1, targetProjectId: DEFAULT_PROJECT_ID, create: false },
          { sourceProjectId: P2, targetProjectId: P2, create: true },
          { sourceProjectId: P3, targetProjectId: P3, create: true },
        ],
        fullRestore: false,
        flowScheduleCount: 0,
        activeJobCount: 0,
      },
      resolution: { ...everything, projectCreateNames: { [P3]: "Chosen" } },
      diff: [
        { type: "chat", id: "c1", name: "Chat", action: "new" },
        { type: "workspace", id: "w1", name: "Old name", action: "collision" },
        { type: "instance", id: "instance", name: "This instance", action: "new" },
      ] as Parameters<typeof organisationOf>[0]["diff"],
      projects: new Map([
        [P1, "Default project"],
        [P2, "Side"],
        [P3, "Third"],
      ]),
      byKind: {},
    });
    expect(organisation.projects).toEqual([
      { from: "Default project", to: DEFAULT_PROJECT_NAME, isNew: false },
      { from: "Side", to: "Side", isNew: true },
      { from: "Third", to: "Chosen", isNew: true },
    ]);
    expect(organisation.kindsLeftOut).toEqual(["instance"]);
    // The workspace lost is the one here, by the name it has here.
    expect(organisation.replaced).toEqual([{ kind: "workspace", name: "Renamed here", incoming: "Old name" }]);
  });

  it("names chats as not brought unless the kind filter's own line already counts them", () => {
    const leftOut = (excludedChatKinds: Record<string, number> | undefined) =>
      organisationOf({
        planned: {
          response: { excludedChatKinds } as never,
          operations: [{ sourceKey: "scheduledTask:task-1", operation: "create", targetId: "task-1" }],
          projects: [],
          fullRestore: false,
          flowScheduleCount: 0,
          activeJobCount: 0,
        },
        resolution: { ...everything, exceptChatKinds: ["cron"] },
        diff: [
          { type: "chat", id: "c1", name: "Chat", action: "new" },
          { type: "scheduledTask", id: "task-1", name: "Task", action: "new" },
        ] as Parameters<typeof organisationOf>[0]["diff"],
        projects: new Map(),
        byKind: {},
      }).kindsLeftOut;
    // The filter asked for, but it left nothing out: the chats are still named.
    expect(leftOut(undefined)).toEqual(["chat"]);
    expect(leftOut({ cron: 0 })).toEqual(["chat"]);
    // The filter's line counts them: not named twice.
    expect(leftOut({ cron: 3 })).toEqual([]);
  });

  it("refuses two new projects of one name, chosen or the backup's own, or one named like a project here", () => {
    const projects = new Map([
      [P1, "Work"],
      [P2, "Side"],
    ]);
    const created = [
      { sourceProjectId: P1, create: true },
      { sourceProjectId: P2, create: true },
    ];
    const refusal = (names: Record<string, string>) =>
      refusalOf(() => checkNewProjectNames(created, { ...everything, projectCreateNames: names }, projects))?.code;
    expect(refusal({ [P2]: "work" })).toBe("invalid_choice");
    expect(refusal({ [P2]: "\uFF37ork" })).toBe("invalid_choice");
    expect(refusal({ [P1]: DEFAULT_PROJECT_NAME })).toBe("invalid_choice");
    expect(refusal({ [P2]: "Other" })).toBeUndefined();
  });

  it("refuses a new name for the backup's Default Project, which the plan puts into this one by its built-in id", () => {
    const projects = new Map([
      [DEFAULT_PROJECT_ID, "Default Project"],
      [P2, "G1 Infrastructure"],
    ]);
    const planned = [
      { sourceProjectId: DEFAULT_PROJECT_ID, create: false },
      { sourceProjectId: P2, create: true },
    ];
    const refusal = refusalOf(() =>
      checkNewProjectNames(
        planned,
        { ...everything, projectCreateNames: { [DEFAULT_PROJECT_ID]: "server1 import gate A" } },
        projects,
      ),
    );
    expect(refusal?.code).toBe("invalid_choice");
    expect(refusal?.message).toContain("projectIdMap");
    expect(refusal?.message).toContain("“server1 import gate A”");
    expect(remedyFor(refusal)).toMatch(/import_plan again/);
    // The project the plan does make keeps its chosen name.
    expect(
      refusalOf(() =>
        checkNewProjectNames(
          planned,
          { ...everything, projectCreateNames: { [P2]: "server1 import gate A G1" } },
          projects,
        ),
      ),
    ).toBeUndefined();
  });
  it("matches a backup project whose name matches exactly one project here, unless projectIdMap or projectNames overrides it", async () => {
    const liveWork = createProject({ name: "Work" });
    const liveOther = createProject({ name: "Other" });
    const id = await previewed({
      inUse: true,
      projects: [{ sourceId: P1, name: " work " }],
      memberships: [{ sourceProjectId: P1, entityType: "scheduled_task", sourceEntityId: "task-1" }],
    });

    // Without projectIdMap or projectNames, the single same-name project here is matched automatically.
    const matched = await planWithLiveDependencies(id, {}, { freshSources: world({ inUse: true }) });
    expect(matched.plan.warnings).toEqual([]);
    expect(matched.plan.createdProjects).toEqual([]);
    expect(matched.organisation.projects).toEqual([
      { from: " work ", to: liveWork.name, isNew: false, matchedByName: true },
    ]);

    // Explicit projectIdMap always wins (even over a same-name match), and produces its own digest.
    const explicitSame = await planWithLiveDependencies(
      id,
      { projectIdMap: { [P1]: liveWork.id } },
      { freshSources: world({ inUse: true }) },
    );
    expect(explicitSame.plan.warnings).toEqual([]);
    expect(explicitSame.organisation.projects).toEqual([{ from: " work ", to: liveWork.name, isNew: false }]);
    expect(explicitSame.plan.planDigest).not.toBe(matched.plan.planDigest);

    const explicitTarget = await planWithLiveDependencies(
      id,
      { projectIdMap: { [P1]: liveOther.id } },
      { freshSources: world({ inUse: true }) },
    );
    expect(explicitTarget.plan.warnings).toEqual([]);
    expect(explicitTarget.plan.createdProjects).toEqual([]);
    expect(explicitTarget.organisation.projects).toEqual([{ from: " work ", to: liveOther.name, isNew: false }]);

    // Explicit projectNames creates a new project under the chosen name instead of matching by name.
    const created = await planWithLiveDependencies(
      id,
      { projectNames: { [P1]: "Work from server1" } },
      { freshSources: world({ inUse: true }) },
    );
    expect(created.plan.warnings).toEqual([]);
    expect(created.plan.createdProjects).toEqual([P1]);
    expect(created.organisation.projects).toEqual([{ from: " work ", to: "Work from server1", isNew: true }]);

    // The confirm card lists the same-name mapping in the tool's words, covered by the plan digest.
    const applyTool = createImportApplyTool(
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        platformVersion: VERSION,
      },
      { freshSources: world({ inUse: true }) },
    );
    const cardResult = (await applyTool.execute("call-same-name", { importId: id })).details as {
      status?: string;
      card?: { summary?: string; data?: { planDigest?: string } };
    };
    expect(cardResult.status).toBe("needs_confirmation");
    expect(cardResult.card?.summary).toContain("Projects: \u201Cwork\u201D \u2192 \u201CWork\u201D (same name).");
    expect(cardResult.card?.data?.planDigest).toBe(matched.plan.planDigest);
  });

  it("leaves a backup project unmapped with a warning naming the candidates when two or more projects here share its name", async () => {
    const first = createProject({ name: "Work" });
    const secondId = "0f1e2d3c-0000-4000-8000-000000000099";
    const now = new Date().toISOString();
    getPlayerOneDb()
      .prepare(
        `INSERT INTO projects (id, name, description, avatar_kind, avatar_value, allowed_pools_json, default_pool_id, created_at, updated_at)
         VALUES (?, ?, NULL, 'default', NULL, NULL, NULL, ?, ?)`,
      )
      .run(secondId, "work", now, now);

    const id = await previewed({
      inUse: true,
      projects: [{ sourceId: P1, name: "Work" }],
      memberships: [{ sourceProjectId: P1, entityType: "scheduled_task", sourceEntityId: "task-1" }],
    });

    const ambiguous = await planWithLiveDependencies(id, {}, { freshSources: world({ inUse: true }) });
    expect(ambiguous.plan.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unmapped_project",
          sourceProjectId: P1,
          sourceName: "Work",
          blocking: true,
          candidateProjects: expect.arrayContaining([
            { id: first.id, name: "Work" },
            { id: secondId, name: "work" },
          ]),
        }),
      ]),
    );

    // An explicit choice resolves the ambiguous match either way.
    const resolvedMap = await planWithLiveDependencies(
      id,
      { projectIdMap: { [P1]: first.id } },
      { freshSources: world({ inUse: true }) },
    );
    expect(resolvedMap.plan.warnings).toEqual([]);
    expect(resolvedMap.organisation.projects).toEqual([{ from: "Work", to: "Work", isNew: false }]);

    const resolvedCreate = await planWithLiveDependencies(
      id,
      { projectNames: { [P1]: "Work (server1)" } },
      { freshSources: world({ inUse: true }) },
    );
    expect(resolvedCreate.plan.warnings).toEqual([]);
    expect(resolvedCreate.plan.createdProjects).toEqual([P1]);
    expect(resolvedCreate.organisation.projects).toEqual([{ from: "Work", to: "Work (server1)", isNew: true }]);
  });
});

describe("Import chosen items on the page leaves out every instance entity", () => {
  it("plans a hand-made instance:x as nothing, chosen whole or named as a dependency", async () => {
    const id = await previewed({ inUse: true, instanceId: "x", taskDeps: ["instance:x"] });
    for (const selection of [
      { mode: "all" as const, except: [INSTANCE_ENTITY_KEY] },
      { mode: "all" as const, except: [] },
      { mode: "some" as const, ids: ["scheduledTask:task-1"] },
      { mode: "some" as const, ids: ["scheduledTask:task-1", "instance:x"] },
    ]) {
      const { response, operations } = planImportV7WithOperations(id, { ...everything, selection });
      expect(response.counts.create, JSON.stringify(selection)).toBe(1);
      expect(operations.filter((entity) => entity.sourceKey.startsWith("instance:"))).toEqual([]);
    }
  });

  it("keeps the instance part itself in a full restore's selection and leaves any other instance entity out", () => {
    const diff = [
      { type: "instance", id: "instance", name: "This instance", action: "new" },
      { type: "instance", id: "x", name: "Other", action: "new" },
      { type: "scheduledTask", id: "task-1", name: "Morning summary", action: "new" },
    ] as Parameters<typeof resolveV7Resolution>[1];
    const resolved = resolveV7Resolution(everything, diff);
    expect(resolved.selectedEntityKeys).toEqual([INSTANCE_ENTITY_KEY, "scheduledTask:task-1"]);
    const chosen = resolveV7Resolution(
      { ...everything, selection: { mode: "some", ids: ["instance:x", "scheduledTask:task-1"] } },
      diff,
    );
    expect(chosen.selectedEntityKeys).toEqual(["scheduledTask:task-1"]);
  });
});

describe("discarding an import", () => {
  const cancelTool = () =>
    createImportCancelTool({ agentId: "main", sessionKey: "agent:main:main", platformVersion: "test" });
  const runCancel = async (importId: string) =>
    (await cancelTool().execute("call-1", { importId })).details as Record<string, unknown>;

  it("deletes the staged parts for an agent with no card, keeps the record as cancelled, and audits the agent and its chat", async () => {
    const id = await previewed({ inUse: true });
    expect(existsSync(importStagingPath(id))).toBe(true);
    const result = await runCancel(id);
    expect(result).toMatchObject({ status: "cancelled", importId: id });
    expect(existsSync(importStagingPath(id))).toBe(false);
    expect(getImport(id)?.status).toBe("cancelled");
    expect(forgotten).toContain(id);
    const [row] = listAudit(10, 0, { action: "import.cancel", targetId: id });
    expect(row).toMatchObject({ actor: "agent:main" });
    expect(JSON.stringify(row)).toContain("agent:main:main");
    // A cancelled import is not applied after all: the apply refuses it cleanly.
    await expect(
      applyPlanned({
        importId: id,
        resolution: everything,
        planDigest: "x",
        includesSecrets: false, // secret-scan-ok: a flag name, not a credential
        actor: "agent:main",
      }),
    ).rejects.toThrow("import_not_previewed");
  });

  it("refuses an agent while the import is checked, applied, held or fed by a pull, and deletes nothing", async () => {
    const checking = await previewed({ inUse: true });
    updateImportStatus(checking, "previewing");
    const applying = await previewed({ inUse: true });
    updateImportStatus(applying, "applying");
    const pulled = await previewed({ inUse: true });
    putPull({
      importId: pulled,
      createdAt: Date.now(),
      createdBy: "operator",
      origin: "https://old.example",
      sourcePeerId: "peer-1",
      exportId: "exp1",
      keyId: "key-1",
      signingKey: "00",
      claim: "claim-1",
      state: "pulling",
    });
    for (const [id, refusal] of [
      [checking, "import_busy"],
      [applying, "import_busy"],
      [pulled, "pull_running"],
    ] as const) {
      const outcome = await discardImport({ importId: id, actor: "agent:main", onlyWhenIdle: true });
      expect(outcome, id).toMatchObject({ ok: false, refusal });
      expect(existsSync(importStagingPath(id)), id).toBe(true);
      expect(listAudit(10, 0, { action: "import.cancel", targetId: id })).toEqual([]);
    }
    const result = await runCancel(pulled);
    expect(result).toMatchObject({ status: "error" });
    expect(String((result.errorContext as { remedy?: string }).remedy)).toMatch(/backup_status/);
  });

  it("words a held restore's refusal for the agent with no page button in it", async () => {
    const rec = createImportRecord("operator");
    updateImportStatus(rec.id, "needs_attention");
    patchRestoreState(rec.id, {
      hold: {
        importId: rec.id,
        createdAt: "2026-09-30T12:00:00.000Z",
        releasedAt: null,
        items: [{ kind: "scheduledTask", id: "task-1" }],
      },
    });
    const result = await runCancel(rec.id);
    expect(result).toMatchObject({ status: "error" });
    expect(JSON.stringify(result)).not.toMatch(/Go live|page/);
    expect(getImport(rec.id)?.status).toBe("needs_attention");
  });

  it("refuses an id that is no import, a path above all, and touches nothing", async () => {
    for (const importId of ["../../state", "nope", ""]) {
      expect(await discardImport({ importId, actor: "agent:main" })).toMatchObject({ ok: false, refusal: "not_found" });
    }
  });

  it("refuses an unsigned token caller on backup.import.cancel and audits a signed-in admin by user id", async () => {
    setProcessPlayerOneAuthServiceForTest({
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "admin-browser"
          ? { id: "admin-1", username: "admin", role: "admin", createdAt: "2026-01-01T00:00:00.000Z", isSeedUser: true }
          : null,
    } as unknown as PlayerOneAuthService);
    try {
      const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
      registerBackupGatewayMethods(
        { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
        { platformVersion: "test" },
      );
      const id = await previewed({ inUse: true });
      const refused = vi.fn();
      await handlers.get("backup.import.cancel")!({
        params: { importId: id },
        respond: refused,
        client: { connect: { scopes: ["operator.admin"], client: { id: "player-one-control-ui" } } },
      });
      expect(refused.mock.calls[0]?.[0]).toBe(false);
      expect(refused.mock.calls[0]?.[2]).toMatchObject({ code: "sign_in_required" });
      expect(getImport(id)?.status).toBe("previewed");

      const respond = vi.fn();
      await handlers.get("backup.import.cancel")!({
        params: { importId: id },
        respond,
        client: {
          connect: {
            scopes: ["operator.admin"],
            device: { id: "admin-browser" },
            client: { id: "player-one-control-ui" },
          },
        },
      });
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      const [row] = listAudit(10, 0, { action: "import.cancel", targetId: id });
      expect(row?.actor).toBe("admin-1");
    } finally {
      setProcessPlayerOneAuthServiceForTest(undefined);
    }
  });
});

describe("leaving out chats by kind", () => {
  const USER = "agent:main:aa:user-1";
  const USER_CHILD = "agent:main:subagent:user-child-1";
  const USER_GRANDCHILD = "agent:main:subagent:user-child-1:subagent:grandchild-2";
  const CRON_RUN = "agent:main:cron:nightly:run:r1";
  const CRON_CHILD = "agent:main:subagent:cron-child-1";
  const CRON_JOB = "agent:main:cron:hourly";
  const SOLO_HELPER = "agent:main:subagent:solo-helper";

  const CHATS = [
    { sessionKey: USER, name: "Launch notes", deps: [`chat:${USER_CHILD}`] },
    { sessionKey: USER_CHILD, name: "Research worker", deps: [`chat:${USER_GRANDCHILD}`] },
    { sessionKey: USER_GRANDCHILD, name: "Nested helper" },
    { sessionKey: CRON_RUN, name: "Nightly run", deps: [`chat:${CRON_CHILD}`] },
    { sessionKey: CRON_CHILD, name: "Nightly helper" },
    { sessionKey: CRON_JOB, name: "Hourly cron" },
    { sessionKey: SOLO_HELPER, name: "Solo helper" },
  ];

  const planTool = () => createImportPlanTool();
  const applyTool = () =>
    createImportApplyTool({ agentId: "main", sessionKey: "agent:main:main", platformVersion: VERSION });

  it("fills chatKind on preview diff rows and exposes chatKindCounts and excludeChatKinds filtering", async () => {
    const id = await previewed({ withInstance: false, chats: CHATS });
    const status = await buildImportStatusResponse(getImport(id)!);
    expect(status.preview?.chatKindCounts).toEqual({ cron: 2, helper: 4, user: 1 });

    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void>>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: VERSION },
    );
    const callItems = async (filter?: Record<string, unknown>) => {
      setProcessPlayerOneAuthServiceForTest({
        getUserByDeviceId: (deviceId: string) =>
          deviceId === "admin-browser"
            ? {
                id: "admin-1",
                username: "admin",
                role: "admin",
                createdAt: "2026-01-01T00:00:00.000Z",
                isSeedUser: true,
              }
            : null,
      } as unknown as PlayerOneAuthService);
      try {
        const respond = vi.fn();
        await handlers.get("backup.import.items")!({
          params: { importId: id, ...(filter ? { filter } : {}) },
          respond,
          client: { connect: { scopes: ["operator.admin"], device: { id: "admin-browser" } } },
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as {
          items: Array<{ type: string; id: string; chatKind?: string }>;
          total: number;
        };
      } finally {
        setProcessPlayerOneAuthServiceForTest(undefined);
      }
    };

    const all = await callItems();
    expect(all.items.find((item) => item.type === "scheduledTask")?.chatKind).toBeUndefined();
    expect(all.items.find((item) => item.id === USER)?.chatKind).toBe("user");
    expect(all.items.find((item) => item.id === USER_GRANDCHILD)?.chatKind).toBe("helper");
    expect(all.items.find((item) => item.id === CRON_RUN)?.chatKind).toBe("cron");

    const withoutCron = await callItems({ excludeChatKinds: ["cron"] });
    expect(withoutCron.total).toBe(6);
    expect(withoutCron.items.some((item) => item.chatKind === "cron")).toBe(false);
    expect(withoutCron.items.some((item) => item.type === "scheduledTask")).toBe(true);
  });

  it("extracts chat titles and projects for backup_status brings.chats without leaking content, transcripts or Vault titles, and keys work in except", async () => {
    const workProjectId = "20000000-0000-4000-8000-000000000002";
    const titledKey = "agent:main:aa:budget-q4";
    const untitledKey = "agent:main:aa:untitled-secret";
    const cronWorkKey = "agent:main:cron:work-digest:run:r1";
    const id = await previewed({
      withInstance: true,
      projects: [
        { sourceId: DEFAULT_PROJECT_ID, name: DEFAULT_PROJECT_NAME },
        { sourceId: workProjectId, name: "Work" },
      ],
      chats: [
        {
          sessionKey: titledKey,
          name: "Budget Q4",
          title: "Budget Q4",
          projectId: workProjectId,
          firstText: "CANARY_FIRST_TEXT_TITLED",
          transcriptLine: "CANARY_TRANSCRIPT_TITLED",
        },
        {
          sessionKey: untitledKey,
          name: "CANARY_FIRST_TEXT_UNTITLED",
          title: null,
          projectId: DEFAULT_PROJECT_ID,
          firstText: "CANARY_FIRST_TEXT_UNTITLED",
          transcriptLine: "CANARY_TRANSCRIPT_UNTITLED",
        },
        {
          sessionKey: cronWorkKey,
          name: "Nightly work digest",
          title: "Nightly work digest",
          projectId: workProjectId,
        },
      ],
    });

    const tool = createBackupStatusTool();
    const allRes = (await tool.execute("call-all", { importId: id })) as {
      content: Array<{ type: string; text?: string }>;
    };
    const allRaw = allRes.content.map((part) => part.text ?? "").join("\n");
    for (const canary of [
      "CANARY_FIRST_TEXT_TITLED",
      "CANARY_TRANSCRIPT_TITLED",
      "CANARY_FIRST_TEXT_UNTITLED",
      "CANARY_TRANSCRIPT_UNTITLED",
    ]) {
      expect(allRaw, canary).not.toContain(canary);
    }
    const allOut = JSON.parse(allRaw) as BackupStatusToolOutput;
    expect(allOut.imports[0].brings?.chats).toEqual({
      items: [
        {
          key: `chat:${titledKey}`,
          title: "Budget Q4",
          kind: "user",
          projectId: workProjectId,
          projectName: "Work",
        },
        {
          key: `chat:${untitledKey}`,
          title: null,
          kind: "user",
          projectId: DEFAULT_PROJECT_ID,
          projectName: DEFAULT_PROJECT_NAME,
        },
        {
          key: `chat:${cronWorkKey}`,
          title: "Nightly work digest",
          kind: "cron",
          projectId: workProjectId,
          projectName: "Work",
        },
      ],
      nextCursor: null,
      total: 3,
    });
    // The archive's Vault item ("Stripe key" in omitted.vaultItems) never appears as a chat title.
    expect(allOut.imports[0].brings?.chats.items.some((chat) => chat.title === "Stripe key")).toBe(false);

    // Filter by kind + project name, then pass the returned key straight into import_plan except.
    const filteredRes = (await tool.execute("call-filter", {
      importId: id,
      chatKind: "user",
      chatProject: "Work",
    })) as { content: Array<{ type: string; text?: string }> };
    const filteredOut = JSON.parse(
      filteredRes.content.map((part) => part.text ?? "").join("\n"),
    ) as BackupStatusToolOutput;
    expect(filteredOut.imports[0].brings?.chats.items).toHaveLength(1);
    const budgetChat = filteredOut.imports[0].brings!.chats.items[0];
    expect(budgetChat.title).toBe("Budget Q4");

    const planned = await planWithLiveDependencies(id, { except: ["instance:instance", budgetChat.key] });
    expect(planned.plan.warnings).toEqual([]);
    expect(planned.leftOutByKind.chat).toBe(1);
  });

  it("drops left-out cron chats together with their child chats and reports counts by kind", async () => {
    const id = await previewed({ withInstance: false, chats: CHATS });
    const planned = await planWithLiveDependencies(id, { exceptKinds: ["cron"] });
    expect(planned.plan.counts.create).toBe(5);
    expect(planned.plan.excludedChatKinds).toEqual({ cron: 2, helper: 1 });
    expect(planned.plan.warnings).toEqual([]);

    const result = (await planTool().execute("call-1", { importId: id, exceptKinds: ["cron"] })).details as Record<
      string,
      unknown
    >;
    expect(result.excludedChatKinds).toEqual({ cron: 2, helper: 1 });
    expect(result.leftOutSummary).toBe("Leaves out 2 cron runs and 1 helper chat.");
  });

  it("drops helper chats without pulling them back in through a kept user parent's deps", async () => {
    const id = await previewed({ withInstance: false, chats: CHATS });
    const planned = await planWithLiveDependencies(id, { exceptKinds: ["helper"] });
    // Kept: task-1, USER, CRON_RUN, CRON_JOB (4). All 4 helper chats left out cleanly.
    expect(planned.plan.counts.create).toBe(4);
    expect(planned.plan.excludedChatKinds).toEqual({ helper: 4 });
    expect(planned.plan.warnings).toEqual([]);
  });

  it("drops a left-out user chat's nested child chats (subagent of a subagent)", async () => {
    const id = await previewed({ withInstance: false, chats: CHATS });
    const planned = await planWithLiveDependencies(id, { exceptKinds: ["user"] });
    // Kept: task-1, CRON_RUN, CRON_CHILD, CRON_JOB, SOLO_HELPER (5).
    // Left out: USER + USER_CHILD + USER_GRANDCHILD.
    expect(planned.plan.counts.create).toBe(5);
    expect(planned.plan.excludedChatKinds).toEqual({ helper: 2, user: 1 });
    expect(planned.plan.warnings).toEqual([]);
  });

  it("writes the left-out chat counts into the confirm card summary and refuses unknown kinds cleanly", async () => {
    const id = await previewed({ withInstance: false, chats: CHATS });
    const applyResult = (await applyTool().execute("call-2", { importId: id, exceptKinds: ["cron", "helper"] }))
      .details as { status?: string; card?: { summary?: string } };
    expect(applyResult.status).toBe("needs_confirmation");
    expect(applyResult.card?.summary).toContain("Leaves out 2 cron runs and 4 helper chats.");

    const bad = (await planTool().execute("call-3", { importId: id, exceptKinds: ["bogus"] })).details as {
      status?: string;
      errorContext?: { remedy?: string };
    };
    expect(bad.status).toBe("error");
    expect(bad.errorContext?.remedy).toContain("exceptKinds");
    expect(bad.errorContext?.remedy).not.toMatch(/page|\/|http/i);
  });
});

describe("reading the instance bundle by its singleton key (T-1207-full-restore-reads-wrong-instance-bundle)", () => {
  it("reads preview, integrity checks and leftBehind from instance:instance when a hand-made instance:x is listed first", async () => {
    const decoyBundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: VERSION,
      sourceRoots: { state: "/data/state", home: "/home/node/.1p", cfg: "state" },
      includesSecrets: false,
      configKeys: [],
      files: [
        {
          censusKey: "path:state:not-in-census",
          root: "state",
          path: "not-in-census/evil.txt",
          archivePath: "instance/files/state/not-in-census/evil.txt",
          bytes: 4,
          sha256: sha("evil"),
          mode: null,
          secret: false,
        },
      ],
      databases: [],
      rows: [],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: ["decoy-left-behind"],
      sourceA2aOrigin: null,
    };
    const decoyJson = JSON.stringify(decoyBundle);
    const id = await previewed({
      prependEntities: [
        {
          entity: {
            type: "instance",
            id: "x",
            name: "Decoy instance",
            path: "instance/decoy.json",
            sha256: sha(decoyJson),
            bytes: decoyJson.length,
            deps: [],
            partNumber: 1,
          },
          files: [["instance/decoy.json", decoyJson]],
        },
      ],
      editBundle: (bundle) => {
        bundle.unclassified = ["real-left-behind"];
      },
    });
    const status = await buildImportStatusResponse(getImport(id)!);
    expect(status.preview?.fullRestore).toBe(true);
    expect(status.preview?.summary.hasInstanceEntity).toBe(true);
    expect(status.preview?.leftBehind).toEqual(["real-left-behind"]);
    expect(status.preview?.blockers).toEqual([]);
  });

  it("treats an archive with only instance:x (no instance:instance) as a non-full restore with no not_fresh or integrity blockers", async () => {
    const decoyJson = JSON.stringify({ bundleVersion: 999, bogus: true });
    const id = await previewed({
      inUse: true,
      withInstance: false,
      prependEntities: [
        {
          entity: {
            type: "instance",
            id: "x",
            name: "Decoy instance",
            path: "instance/decoy.json",
            sha256: sha(decoyJson),
            bytes: decoyJson.length,
            deps: [],
            partNumber: 1,
          },
          files: [["instance/decoy.json", decoyJson]],
        },
      ],
      manifestSummary: {
        sourceRuntimeVersion: VERSION,
        sourceInstanceLabel: "Forged",
        counts: { instance: 1, scheduledTask: 1 },
        restoredBytes: 100,
        hasInstanceEntity: true,
        includesSecrets: false, // secret-scan-ok: a flag field, not a credential
        encrypted: false,
      },
    });
    const status = await buildImportStatusResponse(getImport(id)!);
    expect(status.preview?.fullRestore).toBe(false);
    expect(status.preview?.summary.hasInstanceEntity).toBe(false);
    expect(status.preview?.fresh).toBeNull();
    expect(status.preview?.blockers).toEqual([]);
  });

  it("refuses in instanceApplier when the entity id is not the instance singleton", async () => {
    await expect(
      instanceApplier.apply(
        {
          type: "instance",
          id: "x",
          name: "Decoy",
          path: "instance/decoy.json",
          sha256: sha("{}"),
          bytes: 2,
          deps: [],
          partNumber: 1,
        },
        {
          stagingDir: tmp,
          resolution: "overwrite",
          includeSecrets: false, // secret-scan-ok: a flag field, not a credential
          importId: "imp-decoy",
          hold: new RestoreHoldCollector(),
        },
      ),
    ).rejects.toThrow(/unexpected entity id/i);
  });
});

describe("agentAppliesInstance and fresh-Arc full restore choices", () => {
  const P1 = "0f1e2d3c-0000-4000-8000-000000000011";

  it("returns true only on a fresh Arc with instance:instance, never on in-use, instance:x-only, or explicit merge", async () => {
    const fullFresh = await previewed({ inUse: false });
    expect(await agentAppliesInstance(fullFresh, { freshSources: world({ inUse: false }) })).toBe(true);
    // Live freshness check (never cached preview.fresh): once in use, predicate flips to false immediately.
    expect(await agentAppliesInstance(fullFresh, { freshSources: world({ inUse: true }) })).toBe(false);
    // Explicit merge excludes instance:instance, so predicate returns false even on a fresh Arc.
    expect(
      await agentAppliesInstance(fullFresh, {
        freshSources: world({ inUse: false }),
        except: [INSTANCE_ENTITY_KEY],
      }),
    ).toBe(false);

    // Archive without instance:instance (including one with only instance:x) is always false even when fresh.
    const noInstance = await previewed({ inUse: false, withInstance: false });
    expect(await agentAppliesInstance(noInstance, { freshSources: world({ inUse: false }) })).toBe(false);
    const onlyX = await previewed({ inUse: false, instanceId: "x" });
    expect(await agentAppliesInstance(onlyX, { freshSources: world({ inUse: false }) })).toBe(false);
  });

  it("exempts only the asking chat and this import's recorded unlock Vault item through agentOwnTraces", async () => {
    const id = await previewed({ inUse: false });
    patchRestoreState(id, { unlockVaultItemId: "v-unlock-own" });
    expect(agentOwnTraces(id, "agent:main:main")).toEqual({
      chatSessionKey: "agent:main:main",
      unlockVaultItemId: "v-unlock-own",
      allowSetupTraces: true,
    });
    // agentOwnTraces is the single source of allowSetupTraces and always sets it true (never false or omitted).
    expect(agentOwnTraces(id)).toEqual({ unlockVaultItemId: "v-unlock-own", allowSetupTraces: true });
    expect(agentOwnTraces("missing-import-id")).toEqual({ allowSetupTraces: true });
    const freshWithOwnTraces: Partial<FreshCheckSources> = {
      ...world({ inUse: false }),
      listCandidates: async (type) => (type === "chat" ? [{ id: "agent:main:main", name: "Asking chat" }] : []),
      vaultItems: async () => [
        {
          id: "v-unlock-own",
          title: "Unlock code",
          metadata: { title: "Unlock code", kind: "secret-text", tags: [], aliases: [] },
        },
      ],
    };
    // Without ownTraces (e.g. Backups page or no sessionKey): not fresh -> plan merges.
    expect(
      (await planWithLiveDependencies(id, {}, { freshSources: freshWithOwnTraces, ownTraces: {} })).fullRestore,
    ).toBe(false);
    // With ownTraces from trusted sessionKey + recorded unlockVaultItemId: fresh -> full restore
    // even when the cached preview recorded not_fresh without ownTraces for the page.
    const previewedStrict = await previewed({ inUse: true });
    patchRestoreState(previewedStrict, { unlockVaultItemId: "v-unlock-own" });
    expect(
      (
        await planWithLiveDependencies(
          previewedStrict,
          {},
          { freshSources: freshWithOwnTraces, sessionKey: "agent:main:main" },
        )
      ).fullRestore,
    ).toBe(true);
    // A second Vault item or second chat immediately flips planWithLiveDependencies to merge.
    const withExtraVault: Partial<FreshCheckSources> = {
      ...freshWithOwnTraces,
      vaultItems: async () => [
        {
          id: "v-unlock-own",
          title: "Unlock code",
          metadata: { title: "Unlock code", kind: "secret-text", tags: [], aliases: [] },
        },
        {
          id: "v-other",
          title: "Another key",
          metadata: { title: "Another key", kind: "secret-text", tags: [], aliases: [] },
        },
      ],
    };
    expect(
      (await planWithLiveDependencies(id, {}, { freshSources: withExtraVault, sessionKey: "agent:main:main" }))
        .fullRestore,
    ).toBe(false);
    const withSecondChat: Partial<FreshCheckSources> = {
      ...freshWithOwnTraces,
      listCandidates: async (type) =>
        type === "chat"
          ? [
              { id: "agent:main:main", name: "Asking chat" },
              { id: "agent:main:aa:other", name: "Second chat" },
            ]
          : [],
    };
    expect(
      (await planWithLiveDependencies(id, {}, { freshSources: withSecondChat, sessionKey: "agent:main:main" }))
        .fullRestore,
    ).toBe(false);
    // Page unlock (no unlockVaultItemId recorded) exempts no Vault item -> plan merges.
    const pageUnlocked = await previewed({ inUse: false });
    expect(
      (
        await planWithLiveDependencies(
          pageUnlocked,
          {},
          { freshSources: freshWithOwnTraces, sessionKey: "agent:main:main" },
        )
      ).fullRestore,
    ).toBe(false);
  });

  it("restores whole with no choices on a fresh Arc, refuses partial choices without instance:instance in except, and merges when except includes instance:instance", async () => {
    const id = await previewed({ inUse: false, projects: [{ sourceId: P1, name: "Work" }] });
    const freshOpts = { freshSources: world({ inUse: false }) };

    // 1. Fresh Arc + full backup + no choices -> full restore.
    const full = await planWithLiveDependencies(id, {}, freshOpts);
    expect(full.fullRestore).toBe(true);
    expect(full.resolution.selection).toEqual({ mode: "all", except: [] });
    expect(full.plan.counts.create).toBe(2); // scheduledTask:task-1 + instance:instance

    // 2. Fresh Arc + full backup + any choice without instance:instance in except -> refused with invalid_choice.
    const refusedChoices: Array<Parameters<typeof planWithLiveDependencies>[1]> = [
      { select: ["scheduledTask:task-1"] },
      { except: ["scheduledTask:task-1"] },
      { exceptKinds: ["cron"] },
      { projectNames: { [P1]: "Renamed" } },
      { collisionsByType: { scheduledTask: "overwrite" } },
      { collisions: "overwrite" },
    ];
    for (const choice of refusedChoices) {
      let caught: unknown;
      try {
        await planWithLiveDependencies(id, choice, freshOpts);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(choice)).toBeInstanceOf(AgentImportRefusal);
      expect((caught as AgentImportRefusal).code, JSON.stringify(choice)).toBe("invalid_choice");
      expect((caught as Error).message, JSON.stringify(choice)).toBe(FRESH_FULL_RESTORE_CHOICES_REFUSAL);
    }

    // Naming instance:* in select/maps on the full path is still refused as instance_not_applied.
    let namedInstance: unknown;
    try {
      await planWithLiveDependencies(id, { select: [INSTANCE_ENTITY_KEY] }, freshOpts);
    } catch (error) {
      namedInstance = error;
    }
    expect(namedInstance).toBeInstanceOf(AgentImportRefusal);
    expect((namedInstance as AgentImportRefusal).code).toBe("instance_not_applied");

    // 3. Explicit merge (except includes instance:instance): merges cleanly, instance:instance never applied, different planDigest.
    const explicitMerge = await planWithLiveDependencies(
      id,
      { except: [INSTANCE_ENTITY_KEY], projectNames: { [P1]: "Renamed" } },
      freshOpts,
    );
    expect(explicitMerge.fullRestore).toBe(false);
    expect(explicitMerge.plan.counts.create).toBe(1);
    expect(explicitMerge.plan.planDigest).not.toBe(full.plan.planDigest);
    expect(explicitMerge.resolution.selection).toEqual({ mode: "all", except: [INSTANCE_ENTITY_KEY] });
  });
});
