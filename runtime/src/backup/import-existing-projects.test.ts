// Importing chosen items into an instance in use leaves the projects that are
// already here with their own account pools and default Workspace, from a full
// backup and from a backup of projects, with "keep" and with "overwrite". A
// project the import creates, and a full restore, take the backup's. Each case
// runs the real preview, plan and apply over a real archive.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRoutingDbDegradedWarnForTests } from "../agents/routing/pool-fence-seen.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../agents/routing/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import { readProjectPoolPolicyStrict } from "../projects/pool-read.js";
import {
  createProject,
  getGlobalLink,
  getProject,
  getProjectLink,
  listPinnedProjectIds,
  setGlobalLink,
  setProjectDefaultWorkspace,
  setProjectLink,
  setProjectPinned,
  updateProject,
} from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { VERSION } from "../version.js";
import type { FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  PENDING_RESTORE_JOURNAL_PATH,
  type ImportResolutionV7,
  type ImportStatusResponse,
  type InstanceBundle,
} from "./full-contracts.js";
import {
  INSTANCE_ENTITY_KEY,
  planImportV7,
  settledBackgroundWork,
  startApply,
  startPreview,
} from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import type { ManifestProject } from "./manifest.js";
import { getImport } from "./registry.js";
import { buildImportStatusResponse } from "./restore-state.js";
import { ZipPartWriter } from "./zip-stream.js";

const NOW = "2026-12-23T09:00:00.000Z";
const FRESH_PROJECT_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const HERE = { allowedPools: ["here-pool", "default"], defaultPoolId: "here-pool" };
const BACKUP = { allowedPools: ["backup-pool"], defaultPoolId: "backup-pool" };

type Access = "use" | "manage";
type BackupKind = "full" | "projects";

interface ArchivedProject {
  sourceId: string;
  name: string;
  isDefault?: boolean;
  isPinned?: boolean;
  home: string | null;
  /** Its pools in the backup; `BACKUP` when absent. */
  pools?: Pick<ManifestProject, "allowedPools" | "allowedPoolsUnreadable" | "defaultPoolId">;
}

interface Archive {
  kind: BackupKind;
  projects: ArchivedProject[];
  /** Workspace ids, each with the project it belongs to there and its access. */
  workspaces: Array<{ id: string; project?: string; access?: Access; everyProject?: Access }>;
}

let tmp: string;
let savedEnv: Record<string, string | undefined>;

const sha = (data: string) => createHash("sha256").update(data).digest("hex");

