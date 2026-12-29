import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../chat-catalog/store.js";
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
import { agentApplier } from "./apply-entities.js";
import type { ApplyContext } from "./apply-types.js";
import type { FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  type EntityTypeV7,
  type FullRestoreLeftOut,
  type ImportResolutionV7,
  type InstanceBundle,
} from "./full-contracts.js";
import {
  INSTANCE_ENTITY_KEY,
  planImportV7,
  planImportV7WithOperations,
  settledBackgroundWork,
  startApply,
  startPreview,
} from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import type { EntityDiff } from "./import-types.js";
import {
  installBackupJobNoticeDeliver,
  notifyBackupJobEnded,
  resetBackupJobNoticeCacheForTests,
} from "./job-notice.js";
import { readPlayerOneAgents } from "./pack-entities.js";
import { flowArchiveSegment } from "./pack.js";
import { getImport, setImportStartedBySessionKeyIfUnset, updateImportStatus } from "./registry.js";
import { replacedBuiltIns } from "./restore-builtins.js";
import { RestoreHoldCollector } from "./restore-hold.js";
import { resolveFullRestoreLeftOut } from "./restore-kept-items.js";
import { buildImportStatusResponse, readRestoreState } from "./restore-state.js";
import { createBackupStatusTool } from "./status-tool.js";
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
function bootTarget(options?: {
  mainFiles?: Record<string, string>;
  homeFiles?: Record<string, string>;
  extraAgents?: Array<{ id: string; name: string; workspaceId: string; files?: Record<string, string> }>;
  chats?: Array<{ sessionKey: string; title: string }>;
}): void {
  const extraAgents = options?.extraAgents ?? [];
  writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH!,
    JSON.stringify({
      agents: {
        list: [
          { id: "main", name: "Main", workspace: workspacePath("tgt-main") },
          { id: "engram", name: "Engram", workspace: workspacePath("tgt-engram") },
          ...extraAgents.map((agent) => ({
            id: agent.id,
            name: agent.name,
            workspace: workspacePath(agent.workspaceId),
          })),
        ],
      },
    }),
  );
  insertWorkspace({
    id: "tgt-main",
    slug: "main",
    name: "main",
    agentId: "main",
    files: { "SOUL.md": "the target's main", ...options?.mainFiles },
  });
  for (const agent of extraAgents) {
    insertWorkspace({
      id: agent.workspaceId,
      slug: agent.id,
      name: agent.id,
      agentId: agent.id,
      files: agent.files,
    });
  }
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
    files: { "plan.md": "the target's home", ...options?.homeFiles },
  });
  setProjectLink({ projectId: DEFAULT_PROJECT_ID, entityType: "workspace", entityId: "tgt-home", access: "manage" });
  setProjectDefaultWorkspace(DEFAULT_PROJECT_ID, "tgt-home");
  getOrchestrationDb()
    .prepare(
      `INSERT INTO contacts (id, listId, displayName, kind, isPrimary, createdAt, updatedAt)
       VALUES ('c-target', 'list_main', 'Target Person', 'external', 0, ?, ?)`,
    )
    .run(NOW, NOW);
  if (options?.chats?.length) {
    importChats(
      options.chats.map((chat, i) => ({
        sessionKey: chat.sessionKey,
        sessionId: `sess-target-${i}`,
        agentId: "main",
        title: chat.title,
        createdAt: NOW,
        updatedAt: NOW,
      })),
    );
  }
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
async function stageFullBackup(
  importId: string,
  options?: {
    mainAgentFiles?: Record<string, string>;
    mainWorkspaceFiles?: Record<string, string>;
    homeFiles?: Record<string, string>;
    extraAgents?: Array<{ id: string; name: string; workspaceId: string; files: Record<string, string> }>;
    tamperInstanceFile?: boolean;
    includeEngram?: boolean;
    small4Items?: boolean;
    chats?: Array<{ sessionKey: string; title: string }>;
    unwritableAgent?: { id: string; name: string };
    corruptSkill?: { id: string; name: string };
    unwrittenSystemNote?: { id: string; name: string };
    missingDepWorkspace?: { id: string; name: string; missingDep: string };
    summaryCountsOverride?: Partial<Record<EntityTypeV7, number>>;
    duplicateEntity?: boolean;
  },
): Promise<void> {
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

  const includeEngram = options?.includeEngram !== false && !options?.small4Items;
  agent("main", { name: "Jarvis", model: "anthropic/claude-source" }, "src-main", {
    "SOUL.md": "the source's main",
    ...options?.mainAgentFiles,
  });
  if (includeEngram) {
    agent("engram", { name: "Engram from the source" }, "src-engram", { "NOTES.md": "the source's engram" });
  }
  workspace("src-main", "main", "main", {
    "SOUL.md": "the source's main",
    "plans.md": "the source's plans",
    ...options?.mainWorkspaceFiles,
  });
  if (includeEngram) {
    workspace("src-engram", "engram", "engram", { "NOTES.md": "the source's engram" });
  }
  for (const extra of options?.extraAgents ?? []) {
    agent(extra.id, { name: extra.name }, extra.workspaceId, extra.files);
    workspace(extra.workspaceId, extra.id, extra.id, extra.files);
  }
  if (!options?.small4Items) {
    workspace("src-main-mem", "main-mem", null, {});
  }
  workspace("src-home", "default", null, { "plan.md": "the source's home", ...options?.homeFiles });

  if (!options?.small4Items) {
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
  }

  for (const chat of options?.chats ?? []) {
    const seg = flowArchiveSegment(chat.sessionKey);
    const transcriptPath = `chats/${seg}/transcript.jsonl`;
    const transcript = `${JSON.stringify({ type: "session", version: 3, id: `src-${seg}`, timestamp: NOW })}\n`;
    const chatPath = `chats/${seg}/chat.json`;
    const chatJson = JSON.stringify({
      bundleVersion: 2,
      sessionKey: chat.sessionKey,
      sessionId: `src-${seg}`,
      agentId: "main",
      projectId: DEFAULT_PROJECT_ID,
      title: chat.title,
      transcript: { path: transcriptPath },
    });
    files.push([transcriptPath, transcript], [chatPath, chatJson]);
    entities.push({
      type: "chat",
      id: chat.sessionKey,
      name: chat.title,
      path: chatPath,
      sha256: sha(chatJson),
      bytes: chatJson.length,
      deps: [],
      partNumber: 1,
      logicalKey: chat.sessionKey,
    });
  }

  if (options?.unwritableAgent) {
    const { id, name } = options.unwritableAgent;
    entity("agent", id, name, `agents/${id}/config.json`, JSON.stringify({ id, name }));
  }

  if (options?.corruptSkill) {
    const { id, name } = options.corruptSkill;
    const path = `skills/${id}/SKILL.md`;
    const body = "# Corrupted skill body\n";
    files.push([path, body]);
    entities.push({
      type: "skill",
      id,
      name,
      path,
      sha256: sha("# Expected body before corruption\n"),
      bytes: body.length,
      deps: [],
      partNumber: 1,
    });
  }

  if (options?.unwrittenSystemNote) {
    const { id, name } = options.unwrittenSystemNote;
    entity("systemNote", id, name, `system-notes/${id}/NOTES.md`, "# Notes for a skill not bundled here\n");
  }

  if (options?.missingDepWorkspace) {
    const { id, name, missingDep } = options.missingDepWorkspace;
    entity("workspace", id, name, `workspaces/${id}/metadata.json`, workspaceMeta(id, id, null), [missingDep]);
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
  if (options?.tamperInstanceFile) {
    const logo = "original-logo";
    bundle.files.push({
      censusKey: "path:state:branding",
      root: "state",
      path: "branding/logo.txt",
      archivePath: "instance/files/state/branding/logo.txt",
      bytes: logo.length,
      sha256: sha(logo),
      mode: null,
      secret: false,
    });
    files.push(["instance/files/state/branding/logo.txt", "tampered-logo"]);
  }
  files.push([INSTANCE_ARCHIVE_PATHS.config, config]);
  entity("instance", "instance", "This instance", INSTANCE_ARCHIVE_PATHS.primary, JSON.stringify(bundle));
  if (options?.duplicateEntity && entities.length > 0) {
    entities.push({ ...entities[0] });
  }

  const manifest = {
    schemaVersion: options?.summaryCountsOverride ? 7 : 6,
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
    ...(options?.summaryCountsOverride
      ? {
          summary: {
            sourceRuntimeVersion: VERSION,
            sourceInstanceLabel: "old-arc",
            counts: options.summaryCountsOverride,
            restoredBytes: 1000,
            hasInstanceEntity: true,
            includesSecrets: false,
            encrypted: false,
          },
        }
      : {}),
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

async function previewedFullBackup(options?: {
  boot?: Parameters<typeof bootTarget>[0];
  backup?: Parameters<typeof stageFullBackup>[1];
}): Promise<string> {
  bootTarget(options?.boot);
  const rec = createImportRecord("operator");
  await stageFullBackup(rec.id, options?.backup);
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

  it("excludes instance from restored counts and records Engram and its workspace under notRestored.engram", async () => {
    const id = await previewedFullBackup();
    await apply(id, { missingDeps: "skip", defaultCollision: "overwrite", selection: { mode: "all", except: [] } });

    const rec = getImport(id)!;
    const state = readRestoreState(rec);
    // 8 non-instance items in backup: 6 restored, 2 Engram items kept; instance:instance excluded from both.
    expect(state.progress).toEqual({ entitiesDone: 6, entitiesTotal: 6 });
    expect(state.applyResult).toEqual({ applied: 6, skipped: 2 });

    const status = await buildImportStatusResponse(rec);
    expect(status.progress).toEqual({ entitiesDone: 6, entitiesTotal: 6 });
    expect(status.notRestored).toEqual({
      engram: { names: ["Engram", "its workspace"], total: 2 },
      collidingChats: { names: [], total: 0 },
      alreadyHere: { names: [], total: 0 },
      missingDep: { names: [], total: 0 },
      other: { items: [], total: 0 },
    });

    // Once the restart settles the row to `applied`, `backup_status` reports the same counts and grouped names.
    updateImportStatus(id, "applied", { appliedAt: Date.now() });
    const toolRes = (await createBackupStatusTool().execute("call-counts", { importId: id })) as {
      content: Array<{ text: string }>;
    };
    const out = JSON.parse(toolRes.content[0].text) as {
      imports: Array<{ progress: string; notRestored?: FullRestoreLeftOut }>;
    };
    expect(out.imports[0].progress).toContain("applied (6 applied, 2 skipped)");
    expect(out.imports[0].notRestored).toEqual({
      engram: { names: ["Engram", "its workspace"], total: 2 },
      collidingChats: { names: [], total: 0 },
      alreadyHere: { names: [], total: 0 },
      missingDep: { names: [], total: 0 },
      other: { items: [], total: 0 },
    });
  });

  it("counts a small 4-item backup with nothing left out as 4 of 4 (never 5 of 4) and omits notRestored on status tool", async () => {
    const id = await previewedFullBackup({ backup: { small4Items: true } });
    await apply(id, { missingDeps: "skip", defaultCollision: "overwrite", selection: { mode: "all", except: [] } });

    const rec = getImport(id)!;
    const state = readRestoreState(rec);
    expect(state.progress).toEqual({ entitiesDone: 4, entitiesTotal: 4 });
    expect(state.applyResult).toEqual({ applied: 4, skipped: 0 });

    const status = await buildImportStatusResponse(rec);
    const inBackup = Object.entries(status.preview?.summary.counts ?? {})
      .filter(([type]) => type !== "instance")
      .reduce((sum, [, count]) => sum + (count ?? 0), 0);
    expect(inBackup).toBe(4);
    expect(status.notRestored).toEqual({
      engram: { names: [], total: 0 },
      collidingChats: { names: [], total: 0 },
      alreadyHere: { names: [], total: 0 },
      missingDep: { names: [], total: 0 },
      other: { items: [], total: 0 },
    });

    updateImportStatus(id, "applied", { appliedAt: Date.now() });
    const toolRes = (await createBackupStatusTool().execute("call-none-kept", { importId: id })) as {
      content: Array<{ text: string }>;
    };
    const out = JSON.parse(toolRes.content[0].text) as {
      imports: Array<{ progress: string; notRestored?: FullRestoreLeftOut }>;
    };
    expect(out.imports[0].progress).toContain("applied (4 applied, 0 skipped)");
    expect(out.imports[0]).not.toHaveProperty("notRestored");
  });

  it("accounts for every non-instance item in one restore: restored + all notRestored groups = inBackup", async () => {
    const id = await previewedFullBackup({
      boot: {
        chats: [{ sessionKey: "agent:main:main", title: "Live Welcome" }],
      },
      backup: {
        chats: [{ sessionKey: "agent:main:main", title: "Backup Welcome" }],
        unwritableAgent: { id: "bad_agent!", name: "Bad Agent" },
        corruptSkill: { id: "corrupt-skill", name: "Corrupt skill" },
        unwrittenSystemNote: { id: "no-such-bundled-skill", name: "Orphan skill note" },
      },
    });
    await apply(id, { missingDeps: "skip", defaultCollision: "skip", selection: { mode: "all", except: [] } });

    const rec = getImport(id)!;
    const status = await buildImportStatusResponse(rec);
    const inBackup = Object.entries(status.preview?.summary.counts ?? {})
      .filter(([type]) => type !== "instance")
      .reduce((sum, [, count]) => sum + (count ?? 0), 0);
    // 12 non-instance items: 6 restored + 2 Engram + 1 colliding chat + 3 other (unwritable agent, corrupt skill, unwritten systemNote).
    expect(inBackup).toBe(12);
    expect(status.progress?.entitiesDone).toBe(6);
    expect(status.notRestored).toEqual({
      engram: { names: ["Engram", "its workspace"], total: 2 },
      collidingChats: { names: ["Backup Welcome"], total: 1 },
      alreadyHere: { names: [], total: 0 },
      missingDep: { names: [], total: 0 },
      other: {
        items: [
          { name: "Bad Agent" },
          { name: "Corrupt skill", problem: "checksum_mismatch" },
          { name: "Orphan skill note" },
        ],
        total: 3,
      },
    });
    const notRestored = status.notRestored!;
    expect(
      status.progress.entitiesDone +
        notRestored.engram.total +
        (notRestored.collidingChats?.total ?? 0) +
        notRestored.alreadyHere.total +
        notRestored.missingDep.total +
        notRestored.other.total,
    ).toBe(inBackup);

    // `backup_status` and the finish notice include the unrestorable corrupt skill
    // in `skipped` (6 applied, 6 skipped), matching the page's 6 of 12.
    expect(readRestoreState(rec).applyResult).toEqual({ applied: 6, skipped: 6 });
    setImportStartedBySessionKeyIfUnset(id, "agent:main:webchat:finish-counts");
    updateImportStatus(id, "applied", { appliedAt: Date.now() });
    const toolRes = (await createBackupStatusTool().execute("call-all-kinds", { importId: id })) as {
      content: Array<{ text: string }>;
    };
    const out = JSON.parse(toolRes.content[0].text) as { imports: Array<{ progress: string }> };
    expect(out.imports[0].progress).toContain("applied (6 applied, 6 skipped)");

    const notices: Array<{ input: { kind: string; text?: string; data?: Record<string, unknown> } }> = [];
    installBackupJobNoticeDeliver(async (params) => {
      notices.push(params as { input: { kind: string; text?: string; data?: Record<string, unknown> } });
      return { deliveryId: "notice-1", status: "queued" };
    });
    try {
      await notifyBackupJobEnded({ kind: "import", id, outcome: "completed" });
    } finally {
      installBackupJobNoticeDeliver(undefined);
      resetBackupJobNoticeCacheForTests();
    }
    expect(notices).toHaveLength(1);
    expect(notices[0].input.text).toContain("was applied (6 applied, 6 skipped)");
    expect(notices[0].input.data).toMatchObject({ applied: 6, skipped: 6 });
  });

  it("counts backup items from master.entities (each once) when manifest.summary.counts is too small", async () => {
    const id = await previewedFullBackup({
      backup: {
        small4Items: true,
        summaryCountsOverride: { agent: 1, instance: 1 },
        duplicateEntity: true,
      },
    });
    const rec = getImport(id)!;
    const status = await buildImportStatusResponse(rec);
    // The archive lied that it held only 1 agent, and duplicated agent:main in entities;
    // the preview still counts the 4 distinct non-instance items from master.entities.
    expect(status.preview?.summary.counts).toEqual({ agent: 1, workspace: 2, contactList: 1, instance: 1 });
    const inBackup = Object.entries(status.preview?.summary.counts ?? {})
      .filter(([type]) => type !== "instance")
      .reduce((sum, [, count]) => sum + (count ?? 0), 0);
    expect(inBackup).toBe(4);

    await apply(id, { missingDeps: "skip", defaultCollision: "overwrite", selection: { mode: "all", except: [] } });
    const after = await buildImportStatusResponse(getImport(id)!);
    expect(after.progress).toEqual({ entitiesDone: 4, entitiesTotal: 4 });
  });

  it("classifies all four notRestored groups including missingDep in one backup plan and sums to inBackup", async () => {
    const id = await previewedFullBackup({
      boot: {
        chats: [{ sessionKey: "agent:main:main", title: "Live Welcome" }],
      },
      backup: {
        chats: [{ sessionKey: "agent:main:main", title: "Backup Welcome" }],
        unwritableAgent: { id: "bad_agent!", name: "Bad Agent" },
        corruptSkill: { id: "corrupt-skill", name: "Corrupt skill" },
        missingDepWorkspace: { id: "ws-needs-skill", name: "Broken project", missingDep: "skill:absent-skill" },
      },
    });

    const rec = getImport(id)!;
    const diff = JSON.parse(rec.diffJson!) as EntityDiff[];
    const state = readRestoreState(rec);
    const planned = planImportV7WithOperations(id, {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [] },
    });
    const leftOut = resolveFullRestoreLeftOut({
      entities: planned.operations,
      diff,
      itemProblems: state.itemProblems ?? state.preview?.itemProblems ?? [],
    });
    const plannedRestored = planned.operations.filter(
      (op) => !op.sourceKey.startsWith("instance:") && (op.operation === "create" || op.operation === "overwrite"),
    ).length;
    const inBackup = Object.entries(state.preview?.summary.counts ?? {})
      .filter(([type]) => type !== "instance")
      .reduce((sum, [, count]) => sum + (count ?? 0), 0);

    expect(leftOut).toEqual({
      engram: { names: ["Engram", "its workspace"], total: 2 },
      collidingChats: { names: ["Backup Welcome"], total: 1 },
      alreadyHere: { names: [], total: 0 },
      missingDep: { names: ["Broken project"], total: 1 },
      other: {
        items: [{ name: "Bad Agent" }, { name: "Corrupt skill", problem: "checksum_mismatch" }],
        total: 2,
      },
    });
    expect(
      plannedRestored +
        leftOut.engram.total +
        (leftOut.collidingChats?.total ?? 0) +
        leftOut.alreadyHere.total +
        leftOut.missingDep.total +
        leftOut.other.total,
    ).toBe(inBackup);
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

const COMPLETED_WORKSPACE_STATE = `${JSON.stringify({ version: 1, setupCompletedAt: NOW }, null, 2)}\n`;
const UNFINISHED_WORKSPACE_STATE = `${JSON.stringify({ version: 1, bootstrapSeededAt: NOW }, null, 2)}\n`;

describe("BOOTSTRAP.md on a full restore", () => {
  it("removes BOOTSTRAP.md from main only when the restored state marks setup complete", async () => {
    const id = await previewedFullBackup({
      boot: {
        mainFiles: {
          "BOOTSTRAP.md": "# target main bootstrap\n",
          ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE,
        },
        homeFiles: { "BOOTSTRAP.md": "# target home bootstrap\n" },
        extraAgents: [
          {
            id: "general",
            name: "General",
            workspaceId: "tgt-general",
            files: {
              "SOUL.md": "target general",
              "BOOTSTRAP.md": "# target general bootstrap\n",
              ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE,
            },
          },
        ],
      },
      backup: {
        mainAgentFiles: { ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
        mainWorkspaceFiles: { ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
        homeFiles: { ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
        extraAgents: [
          {
            id: "general",
            name: "General",
            workspaceId: "src-general",
            files: { "SOUL.md": "source general", ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
          },
        ],
      },
    });

    await apply(id, { missingDeps: "skip", defaultCollision: "overwrite", selection: { mode: "all", except: [] } });

    expect(existsSync(join(workspacePath("tgt-main"), "BOOTSTRAP.md"))).toBe(false);
    expect(read("tgt-main", "SOUL.md")).toBe("the source's main");
    // Only main's BOOTSTRAP.md is removed; other agents and workspaces keep theirs.
    expect(read("tgt-general", "BOOTSTRAP.md")).toBe("# target general bootstrap\n");
    expect(read("tgt-home", "BOOTSTRAP.md")).toBe("# target home bootstrap\n");
  });

  it("keeps main's BOOTSTRAP.md when the restored state does not mark setup complete", async () => {
    const id = await previewedFullBackup({
      boot: {
        mainFiles: {
          "BOOTSTRAP.md": "# target main bootstrap\n",
          ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE,
        },
      },
      backup: {
        mainAgentFiles: { ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE },
        mainWorkspaceFiles: { ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE },
      },
    });

    await apply(id, { missingDeps: "skip", defaultCollision: "skip", selection: { mode: "all", except: [] } });

    expect(read("tgt-main", "BOOTSTRAP.md")).toBe("# target main bootstrap\n");
    expect(read("tgt-main", "SOUL.md")).toBe("the source's main");
  });

  it("keeps main's BOOTSTRAP.md on a selective import even with overwrite and completed setup", async () => {
    const id = await previewedFullBackup({
      boot: {
        mainFiles: {
          "BOOTSTRAP.md": "# target main bootstrap\n",
          ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE,
        },
      },
      backup: {
        mainAgentFiles: { ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
        mainWorkspaceFiles: { ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
      },
    });

    await apply(id, {
      missingDeps: "skip",
      defaultCollision: "overwrite",
      selection: { mode: "all", except: [INSTANCE_ENTITY_KEY] },
    });

    expect(read("tgt-main", "BOOTSTRAP.md")).toBe("# target main bootstrap\n");
  });

  it("restores main's BOOTSTRAP.md byte-for-byte when the agent applier's fsUndo runs", async () => {
    bootTarget({
      mainFiles: {
        ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE,
      },
    });
    const bootstrapPath = join(workspacePath("tgt-main"), "BOOTSTRAP.md");
    const originalBytes = Buffer.from("# first-run caf\u00e9\n", "latin1");
    writeFileSync(bootstrapPath, originalBytes, { mode: 0o600 });

    const stagingDir = join(tmp, "direct-stage");
    mkdirSync(join(stagingDir, "agents", "main", "workspace", ".1p"), { recursive: true });
    writeFileSync(
      join(stagingDir, "agents", "main", "config.json"),
      JSON.stringify({ id: "main", name: "Jarvis", model: "anthropic/claude-source" }),
    );
    writeFileSync(join(stagingDir, "agents", "main", "workspace", "SOUL.md"), "the source's main");
    writeFileSync(
      join(stagingDir, "agents", "main", "workspace", ".1p", "workspace-state.json"),
      COMPLETED_WORKSPACE_STATE,
    );

    const fsUndo: Array<() => void | Promise<void>> = [];
    const entity = {
      type: "agent",
      id: "main",
      name: "Jarvis",
      path: "agents/main/config.json",
      sha256: "0".repeat(64),
      bytes: 0,
      deps: [],
      partNumber: 1,
    } as Parameters<typeof agentApplier.apply>[0];

    await agentApplier.apply(entity, {
      stagingDir,
      resolution: "overwrite",
      includeSecrets: false,
      hold: new RestoreHoldCollector(),
      fsUndo,
      fsCleanup: [],
    } as ApplyContext);

    expect(existsSync(bootstrapPath)).toBe(false);

    for (const step of fsUndo.toReversed()) {
      await step();
    }

    expect(readFileSync(bootstrapPath).equals(originalBytes)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(bootstrapPath).mode & 0o777).toBe(0o600);
    }
    expect(read("tgt-main", "SOUL.md")).toBe("the target's main");
  });

  it("puts main's BOOTSTRAP.md back when a full restore stops after main's files were written", async () => {
    const id = await previewedFullBackup({
      boot: {
        mainFiles: {
          "BOOTSTRAP.md": "# target main bootstrap\n",
          ".1p/workspace-state.json": UNFINISHED_WORKSPACE_STATE,
        },
      },
      backup: {
        mainAgentFiles: { ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
        mainWorkspaceFiles: { ".1p/workspace-state.json": COMPLETED_WORKSPACE_STATE },
        tamperInstanceFile: true,
      },
    });
    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [] },
    };
    const plan = planImportV7(id, resolution);
    await startApply(
      id,
      { resolution, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), now: at, checks: checks() },
    );
    await settledBackgroundWork(id);

    const rec = getImport(id);
    expect(rec?.status).toBe("failed");
    expect(rec?.error).toContain("does not match its checksum");
    expect(read("tgt-main", "BOOTSTRAP.md")).toBe("# target main bootstrap\n");
    expect(read("tgt-main", "SOUL.md")).toBe("the target's main");
    expect(existsSync(join(workspacePath("tgt-main"), "plans.md"))).toBe(false);
    expect(read("tgt-main", ".1p/workspace-state.json")).toBe(UNFINISHED_WORKSPACE_STATE);
  });
});
