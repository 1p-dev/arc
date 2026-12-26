import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../flowdown/runtime/agent-card.js";
import { getMemorySystem, registerMemorySystem } from "../knowledge/memory-systems.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../player-one-db/orchestration-store.js";
import { getProject, setProjectDefaultWorkspace, setProjectLink } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { VERSION } from "../version.js";
import type { FreshCheckSources } from "./fresh-check.js";
import { INSTANCE_ARCHIVE_PATHS, type ImportResolutionV7, type InstanceBundle } from "./full-contracts.js";
import {
  INSTANCE_ENTITY_KEY,
  planImportV7,
  settledBackgroundWork,
  startApply,
  startPreview,
} from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { readPlayerOneAgents } from "./pack-entities.js";
import { flowArchiveSegment } from "./pack.js";
import { getImport } from "./registry.js";
import { replacedBuiltIns } from "./restore-builtins.js";
import { buildImportStatusResponse } from "./restore-state.js";
import { ZipPartWriter } from "./zip-stream.js";

// A full restore brings the source's built-in items across in place of the
// fresh instance's own (operator ruling, 2026-10-01): the `main` agent's
// settings and files, the core Memory Spaces, the contacts in the Main list
// and the Default Project's Home, through the collision machinery's
// overwrite, whatever collision rule the client sends. Engram is never
// written. The review lists what is replaced before the operator confirms.
// Import chosen items, which leaves the instance part out, keeps the target's
// built-in items unless the operator picks overwrite, as before.

const at = () => new Date("2026-10-01T12:00:00.000Z");
const NOW = "2026-10-01T09:00:00.000Z";

let tmp: string;
let savedEnv: Record<string, string | undefined>;

function sha(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function workspacePath(id: string): string {
  return join(tmp, "workspaces", id);
}

function insertWorkspace(row: {
  id: string;
  slug: string;
  name: string;
  agentId: string | null;
  files?: Record<string, string>;
}): void {
  const localPath = workspacePath(row.id);
  mkdirSync(localPath, { recursive: true });
  for (const [name, content] of Object.entries(row.files ?? {})) {
    mkdirSync(join(localPath, name, ".."), { recursive: true });
    writeFileSync(join(localPath, name), content);
  }
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
       VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      ...sqlParams(row.id, row.slug, row.name, localPath, row.agentId, row.agentId ? "agent" : "workspace", NOW, NOW),
    );
}

const ACCESS = JSON.stringify({
  audience: "internal",
  owners: ["main"],
  agents: { "*": { r: false, w: false, s: false }, main: { r: true, w: true, s: true } },
});

/** The fresh target: its own built-in agents, Workspaces, Main's memory, Main list and Home, as a new tenant boots them. */
function bootTarget(): void {
  writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH!,
    JSON.stringify({
      agents: {
        list: [
          { id: "main", name: "Main", workspace: workspacePath("tgt-main") },
          { id: "engram", name: "Engram", workspace: workspacePath("tgt-engram") },
        ],
      },
    }),
  );
  insertWorkspace({
    id: "tgt-main",
    slug: "main",
    name: "main",
    agentId: "main",
    files: { "SOUL.md": "the target's main" },
  });
  insertWorkspace({
    id: "tgt-engram",
    slug: "engram",
    name: "engram",
    agentId: "engram",
    files: { "NOTES.md": "the target's engram" },
  });
  insertWorkspace({
    id: "tgt-main-mem",
    slug: "main-mem",
    name: "main-mem",
    agentId: null,
    files: {
      "README.md": "# Main memory\n\nWhat Main remembers.\n",
      "READ.md": "Read it.\n",
      "WRITE.md": "Write it.\n",
      "system/access.json": ACCESS,
      "memory/notes.md": "the target's memory",
    },
  });
  registerMemorySystem({
    slug: "main-mem",
    workspace_path: workspacePath("tgt-main-mem"),
    system_root: workspacePath("tgt-main-mem"),
    fold_project: null,
    fold_project_id: null,
    fold_endpoint_url: null,
    fold_token_var: null,
    is_legacy_engram: false,
  });
  insertWorkspace({
    id: "tgt-home",
    slug: "default",
    name: "Default",
    agentId: null,
    files: { "plan.md": "the target's home" },
  });
  setProjectLink({ projectId: DEFAULT_PROJECT_ID, entityType: "workspace", entityId: "tgt-home", access: "manage" });
  setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "tgt-home");
  getOrchestrationDb()
    .prepare(
      `INSERT INTO contacts (id, listId, displayName, kind, isPrimary, createdAt, updatedAt)
       VALUES ('c-target', 'list_main', 'Target Person', 'external', 0, ?, ?)`,
    )
    .run(NOW, NOW);
}

