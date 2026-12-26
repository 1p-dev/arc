// Tests for T-1208 (package 4: export one or more projects via backup_export):
// - Export by project id and by exact name packs that project's items (workspaces,
//   workspace files, chats, project skills, project-owned agents) and NOT another
//   project's items, and never the `instance` singleton
// - Multi-project export (`projects: ["Alpha", "Beta"]`) packs both projects and
//   excludes a third project even when an entity is shared with it
// - Unknown and ambiguous project names are refused in plain words naming matching
//   projects BEFORE any Vault item is minted
// - Both `for: "move"` and `for: "file"` work with the `projects` scope
// - Result carries `projects` and non-zero `counts` by type; `backup_status` carries
//   packed `counts` without leaking secret values or serve links
// - Secrets parity: no widening beyond chosen-items (Vault-only unlock mint, zero
//   agent/harness grants, no `instance` entity, turn-gate enforced, canary scrub)
// - Round trip (1 project): export Alpha -> merge into a second Arc that already
//   has a same-name project Alpha (#1102 match); items land under same-name Alpha
// - Round trip (2 projects): export Holding > Europe -> merge into a fresh Arc;
//   parent-child relationship preserved, and full restore is refused even on a fresh Arc
// - Manifest archive-boundary validation rejects crafted `projects` scopes

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats, listChats } from "../../chat-catalog/store.js";
import { resolveSessionTranscriptPath } from "../../config/sessions/paths.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../../player-one-db/orchestration-store.js";
import { createProjectSkill, listProjectSkills } from "../../projects/skills-store.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  getProject,
  listLinksForProject,
  setProjectLink,
  setSessionProjectId,
} from "../../projects/store.js";
import * as vaultGenerate from "../../vault/generate.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultAccessDeniedError, VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import { VERSION } from "../../version.js";
import { listAudit } from "../audit.js";
import type { FreshCheckSources } from "../fresh-check.js";
import { settledBackgroundWork, startApply, startPreview } from "../import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "../import-staging.js";
import { forgetImportUnlock, unlockImport } from "../import-unlock.js";
import { BACKUP_SCHEMA_VERSION, validateManifestProjectIds, type MasterManifestV6 } from "../manifest.js";
import { preparedSetDir } from "../prepared-set.js";
import { getExport, getImport } from "../registry.js";
import { configureScheduledTaskAdapter, type PortableScheduledTask } from "../scheduled-task-adapter.js";
import { buildBackupStatusOutput, readBackupStatusSnapshot } from "../status-tool.js";
import { EXPORT_FILE_MODE } from "./export-file-writer.js";
import { resolveExportProjectsScope } from "./export-project-scope.js";
import { startAgentExport, waitForAgentExportDelivery, type AgentExportRunDeps } from "./export-run.js";
import { createBackupExportTool, type ExportToolContext } from "./export-tools.js";
import { AgentImportRefusal, planWithLiveDependencies } from "./import-plan-run.js";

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

const PASSPHRASE_CANARY = "CANARY_PROJ_EXPORT_PASS_44556677"; // secret-scan-ok: deterministic test canary
const MOVE_CODE_CANARY = "player-one-move-1.CANARY_PROJ_MOVE_88990011"; // secret-scan-ok: deterministic test canary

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
      projectId: DEFAULT_PROJECT_ID,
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

