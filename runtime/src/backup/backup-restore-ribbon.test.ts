/**
 * Full backup and boot restore of ribbons (`apps.rail.zones` and legacy `apps.rail`) and pinned projects:
 * exercises the real instance export (`startExport` with `scope: { kind: "instance" }`),
 * preview, plan, apply and boot restore (`applyPendingRestore`) onto a fresh target Arc.
 *
 * Full backup/restore carries `ui_preferences` (including `apps.rail.zones`, `apps.rail`, and
 * `apps.pages`) and restores `projects.is_pinned` via the project graph. Under
 * explicit `v: 3` membership, stored project entries show while their project
 * exists. Under legacy `v: 1` / `v: 2` (`apps.rail`), reading after restore writes nothing,
 * and the person's first change writes `apps.rail.zones` (`v: 3`) leaving `apps.rail` untouched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppsRail } from "../apps/rail-store.js";
import { APP_RAIL_LEGACY_PREFS_KEY, APP_RAIL_PREFS_KEY, railShows } from "../apps/rail.js";
import { createAppsService } from "../apps/service.js";
import { importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { saveSessionStore } from "../config/sessions/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import {
  createProject,
  getProject,
  listPinnedProjectIds,
  setProjectLink,
  setProjectPinned,
} from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { captureEnv } from "../test-utils/env.js";
import { readUiPrefs, updateUiPref } from "../ui-prefs/store.js";
import { VERSION } from "../version.js";
import { applyPendingRestore } from "./boot-restore.js";
import { clearEstimateCacheForTests } from "./estimate.js";
import { startExport } from "./export.js";
import type { FreshCheckSources } from "./fresh-check.js";
import { PENDING_RESTORE_JOURNAL_PATH, type ImportResolutionV7, type PendingRestoreJournal } from "./full-contracts.js";
import { StagedArchive } from "./import-archive.js";
import { planImportV7, settledBackgroundWork, startApply, startPreview } from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { validateManifestProjectIds, type MasterManifestV2 } from "./manifest.js";
import { clearBackupSkillRootOverridesForTests, configureSkillRoots } from "./pack.js";
import { preparedSetDir } from "./prepared-set.js";
import { getImport, type ExportRecord } from "./registry.js";
import { resolveRestoreRoots } from "./restore-roots.js";
import { configureScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import { instanceScopeSelection } from "./scope.js";
import { ZipPartWriter } from "./zip-stream.js";

const ENV_KEYS = [
  "HOME",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "WORKSPACE_BASE_PATH",
] as const;

const AT = "2026-12-01T10:00:00.000Z";
const CHAT_KEY = "agent:main:aa:ribbon-backup-1";
const quiet = { info: () => {}, warn: () => {} };

let env: ReturnType<typeof captureEnv>;
let root = "";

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

function switchInstance(slot: "src" | "dst"): { state: string; home: string } {
  closeOrchestrationDb();
  closePlayerOneDb();
  closeSessionsDb();
  clearConfigCache();

  const dir = path.join(root, slot);
  const state = path.join(dir, "state");
  const nodeHome = path.join(dir, "node");
  const home = path.join(nodeHome, ".1p");
  fs.mkdirSync(path.join(state, "jobs"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(state, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "main", default: true, name: "Main" }] } }, null, 2),
  );

  process.env.HOME = nodeHome;
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = state;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(state, "1p.json");
  process.env.WORKSPACE_BASE_PATH = path.join(dir, "workspaces");

  setSessionsDbPathForTests(path.join(state, "sessions.db"));
  setOrchestrationDbPathForTests(path.join(state, "jobs", "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(state, "1p.db"));
  getOrchestrationDb();
  getPlayerOneDb();
  configureSkillRoots([path.join(home, "custom-skills")]);
  return { state, home };
}

function runFullInstanceExport(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    startExport({
      selection: instanceScopeSelection(),
      scope: { kind: "instance" },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      actor: "operator",
      platformVersion: VERSION,
      onComplete: (record: ExportRecord) => {
        if (record.status !== "ready") {
          reject(new Error(record.error ?? "export failed"));
          return;
        }
        const dir = preparedSetDir(record.id);
        const parts = fs
          .readdirSync(dir)
          .filter((name) => /-part-\d+\.zip$/.test(name))
          .toSorted()
          .map((name) => path.join(dir, name));
        resolve(parts);
      },
    });
  });
}

async function restoreExportIntoTarget(partPaths: readonly string[], beforeRestore?: () => void): Promise<void> {
  switchInstance("dst");
  beforeRestore?.();
  const rec = createImportRecord("operator");
  const staging = importStagingDir(rec.id);
  for (const partPath of partPaths) {
    const filename = path.basename(partPath);
    const dest = path.join(staging, filename);
    fs.copyFileSync(partPath, dest);
    await onPartUploaded(rec.id, dest, filename);
  }

  const checks = { freshSources: freshWorld(), runtimeVersion: VERSION, oldestMigrationRelease: null };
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

  // Simulate process restart and run real boot-restore.
  closeOrchestrationDb();
  closePlayerOneDb();
  closeSessionsDb();
  const roots = resolveRestoreRoots();
  const journalPath = path.join(roots.state, PENDING_RESTORE_JOURNAL_PATH);
  if (fs.existsSync(journalPath)) {
    const staged = JSON.parse(fs.readFileSync(journalPath, "utf-8")) as PendingRestoreJournal;
    staged.targetRuntimeVersion = VERSION;
    fs.writeFileSync(journalPath, JSON.stringify(staged, null, 2));
  }
  const outcome = await applyPendingRestore({
    roots,
    runtimeVersion: VERSION,
    oldestMigrationRelease: async () => "0.3.177",
    mergeConfig: async () => {},
    clearMarkers: async () => [],
    log: quiet,
  });
  expect(outcome?.ok, outcome?.detail ?? JSON.stringify(outcome?.failedSteps ?? [])).toBe(true);
}

async function seedChat(stateDir: string, sessionKey: string): Promise<void> {
  const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const sessionId = "sess-ribbon-1";
  const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: AT, cwd: stateDir })}\n`,
  );
  await saveSessionStore(path.join(sessionsDir, "sessions.json"), {
    [sessionKey]: { sessionId, sessionFile: transcriptPath, updatedAt: Date.parse(AT) },
  });
  importChats([
    {
      sessionKey,
      sessionId,
      agentId: "main",
      createdAt: AT,
      updatedAt: AT,
    },
  ]);
}

function createProjectWithWorkspace(name: string): string {
  const project = createProject({ name });
  const workspaceId = `${name.toLowerCase().replace(/[^a-z]+/g, "-")}-files`;
  const localPath = path.join(process.env.WORKSPACE_BASE_PATH!, workspaceId);
  fs.mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces
         (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, NULL, 'workspace', ?, ?)`,
    )
    .run(...sqlParams(workspaceId, workspaceId, workspaceId, localPath, AT, AT));
  setProjectLink({ projectId: project.id, entityType: "workspace", entityId: workspaceId, access: "use" });
  return project.id;
}

async function stripProjectPinsFromExport(partPaths: readonly string[]): Promise<string[]> {
  expect(partPaths).toHaveLength(1);
  const outDir = path.join(root, `older-export-${Date.now()}`);
  fs.mkdirSync(outDir, { recursive: true });
  const archive = await StagedArchive.open("strip-pins", [{ partNumber: 1, path: partPaths[0] }], null);
  try {
    const manifest = JSON.parse((await archive.readBuffer("manifest.json")).toString("utf-8")) as MasterManifestV2;
    const olderManifest = {
      ...manifest,
      projects: manifest.projects.map(({ isPinned: _dropped, ...project }) => project),
    };
    const writer = new ZipPartWriter({ outDir, exportId: manifest.exportId });
    for (const name of archive.entries()) {
      if (name === "manifest.json") {
        continue;
      }
      await writer.append(name, await archive.readBuffer(name));
    }
    await writer.append("manifest.json", JSON.stringify(olderManifest));
    const [part] = await writer.close();
    return [part.path];
  } finally {
    archive.close();
  }
}

beforeEach(() => {
  clearEstimateCacheForTests();
  env = captureEnv([...ENV_KEYS]);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "backup-restore-ribbon-"));
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  configureScheduledTaskAdapter({
    list: async () => [],
    getJob: () => undefined,
    restorePortable: async (job) => job,
    remove: async () => ({ removed: false }),
  });
  switchInstance("src");
});

afterEach(() => {
  configureScheduledTaskAdapter(null);
  clearBackupSkillRootOverridesForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  closeSessionsDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setSessionsDbPathForTests(null);
  clearConfigCache();
  env.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("full backup and boot restore of the app rail", () => {
  it("preserves pinned projects, zones and every stored project entry on a restored v3 ribbon", async () => {
    const service = createAppsService();
    const rail = createAppsRail();
    const harbour = createProjectWithWorkspace("Harbour");
    const orchard = createProjectWithWorkspace("Orchard");
    const meadow = createProjectWithWorkspace("Meadow");
    await seedChat(process.env.PLAYER_ONE_STATE_DIR!, CHAT_KEY);

    expect(await service.createPage({ id: "ops", title: "Ops", onMenu: true })).toMatchObject({ ok: true });
    expect(
      await rail.change({ op: "add", entry: { kind: "project", ref: harbour } }, { addedBy: "person", pages: service }),
    ).toMatchObject({ ok: true });
    expect(
      await rail.change(
        { op: "add", entry: { kind: "project", ref: orchard }, zone: "bottom" },
        { addedBy: "person", pages: service },
      ),
    ).toMatchObject({ ok: true });
    expect(
      await rail.change({ op: "add", entry: { kind: "chat", ref: CHAT_KEY } }, { addedBy: "person", pages: service }),
    ).toMatchObject({ ok: true });
    expect(
      await rail.change(
        { op: "remove", entry: { kind: "builtin", ref: "dashboard" } },
        { addedBy: "person", pages: service },
      ),
    ).toMatchObject({ ok: true });

    const parts = await runFullInstanceExport();
    await restoreExportIntoTarget(parts);

    expect(getProject(harbour)).not.toBeNull();
    expect(getProject(orchard)).not.toBeNull();
    expect(getProject(meadow)).not.toBeNull();
    expect(listPinnedProjectIds().toSorted()).toEqual([harbour, orchard].toSorted());
    const restored = createAppsRail();
    const visible = restored
      .full()
      .filter((entry) => !entry.hidden)
      .map((entry) => `${entry.zone}:${entry.ref}`);
    expect(visible).toContain(`top:${harbour}`);
    expect(visible).toContain(`bottom:${orchard}`);
    expect(visible).not.toContain(`top:${meadow}`);
    expect(visible).not.toContain(`bottom:${meadow}`);
    expect(visible).toContain("top:ops");
    expect(visible).toContain(`top:${CHAT_KEY}`);
    expect(railShows(restored.full(), { kind: "builtin", ref: "dashboard" })).toBe(false);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 3 });
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toBeUndefined();
  });

  it("restores a backup holding only legacy apps.rail (v2) onto a fresh install, and confirms pre-existing apps.rail.zones survives row-by-row INSERT OR REPLACE", async () => {
    const harbour = createProjectWithWorkspace("Harbour");
    const orchard = createProjectWithWorkspace("Orchard");
    setProjectPinned(harbour, true);

    const legacyV2 = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: harbour, addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => legacyV2);

    const parts = await runFullInstanceExport();

    // 1. Fresh install (apps.rail.zones absent): converts in memory on read without writing, writes v3 on first change.
    await restoreExportIntoTarget(parts);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(legacyV2);
    const restored = createAppsRail();
    expect(restored.full().map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${harbour}`,
      "bottom:dashboard",
    ]);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();

    const targetService = createAppsService();
    expect(
      await restored.change(
        { op: "move", entry: { kind: "builtin", ref: "inbox" }, before: { kind: "builtin", ref: "chats" } },
        { addedBy: "person", pages: targetService },
      ),
    ).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toMatchObject({ v: 3 });
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(legacyV2);

    // 2. Target that already holds apps.rail.zones: row-by-row INSERT OR REPLACE deletes no other pref, so the existing
    //    apps.rail.zones row survives and wins over the backup's apps.rail row.
    fs.rmSync(path.join(root, "dst"), { recursive: true, force: true });
    const preExistingZones = {
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        { kind: "project", ref: orchard, zone: "bottom", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
      ],
    };
    await restoreExportIntoTarget(parts, () => {
      updateUiPref(APP_RAIL_PREFS_KEY, () => preExistingZones);
    });
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(preExistingZones);
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(legacyV2);
    expect(
      createAppsRail()
        .full()
        .map((e) => `${e.zone}:${e.ref}`),
    ).toEqual(["top:inbox", "top:chats", `bottom:${orchard}`, "bottom:dashboard"]);
  });

  it("restores a backup holding both legacy apps.rail and apps.rail.zones, with apps.rail.zones winning and apps.rail preserved", async () => {
    const harbour = createProjectWithWorkspace("Harbour");
    const orchard = createProjectWithWorkspace("Orchard");
    setProjectPinned(orchard, true);

    const legacyV2 = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "project", ref: harbour, addedBy: "person" },
      ],
    };
    const zonesV3 = {
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        { kind: "project", ref: orchard, zone: "bottom", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
      ],
    };
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => legacyV2);
    updateUiPref(APP_RAIL_PREFS_KEY, () => zonesV3);

    const parts = await runFullInstanceExport();
    await restoreExportIntoTarget(parts);

    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(legacyV2);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toEqual(zonesV3);
    expect(
      createAppsRail()
        .full()
        .map((e) => `${e.zone}:${e.ref}`),
    ).toEqual(["top:inbox", "top:chats", `bottom:${orchard}`, "bottom:dashboard"]);
  });

  it("reads a restored v1 ribbon without writing, keeps pinned projects and non-project entries, drops unpinned projects, and writes v3 under apps.rail.zones only on the first explicit change", async () => {
    const service = createAppsService();
    const harbour = createProjectWithWorkspace("Harbour");
    const meadow = createProjectWithWorkspace("Meadow");
    setProjectPinned(harbour, true);
    await seedChat(process.env.PLAYER_ONE_STATE_DIR!, CHAT_KEY);
    expect(await service.createPage({ id: "ops", title: "Ops", onMenu: true })).toMatchObject({ ok: true });
    // createPage with onMenu: true writes apps.rail.zones; remove it so the source holds only the legacy v1 row.
    updateUiPref(APP_RAIL_PREFS_KEY, () => null);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();

    const v1Row = {
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "search", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        { kind: "project", ref: harbour, addedBy: "person" },
        { kind: "project", ref: meadow, addedBy: "person" },
        { kind: "page", ref: "ops", addedBy: "person" },
        { kind: "page", ref: "arc-live", addedBy: "system" },
        { kind: "chat", ref: CHAT_KEY, addedBy: "person" },
        { kind: "agent", ref: "main", addedBy: "person" },
      ],
    };
    updateUiPref(APP_RAIL_LEGACY_PREFS_KEY, () => v1Row);

    const parts = await runFullInstanceExport();
    await restoreExportIntoTarget(parts);

    const restored = createAppsRail();
    const shown = restored.full();

    // Reading after restore writes nothing: stored legacy row remains v: 1 untouched and apps.rail.zones stays absent.
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(listPinnedProjectIds()).toEqual([harbour]);
    // Pinned project, pages, chats, agents and built-ins show in zones; retired built-ins and unpinned project stay off.
    expect(shown.filter((e) => !e.hidden).map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${harbour}`,
      "top:ops",
      "top:arc-live",
      `top:${CHAT_KEY}`,
      "top:main",
      "bottom:dashboard",
    ]);
    expect(shown.map((e) => e.ref)).not.toContain(meadow);

    // After the person's first explicit change, v3 is written under apps.rail.zones while apps.rail stays untouched.
    const targetService = createAppsService();
    expect(
      await restored.change(
        { op: "move", entry: { kind: "builtin", ref: "inbox" }, before: { kind: "builtin", ref: "chats" } },
        { addedBy: "person", pages: targetService },
      ),
    ).toMatchObject({ ok: true });
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toEqual(v1Row);
    const saved = readUiPrefs()[APP_RAIL_PREFS_KEY] as {
      v: number;
      entries: Array<{ ref: string; zone: string; hidden?: boolean }>;
    };
    expect(saved.v).toBe(3);
    expect(saved.entries.map((e) => e.ref)).toContain(harbour);
    expect(saved.entries.map((e) => e.ref)).not.toContain(meadow);
    expect(saved.entries.filter((e) => !e.hidden).map((e) => `${e.zone}:${e.ref}`)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${harbour}`,
      "top:ops",
      "top:arc-live",
      `top:${CHAT_KEY}`,
      "top:main",
      "bottom:dashboard",
    ]);
  });

  it("keeps a restored backup with no rail rows empty while still preserving projects.is_pinned", async () => {
    const harbour = createProjectWithWorkspace("Harbour");
    setProjectPinned(harbour, true);
    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toBeUndefined();

    const parts = await runFullInstanceExport();
    await restoreExportIntoTarget(parts);

    expect(readUiPrefs()[APP_RAIL_PREFS_KEY]).toBeUndefined();
    expect(readUiPrefs()[APP_RAIL_LEGACY_PREFS_KEY]).toBeUndefined();
    expect(listPinnedProjectIds()).toEqual([harbour]);
    const restored = createAppsRail();
    expect(restored.read()).toEqual([]);
    expect(restored.full().map((e) => `${e.zone}:${e.ref}`)).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
  });

  it("preserves Default Project pin state on full restore and leaves target pins alone on chosen-items merge", async () => {
    const harbour = createProjectWithWorkspace("Harbour");
    setProjectPinned(DEFAULT_PROJECT_ID, true);
    setProjectPinned(harbour, true);

    const fullParts = await runFullInstanceExport();
    await restoreExportIntoTarget(fullParts);
    expect(listPinnedProjectIds().toSorted()).toEqual([DEFAULT_PROJECT_ID, harbour].toSorted());

    // A chosen-items project export imported into another Arc does not alter target pins or pin newly created projects.
    switchInstance("src");
    const mergeParts = await new Promise<string[]>((resolve, reject) => {
      startExport({
        selection: { workspaces: "all" },
        scope: { kind: "project", projectId: harbour },
        flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
        actor: "operator",
        platformVersion: VERSION,
        onComplete: (record: ExportRecord) => {
          if (record.status !== "ready") {
            reject(new Error(record.error ?? "export failed"));
            return;
          }
          const dir = preparedSetDir(record.id);
          resolve(
            fs
              .readdirSync(dir)
              .filter((name) => /-part-\d+\.zip$/.test(name))
              .toSorted()
              .map((name) => path.join(dir, name)),
          );
        },
      });
    });

    fs.rmSync(path.join(root, "dst"), { recursive: true, force: true });
    switchInstance("dst");
    setProjectPinned(DEFAULT_PROJECT_ID, true);
    const rec = createImportRecord("operator");
    const staging = importStagingDir(rec.id);
    for (const partPath of mergeParts) {
      const filename = path.basename(partPath);
      const dest = path.join(staging, filename);
      fs.copyFileSync(partPath, dest);
      await onPartUploaded(rec.id, dest, filename);
    }
    const checks = { runtimeVersion: VERSION, oldestMigrationRelease: null };
    startPreview(rec.id, checks);
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");

    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [] },
    };
    const plan = planImportV7(rec.id, resolution);
    await startApply(rec.id, { resolution, planDigest: plan.planDigest, actor: "operator" }, { checks });
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("applied");
    expect(getProject(harbour)).not.toBeNull();
    expect(listPinnedProjectIds()).toEqual([DEFAULT_PROJECT_ID]);
  });

  it("rejects a non-boolean project isPinned flag at the manifest boundary", () => {
    const manifest = {
      schemaVersion: 7,
      exportId: "exp1",
      partNumber: 1,
      partCount: 1,
      platformVersion: VERSION,
      createdAt: AT,
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      scope: { kind: "allProjects" },
      projects: [
        {
          sourceId: DEFAULT_PROJECT_ID,
          name: "Default Project",
          description: null,
          defaultWorkspaceSourceId: null,
          isDefault: true,
          isPinned: "yes" as unknown as boolean,
        },
      ],
      memberships: [],
      entities: [],
      parts: [],
    } as unknown as MasterManifestV2;

    expect(() => validateManifestProjectIds(manifest)).toThrow("invalid project pin flag");
  });

  it("leaves a pinned Default Project pinned when restoring an older backup without isPinned", async () => {
    const defaultWsPath = path.join(process.env.WORKSPACE_BASE_PATH!, "default-files");
    fs.mkdirSync(defaultWsPath, { recursive: true });
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces
           (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
         VALUES ('default-files', 'default-files', 'Default Files', NULL, ?, 0, NULL, 'workspace', ?, ?)`,
      )
      .run(...sqlParams(defaultWsPath, AT, AT));
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "workspace",
      entityId: "default-files",
      access: "use",
    });
    expect(listPinnedProjectIds()).toEqual([]);

    const parts = await runFullInstanceExport();
    const olderParts = await stripProjectPinsFromExport(parts);
    await restoreExportIntoTarget(olderParts, () => {
      setProjectPinned(DEFAULT_PROJECT_ID, true);
    });

    expect(listPinnedProjectIds()).toContain(DEFAULT_PROJECT_ID);
  });

  it("exports isPinned as false for unpinned projects and clears a pinned Default Project on full restore", async () => {
    expect(listPinnedProjectIds()).toEqual([]);

    const parts = await runFullInstanceExport();
    const archive = await StagedArchive.open("check-pins", [{ partNumber: 1, path: parts[0] }], null);
    try {
      const manifest = JSON.parse((await archive.readBuffer("manifest.json")).toString("utf-8")) as MasterManifestV2;
      expect(manifest.projects.find((project) => project.sourceId === DEFAULT_PROJECT_ID)?.isPinned).toBe(false);
    } finally {
      archive.close();
    }

    await restoreExportIntoTarget(parts, () => {
      setProjectPinned(DEFAULT_PROJECT_ID, true);
    });

    expect(listPinnedProjectIds()).not.toContain(DEFAULT_PROJECT_ID);
  });
});