function insertWorkspace(id: string): void {
  const localPath = join(tmp, "workspaces", id);
  mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, NULL, 'workspace', ?, ?)`,
    )
    .run(...sqlParams(id, id, `Here ${id}`, localPath, NOW, NOW));
}

function linkWorkspace(projectId: string, id: string, access: Access): void {
  setProjectLink({ projectId, entityType: "workspace", entityId: id, access });
}

/** This instance: Default Project and Studio, each with its own pools and, unless told otherwise, its own home. */
function seedInstance(options: { studioHome?: boolean } = {}): string {
  insertWorkspace("here-home");
  linkWorkspace(DEFAULT_PROJECT_ID, "here-home", "manage");
  setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "here-home");
  updateProject(DEFAULT_PROJECT_ID, HERE);
  const studio = createProject({ name: "Studio", ...HERE });
  insertWorkspace("studio-notes");
  linkWorkspace(studio.id, "studio-notes", "use");
  if (options.studioHome !== false) {
    insertWorkspace("studio-here");
    linkWorkspace(studio.id, "studio-here", "manage");
    setProjectDefaultWorkspace(studio.id, "studio-here");
  }
  return studio.id;
}

/** A backup holding all three projects, with pools and a home of its own for each, and one more item for Default Project. */
function everyProject(kind: BackupKind, studioId: string): Archive {
  return {
    kind,
    projects: [
      { sourceId: DEFAULT_PROJECT_ID, name: "Default", isDefault: true, home: "backup-home" },
      { sourceId: studioId, name: "Studio", home: "studio-backup" },
      { sourceId: FRESH_PROJECT_ID, name: "Fresh", home: "fresh-home" },
    ],
    workspaces: [
      { id: "backup-home", project: DEFAULT_PROJECT_ID, access: "manage" },
      { id: "default-extra", project: DEFAULT_PROJECT_ID, access: "use" },
      { id: "studio-backup", project: studioId, access: "manage" },
      { id: "studio-notes", project: studioId, access: "manage" },
      { id: "fresh-home", project: FRESH_PROJECT_ID, access: "manage" },
    ],
  };
}

function withUnreadablePools(archive: Archive): Archive {
  const pools = { defaultPoolId: BACKUP.defaultPoolId, allowedPoolsUnreadable: true as const };
  return { ...archive, projects: archive.projects.map((project) => ({ ...project, pools })) };
}

async function stageArchive(importId: string, archive: Archive): Promise<void> {
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];
  const entity = (type: string, id: string, path: string, content: string) => {
    files.push([path, content]);
    entities.push({ type, id, name: id, path, sha256: sha(content), bytes: content.length, deps: [], partNumber: 1 });
  };
  for (const { id } of archive.workspaces) {
    entity(
      "workspace",
      id,
      `workspaces/${id}/metadata.json`,
      JSON.stringify({
        id,
        slug: id,
        name: `Backup ${id}`,
        description: null,
        isDefault: 0,
        agentId: null,
        kind: "workspace",
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
  }
  if (archive.kind === "full") {
    const bundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: VERSION,
      sourceRoots: { state: "/data/state", home: "/home/node/.1p", cfg: "state" },
      includesSecrets: false,
      configKeys: ["ui"],
      files: [],
      databases: [],
      rows: [],
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    files.push([INSTANCE_ARCHIVE_PATHS.config, JSON.stringify({ ui: { theme: "dark" } })]);
    entity("instance", "instance", INSTANCE_ARCHIVE_PATHS.primary, JSON.stringify(bundle));
  }
  const manifest = {
    schemaVersion: 7,
    exportId: "exp1",
    partNumber: 1,
    partCount: 1,
    platformVersion: VERSION,
    createdAt: NOW,
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    scope:
      archive.kind === "full"
        ? { kind: "instance" }
        : { kind: "projects", projectIds: archive.projects.map((project) => project.sourceId) },
    projects: archive.projects.map((project) => ({
      sourceId: project.sourceId,
      name: project.name,
      description: null,
      isDefault: project.isDefault === true,
      ...(project.isPinned !== undefined ? { isPinned: project.isPinned } : {}),
      defaultWorkspaceSourceId: project.home,
      ...(project.pools ?? BACKUP),
    })),
    memberships: archive.workspaces.flatMap(({ id, project, access }) =>
      project
        ? [{ sourceProjectId: project, entityType: "workspace", sourceEntityId: id, access: access ?? "use" }]
        : [],
    ),
    globalLinks: archive.workspaces.flatMap((workspace) =>
      workspace.everyProject
        ? [{ entityType: "workspace", sourceEntityId: workspace.id, access: workspace.everyProject }]
        : [],
    ),
    foldSourceConnections: [],
    entities,
    parts: [],
    summary: {
      sourceRuntimeVersion: VERSION,
      sourceInstanceLabel: "Old Arc",
      counts: { workspace: archive.workspaces.length },
      restoredBytes: 1000,
      hasInstanceEntity: archive.kind === "full",
      includesSecrets: false,
      encrypted: false,
    },
  };
  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "exp1" });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
}

/** The fresh check's world for the full restore: nothing beyond the boot defaults. */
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

const checks = () => ({ freshSources: freshWorld(), runtimeVersion: VERSION, oldestMigrationRelease: null });

const chosenItems = (overrides: Partial<ImportResolutionV7> = {}): ImportResolutionV7 => ({
  missingDeps: "skip",
  defaultCollision: "skip",
  selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] },
  ...overrides,
});

/** Stages and previews the archive, and returns the import's id. */
async function previewed(archive: Archive): Promise<string> {
  const { id } = createImportRecord("operator");
  await stageArchive(id, archive);
  startPreview(id, checks());
  await settledBackgroundWork(id);
  expect(getImport(id)?.status, getImport(id)?.error ?? "").toBe("previewed");
  return id;
}

const applyReviewed = (importId: string, resolution: ImportResolutionV7, planDigest: string) =>
  startApply(
    importId,
    { resolution, planDigest, actor: "operator" },
    { requestRestart: vi.fn(async () => "restarting" as const), checks: checks() },
  );

async function runImport(
  archive: Archive,
  resolution: ImportResolutionV7,
  expectedError: string | null = null,
): Promise<ImportStatusResponse> {
  const id = await previewed(archive);
  await applyReviewed(id, resolution, planImportV7(id, resolution).planDigest);
  await settledBackgroundWork(id);
  const rec = getImport(id);
  if (expectedError === null) {
    expect(rec?.error ?? null).toBeNull();
  } else {
    expect(rec?.error).toContain(expectedError);
  }
  return await buildImportStatusResponse(rec!);
}

function settingsOf(projectId: string) {
  const project = getProject(projectId);
  return {
    allowedPools: project?.allowedPools,
    defaultPoolId: project?.defaultPoolId,
    defaultWorkspaceId: project?.defaultWorkspaceId ?? null,
  };
}

const accessOf = (projectId: string, workspaceId: string) =>
  getProjectLink(projectId, "workspace", workspaceId)?.access ?? null;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-existing-projects-"));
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
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify({ agents: { list: [] } }));
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "1p.db"));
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

describe("importing chosen items into projects that are already here", () => {
  it.each([
    ["full", "skip"],
    ["full", "overwrite"],
    ["projects", "skip"],
    ["projects", "overwrite"],
  ] as const)("from a %s backup with %s, keeps their pools and default Workspace", async (kind, defaultCollision) => {
    const studioId = seedInstance();
    const status = await runImport(everyProject(kind, studioId), chosenItems({ defaultCollision }));

    expect(status.status).toBe("applied");
    expect(settingsOf(studioId)).toEqual({ ...HERE, defaultWorkspaceId: "studio-here" });
    expect(settingsOf(DEFAULT_PROJECT_ID)).toEqual({ ...HERE, defaultWorkspaceId: "here-home" });
    // The items themselves arrive, the backup's home among them as an ordinary Workspace.
    expect(accessOf(studioId, "studio-backup")).toBe("manage");
    expect(accessOf(DEFAULT_PROJECT_ID, "default-extra")).toBe("use");
    // A project the import creates takes the backup's.
    expect(settingsOf(FRESH_PROJECT_ID)).toEqual({ ...BACKUP, defaultWorkspaceId: "fresh-home" });
    // The result names the projects that were here, never the created one.
    expect(status.existingProjects).toEqual([
      { projectId: DEFAULT_PROJECT_ID, name: getProject(DEFAULT_PROJECT_ID)!.name, defaultWorkspace: "kept" },
      { projectId: studioId, name: "Studio", defaultWorkspace: "kept" },
    ]);
  });

  it("keeps the default Workspace when the backup's is one already here that is added to the project", async () => {
    const studioId = seedInstance();
    await runImport(
      {
        kind: "projects",
        projects: [{ sourceId: studioId, name: "Studio", home: "studio-notes" }],
        workspaces: [{ id: "studio-notes", project: studioId, access: "manage" }],
      },
      chosenItems({ linkExistingToProjects: ["workspace:studio-notes"] }),
    );
    expect(settingsOf(studioId).defaultWorkspaceId).toBe("studio-here");
  });

  it("gives a project without a default Workspace the backup's, and says so", async () => {
    const studioId = seedInstance({ studioHome: false });
    const status = await runImport(everyProject("full", studioId), chosenItems());
    expect(settingsOf(studioId)).toEqual({ ...HERE, defaultWorkspaceId: "studio-backup" });
    expect(status.existingProjects).toContainEqual({
      projectId: studioId,
      name: "Studio",
      defaultWorkspace: "set",
      defaultWorkspaceName: "Backup studio-backup",
    });
  });
});

describe("importing chosen items from a backup whose projects' allowed pools couldn't be read", () => {
  it.each(["skip", "overwrite"] as const)("with %s, leaves the pools of projects already here", async (collision) => {
    const studioId = seedInstance();
    await runImport(withUnreadablePools(everyProject("full", studioId)), chosenItems({ defaultCollision: collision }));
    expect(settingsOf(DEFAULT_PROJECT_ID)).toMatchObject(HERE);
    expect(settingsOf(studioId)).toMatchObject(HERE);
    expect(getProject(FRESH_PROJECT_ID)).toMatchObject({ allowedPoolsUnreadable: true });
  });
});

describe("importing chosen items into a project the operator chose", () => {
  it("keeps that project's pools and default Workspace", async () => {
    const studioId = seedInstance();
    const status = await runImport(
      {
        kind: "full",
        projects: [{ sourceId: FRESH_PROJECT_ID, name: "Fresh", home: "fresh-home" }],
        workspaces: [{ id: "fresh-home", project: FRESH_PROJECT_ID, access: "manage" }],
      },
      chosenItems({ projectIdMap: { [FRESH_PROJECT_ID]: studioId } }),
    );
    expect(getProject(FRESH_PROJECT_ID)).toBeNull();
    expect(accessOf(studioId, "fresh-home")).toBe("manage");
    expect(settingsOf(studioId)).toEqual({ ...HERE, defaultWorkspaceId: "studio-here" });
    expect(status.existingProjects).toEqual([{ projectId: studioId, name: "Studio", defaultWorkspace: "kept" }]);
  });
});

describe("a kept item", () => {
  const notesOnly = (studioId: string, home: string | null = null): Archive => ({
    kind: "projects",
    projects: [{ sourceId: studioId, name: "Studio", home }],
    workspaces: [{ id: "studio-notes", project: studioId, access: "manage" }],
  });
  const added = { linkExistingToProjects: ["workspace:studio-notes"] };

  it("keeps its access when it already belongs to the project, also when it is added to it", async () => {
    const studioId = seedInstance();
    await runImport(notesOnly(studioId), chosenItems(added));
    expect(accessOf(studioId, "studio-notes")).toBe("use");
  });

  it("takes the backup's access when it is overwritten", async () => {
    const studioId = seedInstance();
    await runImport(notesOnly(studioId), chosenItems({ defaultCollision: "overwrite" }));
    expect(accessOf(studioId, "studio-notes")).toBe("manage");
  });

  it("takes the backup's access when it did not belong to the project", async () => {
    const studioId = seedInstance();
    insertWorkspace("loose-notes");
    await runImport(
      {
        kind: "projects",
        projects: [{ sourceId: studioId, name: "Studio", home: null }],
        workspaces: [{ id: "loose-notes", project: studioId, access: "manage" }],
      },
      chosenItems({ linkExistingToProjects: ["workspace:loose-notes"] }),
    );
    expect(accessOf(studioId, "loose-notes")).toBe("manage");
  });

  it("does not become the default Workspace of a project that may only use it", async () => {
    const studioId = seedInstance({ studioHome: false });
    const status = await runImport(notesOnly(studioId, "studio-notes"), chosenItems(added));
    expect(accessOf(studioId, "studio-notes")).toBe("use");
    expect(settingsOf(studioId).defaultWorkspaceId).toBeNull();
    expect(status.existingProjects).toEqual([{ projectId: studioId, name: "Studio", defaultWorkspace: "none" }]);
  });

  it("can become the default Workspace of a project without one, under its name here", async () => {
    const studioId = seedInstance({ studioHome: false });
    insertWorkspace("loose-files");
    const status = await runImport(
      {
        kind: "projects",
        projects: [{ sourceId: studioId, name: "Studio", home: "loose-files" }],
        workspaces: [{ id: "loose-files", project: studioId, access: "manage" }],
      },
      chosenItems({ linkExistingToProjects: ["workspace:loose-files"] }),
    );
    expect(settingsOf(studioId).defaultWorkspaceId).toBe("loose-files");
    expect(status.existingProjects).toEqual([
      { projectId: studioId, name: "Studio", defaultWorkspace: "set", defaultWorkspaceName: "Here loose-files" },
    ]);
  });

  it("keeps the access every project has to it", async () => {
    const studioId = seedInstance();
    insertWorkspace("shared-notes");
    setGlobalLink({ entityType: "workspace", entityId: "shared-notes", access: "use" });
    await runImport(
      {
        kind: "projects",
        projects: [{ sourceId: studioId, name: "Studio", home: null }],
        workspaces: [{ id: "shared-notes", everyProject: "manage" }],
      },
      chosenItems({ linkExistingToProjects: ["workspace:shared-notes"] }),
    );
    expect(getGlobalLink("workspace", "shared-notes")?.access).toBe("use");
  });
});

const poolLines = (status: ImportStatusResponse) =>
  status.checklist.filter((item) => item.kind === "chooseAccountPools").map((item) => item.label);

describe("the review of a created project's pools, read from this Arc's own", () => {
  const fresh: Archive = {
    kind: "projects",
    projects: [{ sourceId: FRESH_PROJECT_ID, name: "Fresh", home: "fresh-home" }],
    workspaces: [{ id: "fresh-home", project: FRESH_PROJECT_ID, access: "manage" }],
  };
  const setPool = (id: string, name: string) =>
    writeAccountPool({ id, name, isDefault: false, accountOrder: [], strategy: { kind: "inherit" } });
  const routingDb = () => join(tmp, "routing.db");
  const useStore = (path: string | null) => {
    setRoutingDbPathForTests(path);
    resetRoutingDbDegradedWarnForTests();
  };

  beforeEach(() => {
    useStore(routingDb());
    setPool("backup-pool", "Work");
  });
  afterEach(() => useStore(null));

  it("names the pool here, and refuses the import once that pool is renamed", async () => {
    const id = await previewed(fresh);
    const plan = planImportV7(id, chosenItems());
    expect(plan.accountPools).toMatchObject({
      poolsReadable: true,
      createdProjects: [{ name: "Fresh", mainPool: "Work" }],
    });
    setPool("backup-pool", "Private");
    await expect(applyReviewed(id, chosenItems(), plan.planDigest)).rejects.toMatchObject({ code: "plan_changed" });
    expect(getProject(FRESH_PROJECT_ID)).toBeNull();
    expect(planImportV7(id, chosenItems()).accountPools?.createdProjects[0]?.mainPool).toBe("Private");
  });

  it("names no pool for a project whose pools could not be read in the backup, which starts the same here", async () => {
    const damaged = { defaultPoolId: "backup-pool", allowedPoolsUnreadable: true as const };
    const id = await previewed({ ...fresh, projects: [{ ...fresh.projects[0], pools: damaged }] });
    const plan = planImportV7(id, chosenItems());
    expect(plan.accountPools).toMatchObject({ createdProjects: [], unreadableProjects: ["Fresh"] });
    await applyReviewed(id, chosenItems(), plan.planDigest);
    await settledBackgroundWork(id);
    expect(getImport(id)?.status).toBe("applied");
    expect(getProject(FRESH_PROJECT_ID)).toMatchObject(damaged);
  });

  it("still imports after a change to a pool the review didn't name", async () => {
    const id = await previewed(fresh);
    const plan = planImportV7(id, chosenItems());
    setPool("other", "Other");
    await applyReviewed(id, chosenItems(), plan.planDigest);
    await settledBackgroundWork(id);
    expect(getImport(id)?.status).toBe("applied");
    expect(settingsOf(FRESH_PROJECT_ID)).toMatchObject(BACKUP);
  });

  it.each([
    [
      "can't be opened",
      () => {
        writeFileSync(join(tmp, "not-a-folder"), "");
        useStore(join(tmp, "not-a-folder", "routing.db"));
      },
    ],
    [
      "was recreated empty",
      () => {
        setRoutingDbPathForTests(null);
        for (const suffix of ["", "-wal", "-shm"]) {
          rmSync(`${routingDb()}${suffix}`, { force: true });
        }
        useStore(routingDb());
      },
    ],
  ])("calls no pool missing when the pool store %s", async (_case, lose) => {
    const id = await previewed(fresh);
    lose();
    expect(planImportV7(id, chosenItems()).accountPools).toMatchObject({ poolsReadable: false, createdProjects: [] });
  });
});

describe("a full restore", () => {
  it("still brings the backup's pools for Default Project and every other project", async () => {
    insertWorkspace("here-home");
    linkWorkspace(DEFAULT_PROJECT_ID, "here-home", "manage");
    setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "here-home");
    updateProject(DEFAULT_PROJECT_ID, HERE);
    const archive = everyProject("full", "aaaaaaaa-0000-4000-8000-000000000002");
    const status = await runImport(archive, chosenItems({ selection: { mode: "all", except: [] } }));

    expect(status.status).toBe("awaiting_restart");
    // Its home is the backup's, written into the one it booted with.
    expect(settingsOf(DEFAULT_PROJECT_ID)).toEqual({ ...BACKUP, defaultWorkspaceId: "here-home" });
    expect(settingsOf(FRESH_PROJECT_ID)).toEqual({ ...BACKUP, defaultWorkspaceId: "fresh-home" });
    expect(status.existingProjects).toBeUndefined();
    expect(poolLines(status)).toEqual([]);
  });

  it("keeps allowed pools that couldn't be read unreadable, for Default Project and every other project", async () => {
    insertWorkspace("here-home");
    linkWorkspace(DEFAULT_PROJECT_ID, "here-home", "manage");
    setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "here-home");
    const status = await runImport(
      withUnreadablePools(everyProject("full", "aaaaaaaa-0000-4000-8000-000000000002")),
      chosenItems({ selection: { mode: "all", except: [] } }),
    );

    expect(status.status).toBe("awaiting_restart");
    for (const projectId of [DEFAULT_PROJECT_ID, FRESH_PROJECT_ID]) {
      expect(getProject(projectId)).toMatchObject({ allowedPoolsUnreadable: true, defaultPoolId: "backup-pool" });
      expect(readProjectPoolPolicyStrict(projectId).status).toBe("unavailable");
    }
    // The result names every project whose chats wait for its pools.
    expect(poolLines(status)).toEqual([
      `Choose the account pools of ${getProject(DEFAULT_PROJECT_ID)!.name}`,
      "Choose the account pools of Fresh",
      "Choose the account pools of Studio",
    ]);
  });

  it("still names the projects whose chats wait for their pools when its restart can't be scheduled", async () => {
    insertWorkspace("here-home");
    linkWorkspace(DEFAULT_PROJECT_ID, "here-home", "manage");
    setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "here-home");
    // The restart's journal can't be written: a folder stands where its temporary file goes.
    mkdirSync(join(process.env.PLAYER_ONE_STATE_DIR!, `${PENDING_RESTORE_JOURNAL_PATH}.tmp-${process.pid}`), {
      recursive: true,
    });
    const status = await runImport(
      withUnreadablePools(everyProject("full", "aaaaaaaa-0000-4000-8000-000000000002")),
      chosenItems({ selection: { mode: "all", except: [] } }),
      "the restore could not be scheduled",
    );

    expect(status.status).toBe("needs_attention");
    expect(getProject(FRESH_PROJECT_ID)).toMatchObject({ allowedPoolsUnreadable: true });
    expect(status.checklist.map((item) => item.kind)).toEqual(Array(3).fill("chooseAccountPools"));
  });

  it("applies only isPinned on Default Project when no Default Project items are restored, keeping target pools intact", async () => {
    updateProject(DEFAULT_PROJECT_ID, HERE);
    expect(listPinnedProjectIds()).toEqual([]);

    const archive: Archive = {
      kind: "full",
      projects: [
        { sourceId: DEFAULT_PROJECT_ID, name: "Default", isDefault: true, home: null, isPinned: true, pools: BACKUP },
        { sourceId: FRESH_PROJECT_ID, name: "Fresh", home: "fresh-home", isPinned: false, pools: BACKUP },
      ],
      workspaces: [{ id: "fresh-home", project: FRESH_PROJECT_ID, access: "manage" }],
    };

    const status = await runImport(archive, chosenItems({ selection: { mode: "all", except: [] } }));

    expect(status.status).toBe("awaiting_restart");
    expect(listPinnedProjectIds()).toEqual([DEFAULT_PROJECT_ID]);
    expect(settingsOf(DEFAULT_PROJECT_ID)).toEqual({ ...HERE, defaultWorkspaceId: null });
    expect(settingsOf(FRESH_PROJECT_ID)).toEqual({ ...BACKUP, defaultWorkspaceId: "fresh-home" });
  });

  it("also keeps target pools intact when clearing a Default Project pin with no Default Project items restored", async () => {
    updateProject(DEFAULT_PROJECT_ID, HERE);
    setProjectPinned(DEFAULT_PROJECT_ID, true);

    const archive: Archive = {
      kind: "full",
      projects: [
        {
          sourceId: DEFAULT_PROJECT_ID,
          name: "Default",
          isDefault: true,
          home: null,
          isPinned: false,
          pools: { defaultPoolId: BACKUP.defaultPoolId, allowedPoolsUnreadable: true as const },
        },
        { sourceId: FRESH_PROJECT_ID, name: "Fresh", home: "fresh-home", isPinned: true, pools: BACKUP },
      ],
      workspaces: [{ id: "fresh-home", project: FRESH_PROJECT_ID, access: "manage" }],
    };

    const status = await runImport(archive, chosenItems({ selection: { mode: "all", except: [] } }));

    expect(status.status).toBe("awaiting_restart");
    expect(listPinnedProjectIds()).toEqual([FRESH_PROJECT_ID]);
    expect(settingsOf(DEFAULT_PROJECT_ID)).toEqual({ ...HERE, defaultWorkspaceId: null });
    expect(getProject(DEFAULT_PROJECT_ID)?.allowedPoolsUnreadable).toBeUndefined();
    expect(readProjectPoolPolicyStrict(DEFAULT_PROJECT_ID)).toEqual({ status: "present", ...HERE });
    expect(settingsOf(FRESH_PROJECT_ID)).toEqual({ ...BACKUP, defaultWorkspaceId: "fresh-home" });
  });
});