function completelyFreshWorld(): Partial<FreshCheckSources> {
  return {
    listCandidates: async () => [],
    workspaceFacts: () => new Map(),
    projects: () => [{ id: DEFAULT_PROJECT_ID, name: "Default Project" }],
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

async function waitForExportReady(exportId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = getExport(exportId);
    if (rec?.status === "ready") {
      await waitForAgentExportDelivery(exportId);
      return;
    }
    if (rec?.status === "failed") {
      throw new Error(`Export ${exportId} failed: ${rec.error ?? "unknown error"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for export ${exportId} to become ready`);
}

function readPlainManifest(exportId: string): MasterManifestV6 {
  const dir = preparedSetDir(exportId);
  const name = readdirSync(dir).find((entry) => entry.endsWith(".master-manifest.json"));
  if (!name) {
    throw new Error(`Plain master manifest not found in ${dir}`);
  }
  return JSON.parse(readFileSync(path.join(dir, name), "utf8")) as MasterManifestV6;
}

describe("T-1208 backup_export projects scope", () => {
  let root: string;
  let stateDir: string;
  let configHome: string;
  let configPath: string;
  let workspaceBase: string;
  let exportOutWorkspaceRoot: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  let scheduledTasks: Map<string, PortableScheduledTask>;
  const savedEnv: Record<string, string | undefined> = {};
  const unlockIds: string[] = [];

  function initArcEnv(subName: string): void {
    closeOrchestrationDb();
    closePlayerOneDb();
    scheduledTasks = new Map();
    configureScheduledTaskAdapter({
      list: async () => [...scheduledTasks.values()],
      getJob: (id) => scheduledTasks.get(id),
      restorePortable: async (job) => {
        scheduledTasks.set(job.id, { ...job });
        return job;
      },
      remove: async (id) => ({ removed: scheduledTasks.delete(id) }),
    });
    const arcRoot = path.join(root, subName);
    stateDir = path.join(arcRoot, "state");
    configHome = path.join(arcRoot, "config-home");
    configPath = path.join(stateDir, "1p.json");
    workspaceBase = path.join(arcRoot, "workspaces");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(configHome, { recursive: true });
    mkdirSync(workspaceBase, { recursive: true });

    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_HOME = configHome;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.WORKSPACE_BASE_PATH = workspaceBase;

    writeFileSync(
      configPath,
      JSON.stringify({
        agents: {
          list: [{ id: "main", name: "Main" }],
        },
      }),
    );

    setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  }

  function seedWorkspace(
    id: string,
    name: string,
    opts: { files?: Record<string, string>; description?: string | null } = {},
  ): string {
    const now = new Date().toISOString();
    const localPath = path.join(workspaceBase, id);
    mkdirSync(localPath, { recursive: true });
    for (const [rel, content] of Object.entries(opts.files ?? {})) {
      const full = path.join(localPath, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    getOrchestrationDb()
      .prepare(
        `INSERT INTO workspaces
           (id, slug, name, description, localPath, isDefault, agentId, kind, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, 0, NULL, 'workspace', ?, ?)`,
      )
      .run(...sqlParams(id, id, name, opts.description ?? null, localPath, now, now));
    return localPath;
  }

  function seedChat(projectId: string, sessionKey: string, sessionId: string, title: string, bodyText: string): void {
    const transcriptPath = resolveSessionTranscriptPath(sessionId, "main");
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-12-09T10:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: `msg-${sessionId}`,
        timestamp: "2026-12-09T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: bodyText }] },
      }),
    ];
    writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");
    setSessionProjectId(sessionKey, projectId);
    const nowIso = new Date().toISOString();
    importChats([
      {
        sessionKey,
        agentId: "main",
        sessionId,
        title,
        firstText: bodyText,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
  }

  function makeVaultAndMoveDeps(overrides: Partial<AgentExportRunDeps> = {}): AgentExportRunDeps {
    return {
      vault: {
        getVault: async () => vaultService,
        resolveInstanceName: async () => "src-arc",
        resolveSessionProjectId: () => DEFAULT_PROJECT_ID,
        now: () => Date.UTC(2026, 11, 9, 10, 0, 0),
      },
      moveSource: () => ({
        availability: () => ({ available: true, refusal: null, maxPartBytes: 1e9 }),
        issueForActor: vi.fn(async ({ exportId }: { exportId: string }) => ({
          exportId,
          code: MOVE_CODE_CANARY,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })),
        revoke: vi.fn(async () => undefined),
      }),
      fileWriter: {
        resolveWorkspaceRoot: async (id: string) => (id === "out-ws" ? exportOutWorkspaceRoot : null),
        assertNotProtected: async () => undefined,
      },
      ...overrides,
    };
  }

  beforeEach(async () => {
    logged.length = 0;
    unlockIds.length = 0;
    for (const key of [
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_HOME",
      "PLAYER_ONE_CONFIG_PATH",
      "WORKSPACE_BASE_PATH",
    ]) {
      savedEnv[key] = process.env[key];
    }

    root = mkdtempSync(path.join(tmpdir(), "export-by-project-"));
    exportOutWorkspaceRoot = path.join(root, "out-workspace");
    mkdirSync(exportOutWorkspaceRoot, { recursive: true });
    initArcEnv("source-arc");

    const keyProvider = new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 9) },
      protection: "memory",
    });
    vaultStore = new VaultStore({ dbPath: path.join(root, "vault.db"), keyProvider });
    vaultService = new VaultService({ store: vaultStore });
    await vaultService.initialize();
  });

  afterEach(() => {
    for (const id of unlockIds) {
      forgetImportUnlock(id);
    }
    configureScheduledTaskAdapter(null);
    vi.restoreAllMocks();
    vaultStore.close();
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
    try {
      const exportsDir = path.join(exportOutWorkspaceRoot, "exports");
      if (existsSync(exportsDir)) {
        for (const sub of readdirSync(exportsDir)) {
          chmodSync(path.join(exportsDir, sub), 0o700);
        }
      }
    } catch {
      // best-effort cleanup of 0700 folders
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("exports the Default Project with the scheduled tasks nobody filed, and another project without them", async () => {
    const alpha = createProject({ name: "Alpha" });
    for (const id of ["task-unfiled", "task-default", "task-alpha"]) {
      scheduledTasks.set(id, { id, name: id, agentId: "main", enabled: true });
    }
    setProjectLink({
      projectId: DEFAULT_PROJECT_ID,
      entityType: "scheduled_task",
      entityId: "task-default",
      access: "use",
    });
    setProjectLink({ projectId: alpha.id, entityType: "scheduled_task", entityId: "task-alpha", access: "use" });

    const tasksIn = async (projectId: string) => {
      const outcome = await startAgentExport(
        {
          scope: { kind: "projects", projects: [projectId] },
          includeSecrets: false,
          for: "move",
          actor: "agent:main",
          sessionKey: "agent:main:main",
          platformVersion: VERSION,
        },
        makeVaultAndMoveDeps(),
      );
      if (!outcome.ok) {
        throw new Error(JSON.stringify(outcome));
      }
      await waitForExportReady(outcome.exportId);
      const manifest = readPlainManifest(outcome.exportId);
      return {
        counted: outcome.counts?.scheduledTask,
        packed: manifest.entities
          .filter((entity) => entity.type === "scheduledTask")
          .map((entity) => entity.id)
          .toSorted(),
        filed: manifest.memberships
          .filter((membership) => membership.entityType === "scheduled_task")
          .map((membership) => `${membership.sourceProjectId}:${membership.sourceEntityId}`)
          .toSorted(),
      };
    };

    expect(await tasksIn(DEFAULT_PROJECT_ID)).toEqual({
      counted: 2,
      packed: ["task-default", "task-unfiled"],
      filed: [`${DEFAULT_PROJECT_ID}:task-default`, `${DEFAULT_PROJECT_ID}:task-unfiled`],
    });
    expect(await tasksIn(alpha.id)).toEqual({
      counted: 1,
      packed: ["task-alpha"],
      filed: [`${alpha.id}:task-alpha`],
    });
    // The backup only reads: the task is still nobody's.
    expect(listLinksForProject(DEFAULT_PROJECT_ID).map((link) => link.entityId)).not.toContain("task-unfiled");
  });

  it("exports one project by id (for: move), packing only that project's items and returning counts by type", async () => {
    const alpha = createProject({ name: "Alpha" });
    const beta = createProject({ name: "Beta" });

    seedWorkspace("ws-alpha", "Alpha Workspace", { files: { "notes.md": "alpha notes" } });
    seedWorkspace("ws-beta", "Beta Workspace", { files: { "secret.md": "beta notes" } });
    setProjectLink({ projectId: alpha.id, entityType: "workspace", entityId: "ws-alpha", access: "manage" });
    setProjectLink({ projectId: beta.id, entityType: "workspace", entityId: "ws-beta", access: "manage" });

    seedChat(alpha.id, "agent:main:alpha-chat-1", "sess-alpha-1", "Alpha Planning", "Hello from Alpha");
    seedChat(beta.id, "agent:main:beta-chat-1", "sess-beta-1", "Beta Planning", "Hello from Beta");

    scheduledTasks.set("task-alpha-1", { id: "task-alpha-1", name: "Alpha Daily", agentId: "main", enabled: true });
    scheduledTasks.set("task-beta-1", { id: "task-beta-1", name: "Beta Daily", agentId: "main", enabled: true });
    setProjectLink({ projectId: alpha.id, entityType: "scheduled_task", entityId: "task-alpha-1", access: "manage" });
    setProjectLink({ projectId: beta.id, entityType: "scheduled_task", entityId: "task-beta-1", access: "manage" });

    await createProjectSkill({
      projectId: alpha.id,
      library: "skills",
      name: "alpha-helper",
      files: [
        { filePath: "SKILL.md", content: "---\nname: alpha-helper\ndescription: Alpha skill\n---\nAlpha body\n" },
      ],
    });
    await createProjectSkill({
      projectId: beta.id,
      library: "skills",
      name: "beta-helper",
      files: [{ filePath: "SKILL.md", content: "---\nname: beta-helper\ndescription: Beta skill\n---\nBeta body\n" }],
    });

    const outcome = await startAgentExport(
      {
        scope: { kind: "projects", projects: [alpha.id] },
        includeSecrets: false,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        platformVersion: VERSION,
      },
      makeVaultAndMoveDeps(),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.projects).toEqual([{ id: alpha.id, name: "Alpha" }]);
    expect(outcome.counts).toMatchObject({ workspace: 1, chat: 1, projectSkill: 1, scheduledTask: 1 });
    expect(outcome.counts?.instance).toBeUndefined();

    await waitForExportReady(outcome.exportId);

    const manifest = readPlainManifest(outcome.exportId);
    expect(manifest.scope).toEqual({ kind: "project", projectId: alpha.id });
    expect(manifest.projects.map((p) => p.sourceId)).toEqual([alpha.id]);
    const entityKeys = manifest.entities.map((e) => `${e.type}:${e.id}`);
    expect(entityKeys).toContain("workspace:ws-alpha");
    expect(entityKeys).toContain("chat:agent:main:alpha-chat-1");
    expect(entityKeys).toContain("scheduledTask:task-alpha-1");
    expect(entityKeys.some((k) => k.startsWith("projectSkill:") && k.includes("alpha-helper"))).toBe(true);
    // Beta's items and the instance singleton must not be packed.
    expect(entityKeys).not.toContain("workspace:ws-beta");
    expect(entityKeys).not.toContain("chat:agent:main:beta-chat-1");
    expect(entityKeys).not.toContain("scheduledTask:task-beta-1");
    expect(entityKeys.some((k) => k.includes("beta-helper"))).toBe(false);
    expect(entityKeys).not.toContain("instance:instance");

    // backup_status carries the packed counts and zero move code values or serve links.
    const snapshot = await readBackupStatusSnapshot({ exportId: outcome.exportId, limit: 5, auditLimit: 20 });
    const statusOut = buildBackupStatusOutput(snapshot);
    const entry = statusOut.backups.find((b) => b.exportId === outcome.exportId);
    expect(entry?.kind).toBe("selective");
    expect(entry?.counts).toMatchObject({ workspace: 1, chat: 1, projectSkill: 1, scheduledTask: 1 });
    expect(JSON.stringify(statusOut)).not.toContain(MOVE_CODE_CANARY);
    expect(JSON.stringify(statusOut)).not.toContain("/__files__/");
  });

  it("exports one project by exact name (for: file), encrypting parts with a Vault-only unlock code", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_CANARY);
    const alpha = createProject({ name: "Project Phoenix" });
    const other = createProject({ name: "Other Work" });
    seedWorkspace("ws-phoenix", "Phoenix Docs", { files: { "readme.md": "phoenix content" } });
    seedWorkspace("ws-other", "Other Docs", { files: { "other.md": "other content" } });
    setProjectLink({ projectId: alpha.id, entityType: "workspace", entityId: "ws-phoenix", access: "manage" });
    setProjectLink({ projectId: other.id, entityType: "workspace", entityId: "ws-other", access: "manage" });

    const outcome = await startAgentExport(
      {
        scope: { kind: "projects", projects: ["  project phoenix  "] },
        includeSecrets: false,
        for: "file",
        workspaceId: "out-ws",
        folder: "exports/phoenix",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        platformVersion: VERSION,
      },
      makeVaultAndMoveDeps(),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.encrypted).toBe(true);
    expect(outcome.projects).toEqual([{ id: alpha.id, name: "Project Phoenix" }]);
    expect(outcome.counts).toMatchObject({ workspace: 1 });
    expect(outcome.unlockCode?.vaultRef).toMatch(/^vault:\{.+\}$/u);

    await waitForExportReady(outcome.exportId);

    const rec = getExport(outcome.exportId);
    expect(rec?.agentDelivery?.state).toBe("ready");
    const files = rec?.agentDelivery?.writtenFiles ?? [];
    expect(files.some((f) => f.endsWith(".zip.age"))).toBe(true);
    for (const rel of files) {
      const full = path.join(exportOutWorkspaceRoot, rel);
      expect(existsSync(full)).toBe(true);
      expect(lstatSync(full).mode & 0o777).toBe(EXPORT_FILE_MODE);
    }

    // Unlock Vault item has 0 grants and cannot be read by agent or harness.
    const unlockId = outcome.unlockCode!.vaultRef.slice("vault:{".length, -1);
    expect(vaultStore.listGrants(unlockId)).toEqual([]);
    await expect(
      vaultService.resolveForBackupUnlock(
        {
          principalType: "agent",
          principalId: "main",
          agentId: "main",
          projectId: DEFAULT_PROJECT_ID,
          mainAgent: true,
          consumer: "agent-tool",
          purpose: "test denied",
        },
        unlockId,
      ),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    // Zero secret leakage across every observable surface.
    const surface = JSON.stringify({
      outcome,
      rec,
      backupAudit: listAudit(50),
      vaultAudit: vaultStore.listAudit(50),
      logged,
    });
    expect(surface).not.toContain(PASSPHRASE_CANARY);
    expect(surface).not.toContain("/__files__/");
  });

  it("refuses unknown and ambiguous project names in plain words naming the matches, without minting any Vault item", async () => {
    const first = createProject({ name: "Shared Name" });
    // Seed a duplicate-named project row directly (as legacy DBs or NFKC variants can hold).
    const secondId = "bbbbbbbb-0000-4000-8000-000000000002";
    const nowIso = new Date().toISOString();
    getPlayerOneDb()
      .prepare(
        `INSERT INTO projects (id, name, description, avatar_kind, avatar_value, default_workspace_id, created_at, updated_at)
         VALUES (?, ?, NULL, 'default', NULL, NULL, ?, ?)`,
      )
      .run(secondId, "Shared Name", nowIso, nowIso);
    const second = getProject(secondId)!;
    createProject({ name: "Alpha Core" });

    const mintSpy = vi.spyOn(vaultGenerate, "generateVaultSecretValue");
    const deps = makeVaultAndMoveDeps();

    // Ambiguous exact name: refuses naming both matching projects + ids.
    const ambiguous = await startAgentExport(
      {
        scope: { kind: "projects", projects: ["Shared Name"] },
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
      },
      deps,
    );
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe("ambiguous_project");
      expect(ambiguous.message).toContain(first.id);
      expect(ambiguous.message).toContain(second.id);
      expect(ambiguous.matches?.map((m) => m.id).toSorted()).toEqual([first.id, second.id].toSorted());
    }

    // Unknown name (with close match): refuses in plain words naming close matches.
    const unknownClose = await startAgentExport(
      {
        scope: { kind: "projects", projects: ["Alpha"] },
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
      },
      deps,
    );
    expect(unknownClose.ok).toBe(false);
    if (!unknownClose.ok) {
      expect(unknownClose.code).toBe("project_not_found");
      expect(unknownClose.message).toContain("Alpha Core");
    }

    // Completely unknown name: lists available projects.
    const unknownAny = await startAgentExport(
      {
        scope: { kind: "projects", projects: ["Zebra Does Not Exist"] },
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
      },
      deps,
    );
    expect(unknownAny.ok).toBe(false);
    if (!unknownAny.ok) {
      expect(unknownAny.code).toBe("project_not_found");
      expect(unknownAny.message).toContain("Alpha Core");
    }

    // Zero Vault items were minted for any refused request.
    expect(mintSpy).not.toHaveBeenCalled();

    // Passing one of the exact ids disambiguates cleanly.
    const disambiguated = resolveExportProjectsScope(
      { kind: "projects", projects: [first.id] },
      [
        { id: first.id, name: first.name },
        { id: second.id, name: second.name },
      ],
      false,
    );
    expect(disambiguated.ok).toBe(true);
    if (disambiguated.ok) {
      expect(disambiguated.scope).toEqual({ kind: "project", projectId: first.id });
    }
  });

  it("enforces turn-gate and secrets rules with no widening (Vault required, no instance entity, zero secret leaks)", async () => {
    const proj = createProject({ name: "SecureProj" });
    seedWorkspace("ws-sec", "Secure WS", { files: { "doc.txt": "safe content" } });
    setProjectLink({ projectId: proj.id, entityType: "workspace", entityId: "ws-sec", access: "manage" });

    // Non-owner / remote / harness / sandboxed calls through backup_export are refused on projects scope.
    for (const badCtx of [
      ownerTurnCtx({ senderIsOwner: false }),
      ownerTurnCtx({
        turnGateDeps: {
          hasLocalPrincipal: () => true,
          resolveHarnessId: () => undefined,
          resolveDeviceDenial: () => "hosted-chat",
        },
      }),
      ownerTurnCtx({
        turnGateDeps: {
          hasLocalPrincipal: () => false,
          resolveHarnessId: () => undefined,
          resolveDeviceDenial: () => undefined,
        },
      }),
      ownerTurnCtx({
        agentId: "claude",
        turnGateDeps: {
          hasLocalPrincipal: () => true,
          resolveHarnessId: () => "claude",
          resolveDeviceDenial: () => undefined,
        },
      }),
    ]) {
      const tool = createBackupExportTool(badCtx);
      const res = await tool.execute("tc-bad", {
        scope: { kind: "projects", projects: [proj.id] },
        includeSecrets: true,
        for: "move",
      });
      expect(JSON.stringify(res)).toContain("error");
    }

    // Secrets export without Vault refuses with vault_unavailable (no fallback).
    const noVault = await startAgentExport(
      {
        scope: { kind: "projects", projects: [proj.id] },
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
      },
      makeVaultAndMoveDeps({
        vault: {
          getVault: async () => {
            throw new Error("vault_locked");
          },
          resolveInstanceName: async () => "src-arc",
        },
      }),
    );
    expect(noVault).toMatchObject({ ok: false, code: "vault_unavailable" });

    // Secrets export with Vault encrypts with a minted code, omits instance:instance, and leaks nothing.
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_CANARY);
    const withSecrets = await startAgentExport(
      {
        scope: { kind: "projects", projects: [proj.id] },
        includeSecrets: true,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        platformVersion: VERSION,
      },
      makeVaultAndMoveDeps(),
    );
    expect(withSecrets.ok).toBe(true);
    if (!withSecrets.ok) {
      return;
    }
    expect(withSecrets.encrypted).toBe(true);
    expect(withSecrets.includesSecrets).toBe(true);
    expect(withSecrets.counts?.instance).toBeUndefined();
    await waitForExportReady(withSecrets.exportId);

    const rec = getExport(withSecrets.exportId);
    const allSurfaces = JSON.stringify({
      withSecrets,
      rec,
      backupAudit: listAudit(50),
      vaultAudit: vaultStore.listAudit(50),
      logged,
    });
    expect(allSurfaces).not.toContain(PASSPHRASE_CANARY);
    expect(allSurfaces).not.toContain(MOVE_CODE_CANARY);
    expect(allSurfaces).not.toContain("/__files__/");
  });

  it("round trip (1 project): exports Alpha encrypted for:file and merges into a second Arc under same-name project Alpha (#1102)", async () => {
    vi.spyOn(vaultGenerate, "generateVaultSecretValue").mockReturnValue(PASSPHRASE_CANARY);

    const srcAlpha = createProject({ name: "Alpha" });
    const srcOther = createProject({ name: "NotExported" });
    seedWorkspace("ws-src-alpha", "Alpha Files", { files: { "hello.txt": "from source alpha" } });
    seedWorkspace("ws-src-other", "Other Files", { files: { "nope.txt": "do not export" } });
    setProjectLink({ projectId: srcAlpha.id, entityType: "workspace", entityId: "ws-src-alpha", access: "manage" });
    setProjectLink({ projectId: srcOther.id, entityType: "workspace", entityId: "ws-src-other", access: "manage" });
    seedChat(srcAlpha.id, "agent:main:roundtrip-alpha", "sess-rt-alpha", "Alpha Thread", "Alpha discussion");
    seedChat(srcOther.id, "agent:main:roundtrip-other", "sess-rt-other", "Other Thread", "Other discussion");
    await createProjectSkill({
      projectId: srcAlpha.id,
      library: "skills",
      name: "alpha-skill",
      files: [
        { filePath: "SKILL.md", content: "---\nname: alpha-skill\ndescription: Alpha skill\n---\nAlpha guide\n" },
      ],
    });

    const exported = await startAgentExport(
      {
        scope: { kind: "projects", projects: ["Alpha"] },
        includeSecrets: false,
        for: "file",
        workspaceId: "out-ws",
        folder: "exports/rt-alpha",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        platformVersion: VERSION,
      },
      makeVaultAndMoveDeps(),
    );
    expect(exported.ok).toBe(true);
    if (!exported.ok) {
      return;
    }
    await waitForExportReady(exported.exportId);
    const writtenRelPaths = getExport(exported.exportId)?.agentDelivery?.writtenFiles ?? [];
    const writtenPartFiles = writtenRelPaths.filter((rel) => rel.endsWith(".zip.age"));
    expect(writtenPartFiles.length).toBeGreaterThanOrEqual(1);

    // Switch to a brand-new target Arc that already has a same-name project "Alpha" (different UUID!) and "Existing".
    initArcEnv("target-arc-1");
    const targetAlpha = createProject({ name: "Alpha" });
    const targetExisting = createProject({ name: "Existing" });
    expect(targetAlpha.id).not.toBe(srcAlpha.id);
    seedWorkspace("ws-target-existing", "Existing WS", { files: { "keep.txt": "stay" } });
    setProjectLink({
      projectId: targetExisting.id,
      entityType: "workspace",
      entityId: "ws-target-existing",
      access: "manage",
    });

    const imp = createImportRecord("agent:main");
    unlockIds.push(imp.id);
    const staging = importStagingDir(imp.id);
    for (const rel of writtenPartFiles) {
      const filename = path.basename(rel);
      const dest = path.join(staging, filename);
      copyFileSync(path.join(exportOutWorkspaceRoot, rel), dest);
      await onPartUploaded(imp.id, dest, filename);
    }

    // Unlock using the passphrase (as carried from Vault), then preview -> plan -> apply.
    const unlocked = await unlockImport({ importId: imp.id, passphrase: PASSPHRASE_CANARY, actor: "agent:main" });
    expect(unlocked.ok).toBe(true);
    startPreview(imp.id);
    await settledBackgroundWork(imp.id);
    expect(getImport(imp.id)?.status).toBe("previewed");

    const planned = await planWithLiveDependencies(imp.id, {}, { sessionKey: "agent:main:main" });
    expect(planned.fullRestore).toBe(false);
    // Same-name project match from #1102 maps source Alpha -> target Alpha automatically.
    const mappedAlpha = planned.organisation.projects.find((p) => p.from === "Alpha");
    expect(mappedAlpha).toEqual({ from: "Alpha", to: "Alpha", isNew: false, matchedByName: true });

    await startApply(imp.id, {
      resolution: planned.resolution,
      planDigest: planned.plan.planDigest,
      actor: "agent:main",
    });
    await settledBackgroundWork(imp.id);
    expect(getImport(imp.id)?.status).toBe("applied");

    // Imported workspace, chat, and project skill all landed under targetAlpha.id; NotExported is absent; Existing untouched.
    const targetAlphaLinks = listLinksForProject(targetAlpha.id);
    expect(targetAlphaLinks.some((l) => l.entityType === "workspace" && l.entityId === "ws-src-alpha")).toBe(true);
    const restoredWs = getOrchestrationDb()
      .prepare("SELECT localPath FROM workspaces WHERE id = ?")
      .get("ws-src-alpha") as { localPath: string } | undefined;
    expect(restoredWs?.localPath).toBeTruthy();
    expect(readFileSync(path.join(restoredWs!.localPath, "hello.txt"), "utf8")).toBe("from source alpha");
    expect(getOrchestrationDb().prepare("SELECT id FROM workspaces WHERE id = ?").get("ws-src-other")).toBeUndefined();

    const alphaChats = listChats({ projectId: targetAlpha.id });
    expect(alphaChats.some((c) => c.title === "Alpha Thread")).toBe(true);
    expect(listChats({}).some((c) => c.title === "Other Thread")).toBe(false);

    const alphaSkills = await listProjectSkills(targetAlpha.id);
    expect(alphaSkills.some((s) => s.name === "alpha-skill")).toBe(true);

    const existingLinks = listLinksForProject(targetExisting.id);
    expect(existingLinks.some((l) => l.entityType === "workspace" && l.entityId === "ws-target-existing")).toBe(true);
  });

  it("round trip (2 projects): preserves parent-child graph, excludes unrelated project sharing an entity, and refuses full restore even on a fresh Arc", async () => {
    const holding = createProject({ name: "Holding" });
    const europe = createProject({ name: "Europe", parentId: holding.id });
    const gamma = createProject({ name: "Gamma" });

    seedWorkspace("ws-shared", "Shared Holding-Gamma WS", { files: { "shared.txt": "shared" } });
    seedWorkspace("ws-europe", "Europe WS", { files: { "eu.txt": "europe" } });
    seedWorkspace("ws-gamma-only", "Gamma Only WS", { files: { "g.txt": "gamma" } });
    setProjectLink({ projectId: holding.id, entityType: "workspace", entityId: "ws-shared", access: "manage" });
    setProjectLink({ projectId: gamma.id, entityType: "workspace", entityId: "ws-shared", access: "use" });
    setProjectLink({ projectId: europe.id, entityType: "workspace", entityId: "ws-europe", access: "manage" });
    setProjectLink({ projectId: gamma.id, entityType: "workspace", entityId: "ws-gamma-only", access: "manage" });

    const exported = await startAgentExport(
      {
        scope: { kind: "projects", projects: ["Holding", "Europe"] },
        includeSecrets: false,
        for: "move",
        actor: "agent:main",
        sessionKey: "agent:main:main",
        platformVersion: VERSION,
      },
      makeVaultAndMoveDeps(),
    );
    expect(exported.ok).toBe(true);
    if (!exported.ok) {
      return;
    }
    expect(exported.projects).toEqual([
      { id: holding.id, name: "Holding" },
      { id: europe.id, name: "Europe" },
    ]);
    expect(exported.counts).toMatchObject({ workspace: 2 });

    await waitForExportReady(exported.exportId);

    const manifest = readPlainManifest(exported.exportId);
    expect(manifest.scope).toEqual({ kind: "projects", projectIds: [holding.id, europe.id] });
    // Gamma must NOT leak into manifest.projects even though ws-shared is linked to both Holding and Gamma.
    expect(manifest.projects.map((p) => p.sourceId).toSorted()).toEqual([holding.id, europe.id].toSorted());
    expect(manifest.entities.map((e) => `${e.type}:${e.id}`)).not.toContain("workspace:ws-gamma-only");

    // Copy unencrypted part(s) out before resetting to a completely fresh target Arc.
    const exportedPartsDir = path.join(root, "multi-parts");
    mkdirSync(exportedPartsDir, { recursive: true });
    const srcDir = preparedSetDir(exported.exportId);
    const partNames = readdirSync(srcDir).filter((n) => n.startsWith("export-") && n.endsWith(".zip"));
    expect(partNames.length).toBeGreaterThanOrEqual(1);
    for (const partName of partNames) {
      copyFileSync(path.join(srcDir, partName), path.join(exportedPartsDir, partName));
    }

    // Switch to a completely fresh target Arc.
    initArcEnv("target-arc-fresh");
    const imp = createImportRecord("agent:main");
    const staging = importStagingDir(imp.id);
    for (const partName of partNames) {
      const dest = path.join(staging, partName);
      copyFileSync(path.join(exportedPartsDir, partName), dest);
      await onPartUploaded(imp.id, dest, partName);
    }

    startPreview(imp.id);
    await settledBackgroundWork(imp.id);
    expect(getImport(imp.id)?.status).toBe("previewed");

    // Full restore MUST NOT run for a by-project export even on a completely fresh Arc.
    const planned = await planWithLiveDependencies(
      imp.id,
      {},
      { sessionKey: "agent:main:main", freshSources: completelyFreshWorld() },
    );
    expect(planned.fullRestore).toBe(false);
    expect(planned.fresh).toBeNull();

    // Explicitly asking for `instance:instance` is refused.
    await expect(
      planWithLiveDependencies(
        imp.id,
        { select: ["instance:instance"] },
        { sessionKey: "agent:main:main", freshSources: completelyFreshWorld() },
      ),
    ).rejects.toBeInstanceOf(AgentImportRefusal);

    // Apply the merge: both Holding and Europe are created with Holding > Europe parent link preserved.
    await startApply(imp.id, {
      resolution: planned.resolution,
      planDigest: planned.plan.planDigest,
      actor: "agent:main",
    });
    await settledBackgroundWork(imp.id);
    expect(getImport(imp.id)?.status).toBe("applied");

    expect(getProject(holding.id)?.parentId).toBeNull();
    expect(getProject(europe.id)?.parentId).toBe(holding.id);
    expect(getProject(gamma.id)).toBeNull();
    expect(
      listLinksForProject(holding.id).some((l) => l.entityType === "workspace" && l.entityId === "ws-shared"),
    ).toBe(true);
    expect(listLinksForProject(europe.id).some((l) => l.entityType === "workspace" && l.entityId === "ws-europe")).toBe(
      true,
    );
  });

  it("rejects crafted multi-project scopes at the archive boundary", () => {
    const baseManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportId: "exp-crafted",
      partNumber: 1,
      partCount: 1,
      platformVersion: "test",
      createdAt: new Date().toISOString(),
      createdBy: { user: "tester" },
      selection: { workspaces: "all" as const },
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      projects: [],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [],
      entities: [],
      parts: [],
    };

    expect(() =>
      validateManifestProjectIds({
        ...baseManifest,
        scope: { kind: "projects", projectIds: ["../escape"] },
      }),
    ).toThrow("invalid_project_id");

    expect(() =>
      validateManifestProjectIds({
        ...baseManifest,
        scope: { kind: "projects", projectIds: [] },
      }),
    ).toThrow("invalid_project_id");
  });
});