function workspaceMeta(id: string, slug: string, agentId: string | null): string {
  return JSON.stringify({
    id,
    slug,
    name: slug,
    description: null,
    isDefault: 0,
    agentId,
    kind: agentId ? "agent" : "workspace",
    createdAt: NOW,
    updatedAt: NOW,
  });
}

/** A one-part backup of the source's whole instance: its built-in items, customised, and the `instance` part. */
async function stageFullBackup(importId: string): Promise<void> {
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];
  const entity = (type: string, id: string, name: string, path: string, content: string, deps: string[] = []) => {
    files.push([path, content]);
    entities.push({ type, id, name, path, sha256: sha(content), bytes: content.length, deps, partNumber: 1 });
  };
  const agent = (
    id: string,
    config: Record<string, unknown>,
    workspaceId: string,
    workspaceFiles: Record<string, string>,
  ) => {
    entity("agent", id, String(config.name), `agents/${id}/config.json`, JSON.stringify({ id, ...config }));
    files.push([`agents/${id}/workspace-row.json`, workspaceMeta(workspaceId, id, id)]);
    for (const [name, content] of Object.entries(workspaceFiles)) {
      files.push([`agents/${id}/workspace/${name}`, content]);
    }
  };
  const workspace = (id: string, slug: string, agentId: string | null, workspaceFiles: Record<string, string>) => {
    entity(
      "workspace",
      id,
      slug,
      `workspaces/${id}/metadata.json`,
      workspaceMeta(id, slug, agentId),
      agentId ? [`agent:${agentId}`] : [],
    );
    for (const [name, content] of Object.entries(workspaceFiles)) {
      files.push([`workspaces/${id}/files/${name}`, content]);
    }
  };

  agent("main", { name: "Jarvis", model: "anthropic/claude-source" }, "src-main", { "SOUL.md": "the source's main" });
  agent("engram", { name: "Engram from the source" }, "src-engram", { "NOTES.md": "the source's engram" });
  workspace("src-main", "main", "main", { "SOUL.md": "the source's main", "plans.md": "the source's plans" });
  workspace("src-engram", "engram", "engram", { "NOTES.md": "the source's engram" });
  workspace("src-main-mem", "main-mem", null, {});
  workspace("src-home", "default", null, { "plan.md": "the source's home" });

  const space = flowArchiveSegment("main-mem");
  entity(
    "memorySystem",
    "main-mem",
    "Main memory",
    `memorySystems/${space}/metadata.json`,
    JSON.stringify({
      slug: "main-mem",
      workspaceId: "src-main-mem",
      rootRelativeToWorkspace: "",
      isLegacyEngram: false,
    }),
    ["workspace:src-main-mem"],
  );
  for (const [name, content] of Object.entries({
    "README.md": "# Main memory\n\nWhat Main remembers.\n",
    "READ.md": "Read it.\n",
    "WRITE.md": "Write it.\n",
    "system/access.json": ACCESS,
    "memory/notes.md": "the source's memory",
  })) {
    files.push([`memorySystems/${space}/files/${name}`, content]);
  }

  entity(
    "contactList",
    "list_main",
    "Main",
    `contactLists/${flowArchiveSegment("list_main")}/bundle.json`,
    JSON.stringify({
      list: { id: "list_main", name: "Main", description: null, createdAt: NOW, updatedAt: NOW },
      contacts: [
        {
          id: "c-source",
          listId: "list_main",
          displayName: "Source Person",
          kind: "external",
          isPrimary: 0,
          metadata: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      channels: [],
    }),
  );

  const config = JSON.stringify({ ui: { theme: "dark" } });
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
  files.push([INSTANCE_ARCHIVE_PATHS.config, config]);
  entity("instance", "instance", "This instance", INSTANCE_ARCHIVE_PATHS.primary, JSON.stringify(bundle));

  const manifest = {
    schemaVersion: 6,
    exportId: "exp1",
    partNumber: 1,
    partCount: 1,
    platformVersion: VERSION,
    createdAt: NOW,
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: true, includeSecrets: false },
    scope: { kind: "allProjects" },
    projects: [
      {
        sourceId: DEFAULT_PROJECT_ID,
        name: "Default",
        description: null,
        defaultWorkspaceSourceId: "src-home",
        isDefault: true,
      },
    ],
    memberships: [
      { sourceProjectId: DEFAULT_PROJECT_ID, entityType: "workspace", sourceEntityId: "src-home", access: "manage" },
    ],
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

/** The fresh check's world: a new tenant, nothing beyond its boot defaults. */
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

async function previewedFullBackup(): Promise<string> {
  bootTarget();
  const rec = createImportRecord("operator");
  await stageFullBackup(rec.id);
  startPreview(rec.id, checks());
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");
  return rec.id;
}

async function apply(importId: string, resolution: ImportResolutionV7): Promise<void> {
  const plan = planImportV7(importId, resolution);
  await startApply(
    importId,
    { resolution, planDigest: plan.planDigest, actor: "operator" },
    { requestRestart: vi.fn(async () => "restarting" as const), now: at, checks: checks() },
  );
  await settledBackgroundWork(importId);
  const rec = getImport(importId);
  expect(rec?.status, rec?.error ?? "").not.toBe("failed");
}

/** An agent of the target's own, with a contact card, that the backup knows nothing of. */
function addAgentSinceBackup(): void {
  const file = process.env.PLAYER_ONE_CONFIG_PATH!;
  const config = JSON.parse(readFileSync(file, "utf-8")) as { agents: { list: Array<Record<string, unknown>> } };
  mkdirSync(workspacePath("tgt-scout"), { recursive: true });
  config.agents.list.push({ id: "scout", workspace: workspacePath("tgt-scout") });
  writeFileSync(file, JSON.stringify(config));
  ensureAgentCard({ agentId: "scout", name: "Skye" });
}

function agentEntry(id: string): Record<string, unknown> | undefined {
  return readPlayerOneAgents().find((agent) => agent.id === id);
}

function read(workspaceId: string, file: string): string {
  return readFileSync(join(workspacePath(workspaceId), file), "utf-8");
}

function mainListContacts(): string[] {
  return (
    getOrchestrationDb()
      .prepare("SELECT displayName FROM contacts WHERE listId = 'list_main' ORDER BY id")
      .all() as Array<{
      displayName: string;
    }>
  ).map((row) => row.displayName);
}

function workspaceIds(): string[] {
  return (getOrchestrationDb().prepare("SELECT id FROM workspaces ORDER BY id").all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-builtins-"));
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

describe("a full restore into a fresh instance", () => {
  it("lists the built-in items it replaces before the operator confirms, never Engram's", async () => {
    const id = await previewedFullBackup();
    const preview = (await buildImportStatusResponse(getImport(id)!)).preview;
    expect(preview?.fullRestore).toBe(true);
    expect(preview?.replacesBuiltIns).toEqual({
      agents: ["Main"],
      memorySpaces: ["Main memory"],
      contactLists: ["Main"],
      workspaces: ["Default"],
    });
  });

  it("lands the source's built-in items in place of the target's, whatever the collision rule says", async () => {
    const id = await previewedFullBackup();
    // The rule the Restore tab sent before the ruling: it no longer keeps the target's built-ins.
    await apply(id, { missingDeps: "skip", defaultCollision: "skip", selection: { mode: "all", except: [] } });

    // Main's settings and files are the source's, in Main's own Workspace: no second one beside it.
    expect(agentEntry("main")).toMatchObject({ name: "Jarvis", model: "anthropic/claude-source" });
    expect(read("tgt-main", "SOUL.md")).toBe("the source's main");
    expect(read("tgt-main", "plans.md")).toBe("the source's plans");
    expect(workspaceIds()).toEqual(["tgt-engram", "tgt-home", "tgt-main", "tgt-main-mem"]);

    // Main's memory is the source's, still registered where it was.
    expect(read("tgt-main-mem", "memory/notes.md")).toBe("the source's memory");
    expect(getMemorySystem("main-mem")?.system_root).toBe(workspacePath("tgt-main-mem"));

    // The Main list holds the source's contacts, and only those.
    expect(mainListContacts()).toEqual(["Source Person"]);

    // The Default Project's Home is the source's, in the target's own Home.
    expect(read("tgt-home", "plan.md")).toBe("the source's home");
    expect(getProject(DEFAULT_PROJECT_ID)?.defaultWorkspaceId).toBe("tgt-home");

    // Engram is never written: its agent and Workspace stay the target's.
    expect(agentEntry("engram")).toMatchObject({ name: "Engram" });
    expect(read("tgt-engram", "NOTES.md")).toBe("the target's engram");
  });

  it("replaces the Main list whole, the card of an agent the backup lacks with it", async () => {
    const id = await previewedFullBackup();
    addAgentSinceBackup();
    await apply(id, { missingDeps: "skip", defaultCollision: "overwrite", selection: { mode: "all", except: [] } });

    expect(mainListContacts()).toEqual(["Source Person"]);
    expect(readAgentCardName("scout")).toBeUndefined();
  });

  it("plans the built-in items as overwrites and Engram's as kept", async () => {
    const id = await previewedFullBackup();
    const plan = planImportV7(id, {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [] },
    });
    // Main, its Workspace, its memory and that memory's Workspace, the Main list and the Home.
    expect(plan.counts).toMatchObject({ overwrite: 6, keep: 2, create: 1, skip: 0 });
  });
});

describe("Import chosen items from a full backup", () => {
  it("keeps the target's built-in items on a clash unless the operator picks overwrite", async () => {
    const id = await previewedFullBackup();
    await apply(id, {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] },
    });

    expect(agentEntry("main")).toMatchObject({ name: "Main" });
    expect(agentEntry("main")?.model).toBeUndefined();
    expect(read("tgt-main", "SOUL.md")).toBe("the target's main");
    expect(existsSync(join(workspacePath("tgt-main"), "plans.md"))).toBe(false);
    expect(read("tgt-main-mem", "memory/notes.md")).toBe("the target's memory");
    expect(mainListContacts()).toEqual(["Target Person"]);
    expect(read("tgt-home", "plan.md")).toBe("the target's home");
    expect(read("tgt-engram", "NOTES.md")).toBe("the target's engram");
  });

  it("with overwrite, replaces the Main list's people and keeps the card of an agent the backup lacks", async () => {
    const id = await previewedFullBackup();
    addAgentSinceBackup();
    await apply(id, {
      missingDeps: "skip",
      defaultCollision: "overwrite",
      selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] },
    });

    expect(readAgentCardName("scout")?.name).toBe("Skye");
    // The backup's list has no card for Main, so Main's pack names it.
    expect(readAgentCardName("main")?.name).toBe("Jarvis");
    expect(mainListContacts().toSorted()).toEqual(["Jarvis", "Skye", "Source Person"]);
  });
});

describe("the built-in items a full restore would replace, before the backup is here", () => {
  it("are every built-in item this instance has, by its names here, never Engram's", () => {
    bootTarget();
    expect(replacedBuiltIns()).toEqual({
      agents: ["Main"],
      memorySpaces: ["Main memory"],
      contactLists: ["Main"],
      workspaces: ["Default"],
    });
  });
});
