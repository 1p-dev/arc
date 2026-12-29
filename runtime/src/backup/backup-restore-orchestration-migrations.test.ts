import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureOperatorCard } from "../flowdown/runtime/operator-card.js";
import { isPreRingStockSleepRouting, STOCK_SLEEP_ROUTING } from "../notifications/modes-contract.js";
import { ensureOperatorModesSeeded, listContactModes } from "../notifications/modes-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  ORCHESTRATION_ONE_TIME_MIGRATIONS,
  reapplyOrchestrationMigrationsIntroducedAfter,
} from "../player-one-db/orchestration-schema.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { applyPendingRestore } from "./boot-restore.js";
import type { FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  PENDING_RESTORE_JOURNAL_PATH,
  type ImportResolutionV7,
  type InstanceBundle,
  type InstanceRowDumpEntry,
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
import { getImport } from "./registry.js";
import { resolveRestoreRoots } from "./restore-roots.js";
import { ZipPartWriter } from "./zip-stream.js";

const PRE_RING_SLEEP_ROUTING = {
  urgent: { channels: ["push", "telegram"], strategy: "all-at-once" },
  normal: { channels: [], strategy: "all-at-once" },
  low: { channels: [], strategy: "all-at-once" },
} as const;

const EDITED_SLEEP_ROUTING = {
  urgent: { channels: ["push", "telegram", "email"], strategy: "all-at-once" },
  normal: { channels: [], strategy: "all-at-once" },
  low: { channels: [], strategy: "all-at-once" },
} as const;

const CURRENT_ROUTING = {
  urgent: { channels: ["push", "in-app"], strategy: "all-at-once" },
  normal: { channels: ["push", "in-app"], strategy: "all-at-once" },
  low: { channels: ["in-app"], strategy: "all-at-once" },
} as const;

const TARGET_RUNTIME = "4.0.70";
const BACKUP_CREATED = "2026-12-01T10:00:00.000Z";
const quiet = { info: () => {}, warn: () => {} };

let tmp: string;
let savedEnv: Record<string, string | undefined>;

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function freshWorld(): Partial<FreshCheckSources> {
  return {
    listCandidates: async () => [],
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

type ModeRow = {
  id: string;
  contactId: string;
  name: string;
  builtIn: number;
  routing: string;
  instructions: string;
  createdAt: string;
  updatedAt: string;
};

type SampleBackupOptions = {
  sourceRuntimeVersion: string;
  operatorContactId?: string;
  modeRows: ModeRow[];
  tagOrderRows?: Array<{ tag: string; position: number }>;
  agentTagRows?: Array<{ agentId: string; tag: string }>;
};

async function stageSampleBackup(importId: string, opts: SampleBackupOptions): Promise<void> {
  const operatorId = opts.operatorContactId ?? "contact_sample_op_source";
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];
  const entity = (type: string, id: string, name: string, path: string, content: string, deps: string[] = []) => {
    files.push([path, content]);
    entities.push({ type, id, name, path, sha256: sha(content), bytes: content.length, deps, partNumber: 1 });
  };

  entity(
    "contactList",
    "list_main",
    "Main",
    `contactLists/${flowArchiveSegment("list_main")}/bundle.json`,
    JSON.stringify({
      list: { id: "list_main", name: "Main", description: null, createdAt: BACKUP_CREATED, updatedAt: BACKUP_CREATED },
      contacts: [
        {
          id: operatorId,
          listId: "list_main",
          displayName: "Sample Operator",
          kind: "operator",
          isPrimary: 1,
          metadata: null,
          createdAt: BACKUP_CREATED,
          updatedAt: BACKUP_CREATED,
        },
      ],
      channels: [],
    }),
  );

  const rows: InstanceRowDumpEntry[] = [];
  const addRowDump = (table: string, columns: string[], records: Array<Record<string, unknown>>) => {
    const archivePath = `instance/rows/orchestration.db/${table}.jsonl`;
    const jsonl = records.map((record) => JSON.stringify(record)).join("\n") + (records.length > 0 ? "\n" : "");
    files.push([archivePath, jsonl]);
    rows.push({
      censusKey: `table:orchestration.db:${table}`,
      database: "orchestration.db",
      table,
      archivePath,
      columns,
      rowCount: records.length,
      sha256: sha(jsonl),
      filter: null,
      secret: false,
    });
  };

  addRowDump(
    "contact_modes",
    ["id", "contactId", "name", "builtIn", "routing", "instructions", "createdAt", "updatedAt"],
    opts.modeRows,
  );
  addRowDump(
    "contact_active_modes",
    [
      "contactId",
      "modeId",
      "modeName",
      "overrideRouting",
      "overrideInstructions",
      "setBy",
      "setAt",
      "endsAt",
      "previousModeId",
      "previousEndsAt",
      "updatedAt",
    ],
    [
      {
        contactId: operatorId,
        modeId: "current",
        modeName: "Current",
        overrideRouting: null,
        overrideInstructions: null,
        setBy: JSON.stringify({ kind: "system", id: "migration", label: "Existing routing" }),
        setAt: BACKUP_CREATED,
        endsAt: null,
        previousModeId: null,
        previousEndsAt: null,
        updatedAt: BACKUP_CREATED,
      },
    ],
  );
  if (opts.tagOrderRows) {
    addRowDump("tag_order", ["tag", "position"], opts.tagOrderRows);
  }
  if (opts.agentTagRows) {
    addRowDump("agent_tags", ["agentId", "tag"], opts.agentTagRows);
  }

  const config = JSON.stringify({ ui: { theme: "dark" } });
  const bundle: InstanceBundle = {
    bundleVersion: 1,
    sourceRuntimeVersion: opts.sourceRuntimeVersion,
    sourceRoots: { state: "/sample/state", home: "/sample/home", cfg: "state" },
    includesSecrets: false,
    configKeys: ["ui"],
    files: [],
    databases: [],
    rows,
    vault: null,
    omitted: { vaultItems: [], secretStores: [] },
    unclassified: [],
    sourceA2aOrigin: null,
  };
  files.push([INSTANCE_ARCHIVE_PATHS.config, config]);
  entity("instance", "instance", "Settings and stores", INSTANCE_ARCHIVE_PATHS.primary, JSON.stringify(bundle));

  const manifest = {
    schemaVersion: 6,
    exportId: "expSample1",
    partNumber: 1,
    partCount: 1,
    platformVersion: opts.sourceRuntimeVersion,
    createdAt: BACKUP_CREATED,
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
    scope: { kind: "allProjects" },
    projects: [
      {
        sourceId: DEFAULT_PROJECT_ID,
        name: "Default",
        description: null,
        defaultWorkspaceSourceId: null,
        isDefault: true,
      },
    ],
    memberships: [],
    foldSourceConnections: [],
    globalLinks: [],
    entities,
    parts: [],
  };

  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "expSample1" });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
}

function stockSleepRow(contactId: string, overrides: Partial<ModeRow> = {}): ModeRow {
  return {
    id: "sleep",
    contactId,
    name: "Sleep",
    builtIn: 1,
    routing: JSON.stringify(PRE_RING_SLEEP_ROUTING),
    instructions: "",
    createdAt: BACKUP_CREATED,
    updatedAt: BACKUP_CREATED,
    ...overrides,
  };
}

function currentModeRow(contactId: string): ModeRow {
  return {
    id: "current",
    contactId,
    name: "Current",
    builtIn: 1,
    routing: JSON.stringify(CURRENT_ROUTING),
    instructions: "",
    createdAt: BACKUP_CREATED,
    updatedAt: BACKUP_CREATED,
  };
}

function bootFreshTarget(): string {
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, JSON.stringify({ agents: { list: [{ id: "main" }] } }));
  const card = ensureOperatorCard();
  ensureOperatorModesSeeded(card.id, { legacyRouting: {} });
  return card.id;
}

async function runFullRestore(
  opts: SampleBackupOptions,
  runtimeVersion = TARGET_RUNTIME,
  afterStep?: (index: number, kind: string) => void,
  restoreOverrides: {
    clearMarkers?: (db: DatabaseSync, release: string) => Promise<string[]>;
    clearOrchestrationMarkers?: (db: DatabaseSync, release: string) => Promise<string[]>;
  } = {},
) {
  const rec = createImportRecord("operator");
  await stageSampleBackup(rec.id, opts);
  const checks = { freshSources: freshWorld(), runtimeVersion, oldestMigrationRelease: null };
  startPreview(rec.id, checks);
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");

  const resolution: ImportResolutionV7 = {
    missingDeps: "skip",
    defaultCollision: "skip",
    selection: { mode: "all", except: [] },
  };
  const plan = planImportV7(rec.id, resolution);
  await startApply(
    rec.id,
    { resolution, planDigest: plan.planDigest, actor: "operator" },
    { requestRestart: vi.fn(async () => "restarting" as const), checks },
  );
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("awaiting_restart");

  // Simulate process restart before boot-restore runs.
  closeOrchestrationDb();
  closePlayerOneDb();

  const roots = resolveRestoreRoots();
  // commitPreparedInstanceRestore stamps targetRuntimeVersion from VERSION ("0.0.0" in source checkouts);
  // align the staged journal's targetRuntimeVersion with the simulated target release under test.
  const journalPath = join(roots.state, PENDING_RESTORE_JOURNAL_PATH);
  if (existsSync(journalPath)) {
    const staged = JSON.parse(readFileSync(journalPath, "utf-8")) as PendingRestoreJournal;
    staged.targetRuntimeVersion = runtimeVersion;
    writeFileSync(journalPath, JSON.stringify(staged, null, 2));
  }
  return applyPendingRestore({
    roots,
    runtimeVersion,
    oldestMigrationRelease: async () => "0.3.177",
    mergeConfig: async () => {},
    clearMarkers: restoreOverrides.clearMarkers ?? (async () => []),
    clearOrchestrationMarkers: restoreOverrides.clearOrchestrationMarkers,
    afterStep: afterStep ? (index, step) => afterStep(index, step.kind) : undefined,
    log: quiet,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-orch-migrations-"));
  savedEnv = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
    WORKSPACE_BASE_PATH: process.env.WORKSPACE_BASE_PATH,
  };
  process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
  process.env.PLAYER_ONE_HOME = join(tmp, "home");
  process.env.PLAYER_ONE_CONFIG_PATH = join(tmp, "state", "1p.json");
  process.env.WORKSPACE_BASE_PATH = join(tmp, "workspace-base");
  mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mkdirSync(process.env.PLAYER_ONE_HOME, { recursive: true });
  setOrchestrationDbPathForTests(join(tmp, "state", "jobs", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "state", "1p.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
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

describe("orchestration.db one-time migrations after a full restore", () => {
  it("upgrades untouched pre-4.0.50 stock Sleep mode to urgent.ring = false on the restore boot", async () => {
    const targetOpId = bootFreshTarget();
    const targetSleepBefore = listContactModes(targetOpId).modes.find((mode) => mode.id === "sleep");
    expect(targetSleepBefore?.routing).toEqual(STOCK_SLEEP_ROUTING);
    expect(
      getOrchestrationDb().prepare("SELECT value FROM meta WHERE key = 'sleep_mode_urgent_no_ring_migrated'").get(),
    ).toEqual({ value: "1" });

    const sourceOpId = "contact_sample_op_4049";
    const outcome = await runFullRestore({
      sourceRuntimeVersion: "4.0.49",
      operatorContactId: sourceOpId,
      modeRows: [currentModeRow(sourceOpId), stockSleepRow(sourceOpId)],
    });

    expect(outcome?.ok).toBe(true);
    // Immediately on the same boot (without a second restart), restored Sleep must not ring.
    const restoredSleep = listContactModes(sourceOpId).modes.find((mode) => mode.id === "sleep");
    expect(restoredSleep?.routing).toEqual(STOCK_SLEEP_ROUTING);
    expect(isPreRingStockSleepRouting(restoredSleep?.routing)).toBe(false);
    expect(outcome?.clearedMigrations).toContain("sleep_mode_urgent_no_ring_migrated");
    expect(
      getOrchestrationDb().prepare("SELECT value FROM meta WHERE key = 'sleep_mode_urgent_no_ring_migrated'").get(),
    ).toEqual({ value: "1" });
  });

  it("leaves operator-edited Sleep mode alone when restoring a pre-4.0.50 backup", async () => {
    bootFreshTarget();
    const sourceOpId = "contact_sample_op_edited";
    const editedAt = "2026-12-02T12:00:00.000Z";
    const outcome = await runFullRestore({
      sourceRuntimeVersion: "4.0.49",
      operatorContactId: sourceOpId,
      modeRows: [
        currentModeRow(sourceOpId),
        stockSleepRow(sourceOpId, {
          routing: JSON.stringify(EDITED_SLEEP_ROUTING),
          instructions: "Wake me for emergencies only",
          updatedAt: editedAt,
        }),
      ],
    });

    expect(outcome?.ok).toBe(true);
    const restoredSleep = listContactModes(sourceOpId).modes.find((mode) => mode.id === "sleep");
    expect(restoredSleep?.routing).toEqual(EDITED_SLEEP_ROUTING);
    expect(restoredSleep?.instructions).toBe("Wake me for emergencies only");
  });

  it("keeps Sleep deleted when a pre-4.0.50 backup had no Sleep mode", async () => {
    bootFreshTarget();
    const sourceOpId = "contact_sample_op_deleted_sleep";
    const outcome = await runFullRestore({
      sourceRuntimeVersion: "4.0.49",
      operatorContactId: sourceOpId,
      modeRows: [currentModeRow(sourceOpId)],
    });

    expect(outcome?.ok).toBe(true);
    expect(listContactModes(sourceOpId).modes.find((mode) => mode.id === "sleep")).toBeUndefined();
  });

  it("does not re-run the Sleep migration for backups from 4.0.50 or newer", async () => {
    bootFreshTarget();
    const sourceOpId = "contact_sample_op_4050";
    // Even if a 4.0.50+ backup holds a Sleep row matching the old shape, the backup version
    // proves the migration already ran before the backup was taken, so it must stay untouched.
    const outcome = await runFullRestore({
      sourceRuntimeVersion: "4.0.50",
      operatorContactId: sourceOpId,
      modeRows: [currentModeRow(sourceOpId), stockSleepRow(sourceOpId)],
    });

    expect(outcome?.ok).toBe(true);
    expect(outcome?.clearedMigrations).not.toContain("sleep_mode_urgent_no_ring_migrated");
    const restoredSleep = listContactModes(sourceOpId).modes.find((mode) => mode.id === "sleep");
    expect(restoredSleep?.routing).toEqual(PRE_RING_SLEEP_ROUTING);
  });

  it("re-runs the Sleep migration for unstamped 0.0.0 backups while preserving operator edits", async () => {
    bootFreshTarget();
    const sourceOpId = "contact_sample_op_dev";
    const outcome = await runFullRestore(
      {
        sourceRuntimeVersion: "0.0.0",
        operatorContactId: sourceOpId,
        modeRows: [currentModeRow(sourceOpId), stockSleepRow(sourceOpId)],
      },
      "0.0.0",
    );

    expect(outcome?.ok).toBe(true);
    expect(outcome?.clearedMigrations).toContain("sleep_mode_urgent_no_ring_migrated");
    const restoredSleep = listContactModes(sourceOpId).modes.find((mode) => mode.id === "sleep");
    expect(restoredSleep?.routing).toEqual(STOCK_SLEEP_ROUTING);

    // Operator-edited Sleep in an unstamped 0.0.0 backup stays untouched even though the migration re-runs.
    const editedOpId = "contact_sample_op_dev_edited";
    const editedOutcome = await runFullRestore(
      {
        sourceRuntimeVersion: "0.0.0",
        operatorContactId: editedOpId,
        modeRows: [
          currentModeRow(editedOpId),
          stockSleepRow(editedOpId, {
            routing: JSON.stringify(EDITED_SLEEP_ROUTING),
            instructions: "Keep custom routing on dev build",
            updatedAt: "2026-12-03T09:00:00.000Z",
          }),
        ],
      },
      "0.0.0",
    );
    expect(editedOutcome?.ok).toBe(true);
    expect(editedOutcome?.clearedMigrations).toContain("sleep_mode_urgent_no_ring_migrated");
    const restoredEdited = listContactModes(editedOpId).modes.find((mode) => mode.id === "sleep");
    expect(restoredEdited?.routing).toEqual(EDITED_SLEEP_ROUTING);
    expect(restoredEdited?.instructions).toBe("Keep custom routing on dev build");
  });

  it("restores the marker and avoids a startup crash-loop if an orchestration migration throws during restore", async () => {
    bootFreshTarget();
    const sourceOpId = "contact_sample_op_throwing";
    const sleepEntry = ORCHESTRATION_ONE_TIME_MIGRATIONS.find(
      (entry) => entry.markerKey === "sleep_mode_urgent_no_ring_migrated",
    )!;
    const outcome = await runFullRestore(
      {
        sourceRuntimeVersion: "4.0.49",
        operatorContactId: sourceOpId,
        modeRows: [currentModeRow(sourceOpId), stockSleepRow(sourceOpId)],
      },
      TARGET_RUNTIME,
      undefined,
      {
        clearMarkers: async () => ["player_one_migration:example"],
        clearOrchestrationMarkers: async (db, release) =>
          reapplyOrchestrationMigrationsIntroducedAfter(db, release, [
            {
              ...sleepEntry,
              run: () => {
                throw new Error("simulated orchestration migration failure");
              },
            },
          ]),
      },
    );

    expect(outcome?.ok).toBe(false);
    expect(outcome?.failedSteps).toEqual([
      expect.objectContaining({
        kind: "clearMigrationMarkers",
        error: "simulated orchestration migration failure",
      }),
    ]);
    // 1p.db markers cleared before the orchestration throw stay recorded on the outcome.
    expect(outcome?.clearedMigrations).toContain("player_one_migration:example");
    // The prior marker was restored, so closing and reopening orchestration.db succeeds cleanly.
    expect(
      getOrchestrationDb().prepare("SELECT value FROM meta WHERE key = 'sleep_mode_urgent_no_ring_migrated'").get(),
    ).toEqual({ value: "1" });

    closeOrchestrationDb();
    expect(() => getOrchestrationDb()).not.toThrow();
    expect(
      getOrchestrationDb().prepare("SELECT value FROM meta WHERE key = 'sleep_mode_urgent_no_ring_migrated'").get(),
    ).toEqual({ value: "1" });
  });

  it("still runs orchestration marker clearing if 1p.db clearMarkers throws", async () => {
    bootFreshTarget();
    const sourceOpId = "contact_sample_op_1p_throws";
    const outcome = await runFullRestore(
      {
        sourceRuntimeVersion: "4.0.49",
        operatorContactId: sourceOpId,
        modeRows: [currentModeRow(sourceOpId), stockSleepRow(sourceOpId)],
      },
      TARGET_RUNTIME,
      undefined,
      {
        clearMarkers: async () => {
          throw new Error("simulated 1p.db clearMarkers failure");
        },
      },
    );

    expect(outcome?.ok).toBe(false);
    expect(outcome?.failedSteps).toEqual([
      expect.objectContaining({
        kind: "clearMigrationMarkers",
        error: "simulated 1p.db clearMarkers failure",
      }),
    ]);
    expect(outcome?.clearedMigrations).toContain("sleep_mode_urgent_no_ring_migrated");
    const restoredSleep = listContactModes(sourceOpId).modes.find((mode) => mode.id === "sleep");
    expect(restoredSleep?.routing).toEqual(STOCK_SLEEP_ROUTING);
  });

  it("never clears agent_tags_seeded or re-seeds deleted default tags on full restore", async () => {
    bootFreshTarget();
    // Simulate a fresh target whose default tags were already deleted before restore
    // so only the backup's custom tag survives if seedDefaultTags does not re-run.
    const db = getOrchestrationDb();
    db.prepare("DELETE FROM tag_order").run();
    db.prepare("DELETE FROM agent_tags").run();

    const sourceOpId = "contact_sample_op_tags";
    const outcome = await runFullRestore({
      sourceRuntimeVersion: "4.0.49",
      operatorContactId: sourceOpId,
      modeRows: [currentModeRow(sourceOpId)],
      tagOrderRows: [{ tag: "CustomOnly", position: 0 }],
      agentTagRows: [{ agentId: "main", tag: "CustomOnly" }],
    });

    expect(outcome?.ok).toBe(true);
    expect(outcome?.clearedMigrations).not.toContain("agent_tags_seeded");
    const tags = (
      getOrchestrationDb().prepare("SELECT tag FROM tag_order ORDER BY tag").all() as Array<{ tag: string }>
    ).map((row) => row.tag);
    expect(tags).toContain("CustomOnly");
    expect(tags).not.toContain("Management");
    expect(tags).not.toContain("Workers");
  });

  it("stays idempotent if the boot is killed right after clearMigrationMarkers and retried", async () => {
    bootFreshTarget();
    const sourceOpId = "contact_sample_op_crash";
    const killed = await runFullRestore(
      {
        sourceRuntimeVersion: "4.0.49",
        operatorContactId: sourceOpId,
        modeRows: [currentModeRow(sourceOpId), stockSleepRow(sourceOpId)],
      },
      TARGET_RUNTIME,
      (_index, kind) => {
        // Crash right after the final step (clearMigrationMarkers), before the done marker is written.
        if (kind === "clearMigrationMarkers") {
          throw new Error("simulated crash after clearMigrationMarkers");
        }
      },
    );
    expect(killed).toBeNull();

    closeOrchestrationDb();
    closePlayerOneDb();
    const retryOutcome = await applyPendingRestore({
      roots: resolveRestoreRoots(),
      runtimeVersion: TARGET_RUNTIME,
      oldestMigrationRelease: async () => "0.3.177",
      mergeConfig: async () => {},
      clearMarkers: async () => [],
      log: quiet,
    });
    expect(retryOutcome?.ok).toBe(true);
    const restoredSleep = listContactModes(sourceOpId).modes.find((mode) => mode.id === "sleep");
    expect(restoredSleep?.routing).toEqual(STOCK_SLEEP_ROUTING);
  });

  it("leaves target notification modes untouched on a Keep-what's-here chosen-items import of an older backup", async () => {
    const targetOpId = bootFreshTarget();
    const rec = createImportRecord("operator");
    const sourceOpId = "contact_sample_op_keep";
    await stageSampleBackup(rec.id, {
      sourceRuntimeVersion: "4.0.49",
      operatorContactId: sourceOpId,
      modeRows: [currentModeRow(sourceOpId), stockSleepRow(sourceOpId)],
    });

    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(rec.id, checks);
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");

    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] },
    };
    const plan = planImportV7(rec.id, resolution);
    await startApply(
      rec.id,
      { resolution, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("applied");

    // Target's own Sleep mode keeps urgent.ring = false and no source Sleep row entered contact_modes.
    const targetSleep = listContactModes(targetOpId).modes.find((mode) => mode.id === "sleep");
    expect(targetSleep?.routing).toEqual(STOCK_SLEEP_ROUTING);
    const sourceRows = getOrchestrationDb().prepare("SELECT id FROM contact_modes WHERE contactId = ?").all(sourceOpId);
    expect(sourceRows).toEqual([]);
  });
});
